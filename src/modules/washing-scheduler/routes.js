const express = require("express");
const { sql, poolPromise } = require("../../core/config/db");
const verifyToken = require("../../core/middleware/verify-token");
const attachPermissions = require("../../core/middleware/attach-permissions");
const requirePermission = require("../../core/middleware/require-permission");
const { conflictIds } = require("./conflicts");

const router = express.Router();
const areaRouter = express.Router({ mergeParams: true });
const areas = new Map([
  ["washing", { read: "produksi_washing:read", section: 7 }],
  ["broker", { read: "produksi_broker:read", section: 2 }],
  ["mixer", { read: "produksi_mixer:read", section: 5 }],
  ["inject", { read: "injectproduksi:read" }],
]);

router.use("/:area", verifyToken, attachPermissions, (req, res, next) => {
  const key = req.params.area;
  const config = areas.get(key);
  if (!config) return res.status(404).json({ success: false, message: "Area tidak tersedia." });
  const inject = key === "inject";
  req.scheduleArea = {
    key,
    ...config,
    manage: "scheduler_" + key + ":manage",
    table: inject ? "dbo.MstMesinInject" : "dbo.MstMesin",
    unit: inject ? "pcs" : "kg",
  };
  if (mayManage(req)) return next();
  return requirePermission(config.read)(req, res, next);
}, areaRouter);

const mayManage = (req) =>
  req.userPermissions.has("*") || req.userPermissions.has(req.scheduleArea.manage);
const requireManage = (req, res, next) =>
  requirePermission(req.scheduleArea.manage)(req, res, next);

const machineScope = (area) => area.section
  ? "AND IdBagianMesin = " + area.section
  : "";

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function handler(action) {
  return async (req, res, next) => {
    try {
      const date = req.query.date;
      const parsed = typeof date === "string" ? new Date(date + "T00:00:00Z") : null;
      if (!parsed || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date ||
          date.startsWith("0000")) {
        fail(400, "Tanggal jadwal tidak valid.");
      }
      res.json({ success: true, data: await action(req, date, req.scheduleArea) });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      next(error);
    }
  };
}

function dateRequest(connection, date, area) {
  return connection.request()
    .input("date", sql.Date, new Date(date + "T00:00:00Z"))
    .input("area", sql.VarChar(7), area.key);
}

async function list(connection, date, area, includeDrafts) {
  const result = await dateRequest(connection, date, area)
    .input("includeDrafts", sql.Bit, includeDrafts)
    .query(`
      SELECT s.Id AS id, s.MachineId AS machineId, m.NamaMesin AS machine,
             s.Spk AS spk, s.Product AS product, s.TargetQuantity AS target,
             s.StartMinute AS start, s.EndMinute AS [end], s.Revision AS revision,
             s.PulledAt AS pulledAt, s.PulledBy AS pulledBy, s.ProductionNo AS productionNo,
             CAST(CASE WHEN s.PublishedAt IS NULL THEN 0 ELSE 1 END AS bit) AS published
      FROM dbo.WashingSchedule s
      LEFT JOIN ${area.table} m ON m.IdMesin = s.MachineId
      WHERE s.Area = @area AND s.ScheduleDate = @date AND (@includeDrafts = 1 OR s.PublishedAt IS NOT NULL)
      ORDER BY s.MachineId, s.StartMinute, s.Id
    `);
  return result.recordset;
}

// Serialize every change for the same production day, including the final
// overlap check and publishing, across API processes.
async function change(date, area, action) {
  const pool = await poolPromise;
  const tx = pool.transaction();
  await tx.begin();
  try {
    const { recordset } = await tx.request()
      .input("resource", sql.NVarChar(255), "PPS:Schedule:" + area.key + ":" + date)
      .query(`
        DECLARE @result int;
        EXEC @result = sys.sp_getapplock @Resource = @resource,
          @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 5000;
        SELECT @result AS result;
      `);
    if (recordset[0].result < 0) fail(409, "Jadwal sedang diperbarui. Coba lagi.");
    await action(tx);
    const entries = await list(tx, date, area, true);
    await tx.commit();
    return { entries, conflicts: conflictIds(entries) };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}

areaRouter.get("/", handler(async (req, date, area) => {
  const pool = await poolPromise;
  const canManage = mayManage(req);
  const entries = await list(pool, date, area, canManage);
  const master = canManage ? (await pool.request().query(`
    SELECT IdMesin AS id, NamaMesin AS name
    FROM ${area.table}
    WHERE ISNULL(Enable, 1) = 1 ${machineScope(area)}
    ORDER BY NamaMesin
  `)).recordset : [];
  return { canManage, entries, conflicts: conflictIds(entries), machines: master };
}));

function draftIdentity(req) {
  const id = Number(req.params.id);
  const revision = Number(req.body?.revision ?? req.query.revision);
  if (![id, revision].every((n) => Number.isInteger(n) && n > 0 && n <= 2147483647)) {
    fail(400, "Draf tidak valid.");
  }
  return { id, revision };
}

function time(body) {
  const { start, end } = body;
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || start >= end || end > 1440) {
    fail(400, "Jam mulai dan selesai harus berada dalam hari jadwal.");
  }
  return { start, end };
}

areaRouter.post("/drafts", requireManage, handler(async (req, date, area) => {
  const body = req.body || {};
  const { start, end } = time(body);
  const spk = typeof body.spk === "string" ? body.spk.trim() : "";
  const product = typeof body.product === "string" ? body.product.trim() : "";
  const { machineId, target } = body;
  if (!spk || spk.length > 60 || !product || product.length > 120 ||
      !Number.isInteger(machineId) || machineId <= 0 || machineId > 2147483647 ||
      !Number.isFinite(target) || target < 0.01 || target > 9999999999.99 ||
      (area.unit === "pcs" && !Number.isInteger(target))) {
    fail(400, "Lengkapi mesin, nomor SPK, produk, dan target " + area.unit + " yang valid.");
  }
  return change(date, area, async (tx) => {
    const result = await dateRequest(tx, date, area)
      .input("machine", sql.Int, machineId)
      .input("spk", sql.NVarChar(60), spk)
      .input("product", sql.NVarChar(120), product)
      .input("target", sql.Decimal(12, 2), target)
      .input("start", sql.Int, start)
      .input("end", sql.Int, end)
      .query(`
        INSERT INTO dbo.WashingSchedule
          (Area, ScheduleDate, MachineId, Spk, Product, TargetQuantity, StartMinute, EndMinute)
        SELECT @area, @date, IdMesin, @spk, @product, @target, @start, @end
        FROM ${area.table}
        WHERE IdMesin = @machine AND ISNULL(Enable, 1) = 1 ${machineScope(area)}
      `);
    if (!result.rowsAffected[0]) fail(400, "Pilih mesin aktif di area ini.");
  });
}));

areaRouter.patch("/drafts/:id", requireManage, handler(async (req, date, area) => {
  const id = Number(req.params.id);
  const body = req.body || {};
  const { start, end } = time(body);
  const revision = body.revision;
  if (![id, revision].every((n) => Number.isInteger(n) && n > 0 && n <= 2147483647)) {
    fail(400, "Draf tidak valid.");
  }
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const spk = has("spk") ? (typeof body.spk === "string" ? body.spk.trim() : "") : null;
  const product = has("product")
    ? typeof body.product === "string"
      ? body.product.trim()
      : ""
    : null;
  const machineId = has("machineId") ? body.machineId : null;
  const target = has("target") ? body.target : null;
  if (
    (has("spk") && (!spk || spk.length > 60)) ||
    (has("product") && (!product || product.length > 120)) ||
    (has("machineId") &&
      (!Number.isInteger(machineId) || machineId <= 0 || machineId > 2147483647)) ||
    (has("target") &&
      (!Number.isFinite(target) ||
        target < 0.01 ||
        target > 9999999999.99 ||
        (area.unit === "pcs" && !Number.isInteger(target))))
  ) {
    fail(400, "Lengkapi mesin, nomor SPK, produk, dan target " + area.unit + " yang valid.");
  }
  return change(date, area, async (tx) => {
    if (machineId !== null) {
      const machineResult = await dateRequest(tx, date, area)
        .input("machine", sql.Int, machineId)
        .query(`
          SELECT 1 AS ok FROM ${area.table}
          WHERE IdMesin = @machine AND ISNULL(Enable, 1) = 1 ${machineScope(area)}
        `);
      if (!machineResult.recordset.length) fail(400, "Pilih mesin aktif di area ini.");
    }
    const result = await dateRequest(tx, date, area)
      .input("id", sql.Int, id)
      .input("revision", sql.Int, revision)
      .input("start", sql.Int, start)
      .input("end", sql.Int, end)
      .input("machine", sql.Int, machineId)
      .input("spk", sql.NVarChar(60), spk)
      .input("product", sql.NVarChar(120), product)
      .input("target", sql.Decimal(12, 2), target)
      .query(`
        UPDATE dbo.WashingSchedule
        SET StartMinute = @start, EndMinute = @end,
            MachineId = COALESCE(@machine, MachineId),
            Spk = COALESCE(@spk, Spk),
            Product = COALESCE(@product, Product),
            TargetQuantity = COALESCE(@target, TargetQuantity),
            Revision = Revision + 1
        WHERE Area = @area AND ScheduleDate = @date AND Id = @id AND PublishedAt IS NULL
          AND Revision = @revision
      `);
    if (!result.rowsAffected[0]) fail(409, "Draf berubah. Muat ulang jadwal dan coba lagi.");
  });
}));

function pullProductionNo(req) {
  const productionNo =
    typeof req.body?.productionNo === "string" ? req.body.productionNo.trim() : "";
  if (!productionNo || productionNo.length > 50) {
    fail(400, "Nomor produksi tidak valid.");
  }
  return productionNo;
}

areaRouter.post(
  "/drafts/:id/pull",
  (req, res, next) => requirePermission(req.scheduleArea.read)(req, res, next),
  handler(async (req, date, area) => {
    const id = Number(req.params.id);
    const productionNo = pullProductionNo(req);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
      fail(400, "Draf tidak valid.");
    }
    return change(date, area, async (tx) => {
      const result = await dateRequest(tx, date, area)
        .input("id", sql.Int, id)
        .input("productionNo", sql.NVarChar(50), productionNo)
        .input("username", sql.NVarChar(128), req.username)
        .query(`
          UPDATE dbo.WashingSchedule
          SET PulledAt = SYSUTCDATETIME(), PulledBy = @username, ProductionNo = @productionNo
          WHERE Area = @area AND ScheduleDate = @date AND Id = @id
            AND PublishedAt IS NOT NULL AND ProductionNo IS NULL
        `);
      if (!result.rowsAffected[0]) {
        fail(409, "Jadwal sudah ditarik ke produksi lain atau belum terbit.");
      }
    });
  }),
);

areaRouter.delete("/drafts/:id", requireManage, handler(async (req, date, area) => {
  const { id, revision } = draftIdentity(req);
  return change(date, area, async (tx) => {
    const result = await dateRequest(tx, date, area)
      .input("id", sql.Int, id)
      .input("revision", sql.Int, revision)
      .query(`
        DELETE FROM dbo.WashingSchedule
        WHERE Area = @area AND ScheduleDate = @date AND Id = @id AND PublishedAt IS NULL
          AND Revision = @revision
      `);
    if (!result.rowsAffected[0]) fail(409, "Draf berubah. Muat ulang jadwal dan coba lagi.");
  });
}));

areaRouter.post("/publish", requireManage, handler((req, date, area) =>
  change(date, area, async (tx) => {
    const entries = await list(tx, date, area, true);
    const drafts = entries.filter((entry) => !entry.published);
    const expected = req.body?.drafts;
    if (!drafts.length || !Array.isArray(expected) || expected.length !== drafts.length ||
        drafts.some((draft) => !expected.some((item) =>
          item?.id === draft.id && item?.revision === draft.revision))) {
      fail(409, "Daftar draf berubah. Muat ulang jadwal sebelum menerbitkan.");
    }
    if (conflictIds(entries).length) fail(409, "Masih ada jadwal mesin yang bentrok.");
    await dateRequest(tx, date, area)
      .input("username", sql.NVarChar(128), req.username)
      .query(`
        UPDATE dbo.WashingSchedule SET PublishedAt = SYSUTCDATETIME(),
          PublishedBy = @username, Revision = Revision + 1
        WHERE Area = @area AND ScheduleDate = @date AND PublishedAt IS NULL
      `);
  })
));

module.exports = router;
module.exports.draftIdentity = draftIdentity;
module.exports.pullProductionNo = pullProductionNo;
