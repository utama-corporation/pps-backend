const { sql, poolPromise } = require("../../../core/config/db");
const {
  assertOutputJenisChangeAllowed,
} = require("../../../core/utils/output-jenis-guard");
const {
  assertNotDiscontinued,
  assertLabelEditAllowed,
} = require("../../../core/utils/discontinue-guard");

const {
  resolveEffectiveDateForCreate,
  toDateOnly,
  assertNotLocked,
  formatYMD,
  loadDocDateOnlyFromConfig,
} = require("../../../core/shared/tutup-transaksi-guard");

const {
  parseJamToInt,
  calcJamKerjaFromStartEnd,
} = require("../../../core/utils/jam-kerja-helper");

const sharedInputService = require("../../../core/shared/produksi-input.service");

const {
  badReq,
  conflict,
  notFound,
} = require("../../../core/utils/http-error");
const {
  getFormulaInputsByCategory,
} = require("../../../core/shared/production-formula.service");

const { applyAuditContext } = require("../../../core/utils/db-audit-context");
const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");

function formatTanggalPanjangIndonesia(value) {
  if (!value) return null;

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  return new Intl.DateTimeFormat("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

async function assertNoIncompleteProduksiForMesin(tx, idMesin) {
  const mesinId = Number(idMesin);
  if (!Number.isInteger(mesinId) || mesinId <= 0) {
    throw badReq("idMesin wajib integer positif");
  }

  const activeRes = await new sql.Request(tx).input("IdMesin", sql.Int, mesinId)
    .query(`
      SELECT TOP 1
        NoCrusherProduksi,
        Tanggal,
        Shift
      FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
      WHERE IdMesin = @IdMesin
        AND ISNULL(IsComplete, 0) = 0
      ORDER BY Tanggal ASC, HourStart ASC, NoCrusherProduksi ASC;
    `);

  const activeRow = activeRes.recordset?.[0] || null;
  const activeNoProduksi = String(activeRow?.NoCrusherProduksi || "").trim();

  if (activeNoProduksi) {
    const tanggalPanjang =
      formatTanggalPanjangIndonesia(activeRow?.Tanggal) || "-";
    const shiftText =
      activeRow?.Shift == null || activeRow?.Shift === ""
        ? "-"
        : String(activeRow.Shift).trim();

    throw conflict(
      `Terdapat produksi yang belum di selesaikan pada ${tanggalPanjang}, shift ${shiftText} dengan Nomor Produksi ${activeNoProduksi}. Selesaikan produksi tersebut terlebih dahulu.`,
    );
  }
}

/**
 * Paginated fetch for dbo.CrusherProduksi_h
 * Columns available:
 *  NoCrusherProduksi, Tanggal, IdMesin, IdOperator, Jam, Shift, CreateBy,
 *  CheckBy1, CheckBy2, ApproveBy, JmlhAnggota, Hadir, HourMeter, HourStart, HourEnd
 *
 * We LEFT JOIN to masters and ALIAS Jam -> JamKerja for UI compatibility.
 */
async function getAllProduksi(
  page = 1,
  pageSize = 20,
  search = "",
  idMesin = null,
  tanggal = null,
  shift = null,
) {
  const pool = await poolPromise;

  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(200, Number(pageSize) || 20));
  const offset = (p - 1) * ps;

  const searchTerm = (search || "").trim();

  const whereClause = `
    WHERE (@search = '' OR h.NoCrusherProduksi LIKE '%' + @search + '%')
      AND (@idMesin IS NULL OR h.IdMesin = @idMesin)
      AND (@tanggal IS NULL OR CONVERT(date, h.Tanggal) = @tanggal)
      AND (@shift IS NULL OR h.Shift = @shift)
  `;

  // 1) Count (lightweight)
  const countQry = `
    SELECT COUNT(1) AS total
    FROM dbo.CrusherProduksi_h h WITH (NOLOCK)
    ${whereClause};
  `;

  const countReq = pool.request();
  countReq.input("search", sql.VarChar(100), searchTerm);
  countReq.input("idMesin", sql.Int, idMesin);
  countReq.input("tanggal", sql.Date, tanggal);
  countReq.input("shift", sql.Int, shift);

  const countRes = await countReq.query(countQry);
  const total = countRes.recordset?.[0]?.total || 0;

  if (total === 0) return { data: [], total: 0 };

  // 2) Data + Flag Tutup Transaksi
  const dataQry = `
    ;WITH LastClosed AS (
      SELECT TOP 1
        CONVERT(date, PeriodHarian) AS LastClosedDate
      FROM dbo.MstTutupTransaksiHarian WITH (NOLOCK)
      WHERE [Lock] = 1
      ORDER BY CONVERT(date, PeriodHarian) DESC, Id DESC
    ),
    OpRows AS (
      SELECT
        od.NoCrusherProduksi,
        od.IdOperator
      FROM dbo.CrusherProduksiOperator_d od WITH (NOLOCK)
      INNER JOIN dbo.CrusherProduksi_h h WITH (NOLOCK) ON h.NoCrusherProduksi = od.NoCrusherProduksi
      ${whereClause}
    ),
    OpDistinct AS (
      SELECT DISTINCT
        NoCrusherProduksi,
        IdOperator
      FROM OpRows
      WHERE IdOperator IS NOT NULL
    )
    SELECT
      h.NoCrusherProduksi,
      h.Tanggal,
      h.IdMesin,
      ms.NamaMesin,
      h.IdRegu,
      rg.NamaRegu,
      JSON_QUERY(
        COALESCE(
          (
            SELECT d.IdOperator AS [value]
            FROM OpDistinct d
            WHERE d.NoCrusherProduksi = h.NoCrusherProduksi
            ORDER BY d.IdOperator
            FOR JSON PATH
          ),
          '[]'
        )
      ) AS IdOperators,
      COALESCE(
        (
          SELECT STRING_AGG(opd.NamaOperator, ', ')
          FROM OpDistinct d
          INNER JOIN dbo.MstOperator opd WITH (NOLOCK) ON opd.IdOperator = d.IdOperator
          WHERE d.NoCrusherProduksi = h.NoCrusherProduksi
        ),
        ''
      ) AS NamaOperators,
      h.OutputJenisId,
      mc.NamaCrusher AS OutputJenisNama,
      h.Jam         AS JamKerja,
      h.Shift,
      h.IsComplete,
      h.CreateBy,
      h.CheckBy1,
      h.CheckBy2,
      h.ApproveBy,
      h.JmlhAnggota,
      h.Hadir,
      h.HourMeter,
      CONVERT(VARCHAR(8), h.HourStart, 108) AS HourStart,
      CONVERT(VARCHAR(8), h.HourEnd, 108) AS HourEnd,

      -- (opsional utk frontend)
      lc.LastClosedDate AS LastClosedDate,

      -- ✅ flag tutup transaksi
      CASE
        WHEN lc.LastClosedDate IS NOT NULL
         AND CONVERT(date, h.Tanggal) <= lc.LastClosedDate
        THEN CAST(1 AS bit)
        ELSE CAST(0 AS bit)
      END AS IsLocked

    FROM dbo.CrusherProduksi_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstMesin    ms WITH (NOLOCK) ON ms.IdMesin     = h.IdMesin
    LEFT JOIN dbo.MstCrusher  mc WITH (NOLOCK) ON mc.IdCrusher   = h.OutputJenisId
    LEFT JOIN dbo.MstRegu     rg WITH (NOLOCK) ON rg.IdRegu      = h.IdRegu

    OUTER APPLY (
      SELECT TOP 1 LastClosedDate
      FROM LastClosed
    ) lc

    ${whereClause}

    -- rekomendasi: urut by tanggal + jam + no
    ORDER BY h.NoCrusherProduksi DESC, h.Tanggal DESC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
  `;

  const dataReq = pool.request();
  dataReq.input("search", sql.VarChar(100), searchTerm);
  dataReq.input("idMesin", sql.Int, idMesin);
  dataReq.input("tanggal", sql.Date, tanggal);
  dataReq.input("shift", sql.Int, shift);
  dataReq.input("offset", sql.Int, offset);
  dataReq.input("limit", sql.Int, ps);

  const dataRes = await dataReq.query(dataQry);
  const data = (dataRes.recordset || []).map((row) => {
    let idOperators = [];
    if (Array.isArray(row.IdOperators)) {
      idOperators = row.IdOperators;
    } else if (typeof row.IdOperators === "string" && row.IdOperators.trim()) {
      try {
        idOperators = JSON.parse(row.IdOperators);
      } catch (_) {
        idOperators = [];
      }
    }

    const normalized = idOperators
      .map((v) => Number(v?.value ?? v))
      .filter((n) => Number.isFinite(n))
      .map((n) => Math.trunc(n));

    return {
      ...row,
      IdOperators: [...new Set(normalized)],
    };
  });

  return { data, total };
}

/**
 * GET CrusherProduksi_h by date
 * - Links to MstMesin for NamaMesin
 * - Aggregates output NoCrusher from CrusherProduksiOutput → "OutputNoCrusher" (comma-separated)
 *
 * Tables:
 *  - dbo.CrusherProduksi_h       (NoCrusherProduksi, Tanggal, IdMesin, IdOperator, Jam, Shift, ...)
 *  - dbo.MstMesin                (IdMesin -> NamaMesin)
 *  - dbo.CrusherProduksiOutput   (NoCrusherProduksi -> NoCrusher)
 */
async function getProduksiByDate({ date, idMesin = null, shift = null }) {
  const pool = await poolPromise;
  const request = pool.request();

  const filters = ["CONVERT(date, h.Tanggal) = @date"];
  request.input("date", sql.Date, date);

  if (idMesin) {
    filters.push("h.IdMesin = @idMesin");
    request.input("idMesin", sql.Int, idMesin);
  }

  if (shift && shift.length > 0) {
    filters.push("h.Shift = @shift");
    request.input("shift", sql.VarChar, shift);
  }

  const whereClause = filters.join(" AND ");

  // STRING_AGG requires SQL Server 2017+, your env is SQL 2022 — good.
  const query = `
    SELECT
      h.NoCrusherProduksi,
      CONVERT(date, h.Tanggal) AS Tanggal,
      h.IdMesin,
      m.NamaMesin,
      h.IdOperator,
      h.Jam,
      h.Shift,
      h.CreateBy,
      h.CheckBy1,
      h.CheckBy2,
      h.ApproveBy,
      h.JmlhAnggota,
      h.Hadir,
      h.HourMeter,
      h.IsComplete,

      -- outputs connected to this produksi
      (
        SELECT STRING_AGG(cpo.NoCrusher, ', ')
        FROM dbo.CrusherProduksiOutput cpo
        WHERE cpo.NoCrusherProduksi = h.NoCrusherProduksi
      ) AS OutputNoCrusher

    FROM dbo.CrusherProduksi_h h
    LEFT JOIN dbo.MstMesin m ON m.IdMesin = h.IdMesin
    WHERE ${whereClause}
    ORDER BY h.Jam ASC, h.NoCrusherProduksi ASC;
  `;

  const result = await request.query(query);
  return result.recordset || [];
}

/**
 * GET enabled MstCrusher (for dropdowns)
 * MstCrusher: IdCrusher, NamaCrusher, Enable
 */
async function getCrusherMasters() {
  const pool = await poolPromise;
  const request = pool.request();

  const query = `
    SELECT
      mc.IdCrusher,
      mc.NamaCrusher,
      mc.Enable
    FROM dbo.MstCrusher mc
    WHERE ISNULL(mc.Enable, 1) = 1
    ORDER BY mc.NamaCrusher;
  `;

  const result = await request.query(query);
  return result.recordset || [];
}

// crusher-produksi.service.js (revised)

// pastikan import sesuai project kamu
// const { poolPromise, sql } = require('../config/db');  // atau path yang kamu pakai
// const { generateNextCode } = require('../core/utils/sequence-code-helper');
// const { applyAuditContext } = require('../services/audit/apply-audit-context'); // contoh
// const { assertNotLocked } = require('../services/lock/lock-service');           // contoh
// const { badReq, conflict } = require('../core/utils/errors');                  // contoh
// const { toDateOnly, parseJamToInt, calcJamKerjaFromStartEnd } = require('../core/utils/date-helper'); // contoh

async function createCrusherProduksi(payload, ctx) {
  // ===============================
  // 0) Validasi payload basic (business)
  // ===============================
  const body = payload && typeof payload === "object" ? payload : {};
  const operatorIdsRaw = Array.isArray(body?.idOperators)
    ? body.idOperators
    : body?.idOperator != null
      ? [body.idOperator]
      : [];
  const operatorIds = [
    ...new Set(
      operatorIdsRaw
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.trunc(n)),
    ),
  ];
  const primaryOperatorId = operatorIds[0] ?? null;

  const must = [];
  if (!body?.tanggal) must.push("tanggal");
  if (body?.idMesin == null) must.push("idMesin");
  if (primaryOperatorId == null) must.push("idOperator");
  if (body?.outputJenisId == null) must.push("outputJenisId");
  if (body?.idRegu == null) must.push("idRegu");
  if (body?.shift == null) must.push("shift");
  if (must.length) throw badReq(`Field wajib: ${must.join(", ")}`);

  // jam bisa dari body.jam atau dihitung dari hourStart-hourEnd
  let jamKerja = body?.jam ?? null;
  if (jamKerja == null) {
    const calc = calcJamKerjaFromStartEnd(body?.hourStart, body?.hourEnd);
    if (calc != null) jamKerja = calc;
  }
  if (jamKerja == null)
    throw badReq("Field wajib: jam (atau isi hourStart-hourEnd)");

  const jamInt = parseJamToInt(jamKerja);
  const docDateOnly = toDateOnly(body.tanggal);

  // ===============================
  // 1) Validasi + normalisasi ctx (audit)
  // ===============================
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim(); // boleh kosong

  const auditCtx = {
    actorId: Math.trunc(actorIdNum),
    actorUsername,
    requestId,
  };

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // Barang discontinue tidak boleh dipakai sebagai jenis output baru
    await assertNotDiscontinued(tx, "crusher", body.outputJenisId);

    // =====================================================
    // 2) Set SESSION_CONTEXT untuk trigger audit (1x di awal tx)
    // =====================================================
    const auditReq = new sql.Request(tx);
    const audit = await applyAuditContext(auditReq, auditCtx);

    // =====================================================
    // 3) Guard tutup transaksi (CREATE = WRITE)
    // =====================================================
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "create CrusherProduksi",
      useLock: true,
    });

    // =====================================================
    // 4) Precondition: satu mesin tidak boleh punya produksi crusher
    // aktif lebih dari satu pada saat create.
    // =====================================================
    await assertNoIncompleteProduksiForMesin(tx, body.idMesin);

    // =====================================================
    // 5) Generate NoCrusherProduksi via generateNextCode()
    //    Format: G.0000000001
    // =====================================================
    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.CrusherProduksi_h",
        columnName: "NoCrusherProduksi",
        prefix: "G.",
        width: 10,
      });

    let noCrusherProduksi = await gen();

    // optional double-check (lebih bagus kalau kolom ada UNIQUE)
    const exist = await new sql.Request(tx).input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      noCrusherProduksi,
    ).query(`
        SELECT 1
        FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoCrusherProduksi = @NoCrusherProduksi
      `);

    if (exist.recordset.length > 0) {
      const retry = await gen();
      const exist2 = await new sql.Request(tx).input(
        "NoCrusherProduksi",
        sql.VarChar(50),
        retry,
      ).query(`
          SELECT 1
          FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
          WHERE NoCrusherProduksi = @NoCrusherProduksi
        `);

      if (exist2.recordset.length > 0) {
        throw conflict("Gagal generate NoCrusherProduksi unik, coba lagi.");
      }
      noCrusherProduksi = retry;
    }

    // =====================================================
    // 5) Insert header (OUTPUT ... INTO @out) + safe time cast
    // =====================================================
    const rqIns = new sql.Request(tx);
    rqIns
      .input("NoCrusherProduksi", sql.VarChar(50), noCrusherProduksi)
      .input("Tanggal", sql.Date, docDateOnly)
      .input("IdMesin", sql.Int, body.idMesin)
      .input("IdOperator", sql.Int, primaryOperatorId)
      .input("OutputJenisId", sql.Int, body.outputJenisId ?? null)
      .input("IdRegu", sql.Int, body.idRegu ?? null)
      .input("Jam", sql.Int, jamInt)
      .input("Shift", sql.Int, body.shift)
      .input("CreateBy", sql.VarChar(100), body.createBy) // controller overwrite
      .input("CheckBy1", sql.VarChar(100), body.checkBy1 ?? null)
      .input("CheckBy2", sql.VarChar(100), body.checkBy2 ?? null)
      .input("ApproveBy", sql.VarChar(100), body.approveBy ?? null)
      .input("JmlhAnggota", sql.Int, body.jmlhAnggota ?? null)
      .input("Hadir", sql.Int, body.hadir ?? null)
      .input("HourMeter", sql.Decimal(18, 2), body.hourMeter ?? null)
      // kirim string, biar SQL yang CAST ke time(7)
      .input("HourStart", sql.VarChar(20), body.hourStart ?? null)
      .input("HourEnd", sql.VarChar(20), body.hourEnd ?? null);

    const insertSql = `
      DECLARE @out TABLE (
        NoCrusherProduksi varchar(50),
        Tanggal           date,
        IdMesin           int,
        IdOperator        int,
        OutputJenisId     int,
        IdRegu            int,
        Jam               int,
        Shift             int,
        CreateBy          varchar(100),
        CheckBy1          varchar(100),
        CheckBy2          varchar(100),
        ApproveBy         varchar(100),
        JmlhAnggota       int,
        Hadir             int,
        HourMeter         decimal(18,2),
        HourStart         time(7),
        HourEnd           time(7)
      );

      INSERT INTO dbo.CrusherProduksi_h (
        NoCrusherProduksi,
        Tanggal,
        IdMesin,
        IdOperator,
        OutputJenisId,
        IdRegu,
        Jam,
        Shift,
        CreateBy,
        CheckBy1,
        CheckBy2,
        ApproveBy,
        JmlhAnggota,
        Hadir,
        HourMeter,
        HourStart,
        HourEnd
      )
      OUTPUT
        INSERTED.NoCrusherProduksi,
        INSERTED.Tanggal,
        INSERTED.IdMesin,
        INSERTED.IdOperator,
        INSERTED.OutputJenisId,
        INSERTED.IdRegu,
        INSERTED.Jam,
        INSERTED.Shift,
        INSERTED.CreateBy,
        INSERTED.CheckBy1,
        INSERTED.CheckBy2,
        INSERTED.ApproveBy,
        INSERTED.JmlhAnggota,
        INSERTED.Hadir,
        INSERTED.HourMeter,
        INSERTED.HourStart,
        INSERTED.HourEnd
      INTO @out
      VALUES (
        @NoCrusherProduksi,
        @Tanggal,
        @IdMesin,
        @IdOperator,
        @OutputJenisId,
        @IdRegu,
        @Jam,
        @Shift,
        @CreateBy,
        @CheckBy1,
        @CheckBy2,
        @ApproveBy,
        @JmlhAnggota,
        @Hadir,
        @HourMeter,
        CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL ELSE CAST(@HourStart AS time(7)) END,
        CASE WHEN @HourEnd   IS NULL OR LTRIM(RTRIM(@HourEnd))   = '' THEN NULL ELSE CAST(@HourEnd   AS time(7)) END
      );

      SELECT * FROM @out;
    `;

    const insRes = await rqIns.query(insertSql);

    if (operatorIds.length > 0) {
      const rqOp = new sql.Request(tx);
      rqOp.input("NoCrusherProduksi", sql.VarChar(50), noCrusherProduksi);
      const opValues = operatorIds.map((opId, i) => {
        const p = `DetailOp${i}`;
        rqOp.input(p, sql.Int, opId);
        return `(@NoCrusherProduksi, @${p})`;
      });
      await rqOp.query(`
        INSERT INTO dbo.CrusherProduksiOperator_d (NoCrusherProduksi, IdOperator)
        VALUES ${opValues.join(", ")};
      `);
    }

    await tx.commit();

    return {
      header: {
        ...(insRes.recordset?.[0] || {}),
        IdOperators: operatorIds,
      },
      audit, // optional debug/tracing
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * UPDATE CRUSHER PRODUCTION HEADER
 * Supports partial updates of header fields
 * Automatically syncs DateUsage for all inputs when Tanggal is changed
 */
async function updateCrusherProduksi(noCrusherProduksi, payload, ctx) {
  if (!noCrusherProduksi) throw badReq("noCrusherProduksi wajib");

  // Guard: jenis output header tidak boleh diubah bila produksi sudah
  // memiliki data input atau output.
  await assertOutputJenisChangeAllowed({
    noProduksi: noCrusherProduksi,
    newOutputJenisId: payload?.outputJenisId,
    headerTable: "CrusherProduksi_h",
    headerPk: "NoCrusherProduksi",
    outputTables: ["CrusherProduksiOutput"],
    outputPk: "NoCrusherProduksi",
    fetchInputs,
  });

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // Barang discontinue tidak boleh dipakai sebagai jenis output baru
    await assertLabelEditAllowed(tx, "crusher", {
      headerTable: "CrusherProduksi_h",
      keyCol: "NoCrusherProduksi",
      key: noCrusherProduksi,
      itemCol: "OutputJenisId",
      newItemId: payload?.outputJenisId,
    });

    // =====================================================
    // 0) SET AUDIT CONTEXT (PERSIS WASHING)
    // =====================================================
    const actorIdNum = Number(ctx?.actorId);
    if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
      throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
    }

    const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
    const requestId = String(ctx?.requestId || "").trim();

    const auditReq = new sql.Request(tx);
    await applyAuditContext(auditReq, {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    // =====================================================
    // 1) LOAD DOC DATE (LOCK)
    // =====================================================
    const { docDateOnly: oldDocDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "crusherProduksi",
      codeValue: noCrusherProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // =====================================================
    // 2) HANDLE TANGGAL
    // =====================================================
    const isChangingDate = payload?.tanggal !== undefined;
    let newDocDateOnly = null;

    if (isChangingDate) {
      if (!payload.tanggal) throw badReq("tanggal tidak boleh kosong");
      newDocDateOnly = resolveEffectiveDateForCreate(payload.tanggal);
    }

    // =====================================================
    // 3) GUARD TUTUP TRANSAKSI
    // =====================================================
    await assertNotLocked({
      date: oldDocDateOnly,
      runner: tx,
      action: "update CrusherProduksi (current date)",
      useLock: true,
    });

    if (isChangingDate) {
      await assertNotLocked({
        date: newDocDateOnly,
        runner: tx,
        action: "update CrusherProduksi (new date)",
        useLock: true,
      });
    }

    // =====================================================
    // 4) BUILD DYNAMIC SET
    // =====================================================
    const sets = [];
    const rqUpd = new sql.Request(tx);

    if (isChangingDate) {
      sets.push("Tanggal = @Tanggal");
      rqUpd.input("Tanggal", sql.Date, newDocDateOnly);
    }

    if (payload.idMesin !== undefined) {
      sets.push("IdMesin = @IdMesin");
      rqUpd.input("IdMesin", sql.Int, payload.idMesin);
    }

    if (payload.idOperator !== undefined) {
      sets.push("IdOperator = @IdOperator");
      rqUpd.input("IdOperator", sql.Int, payload.idOperator);
    }

    if (payload.shift !== undefined) {
      sets.push("Shift = @Shift");
      rqUpd.input("Shift", sql.Int, payload.shift);
    }

    if (payload.outputJenisId !== undefined) {
      sets.push("OutputJenisId = @OutputJenisId");
      rqUpd.input("OutputJenisId", sql.Int, payload.outputJenisId ?? null);
    }

    if (payload.checkBy1 !== undefined) {
      sets.push("CheckBy1 = @CheckBy1");
      rqUpd.input("CheckBy1", sql.VarChar(100), payload.checkBy1 ?? null);
    }

    if (payload.checkBy2 !== undefined) {
      sets.push("CheckBy2 = @CheckBy2");
      rqUpd.input("CheckBy2", sql.VarChar(100), payload.checkBy2 ?? null);
    }

    if (payload.approveBy !== undefined) {
      sets.push("ApproveBy = @ApproveBy");
      rqUpd.input("ApproveBy", sql.VarChar(100), payload.approveBy ?? null);
    }

    if (payload.jmlhAnggota !== undefined) {
      sets.push("JmlhAnggota = @JmlhAnggota");
      rqUpd.input("JmlhAnggota", sql.Int, payload.jmlhAnggota ?? null);
    }

    if (payload.hadir !== undefined) {
      sets.push("Hadir = @Hadir");
      rqUpd.input("Hadir", sql.Int, payload.hadir ?? null);
    }

    if (payload.hourMeter !== undefined) {
      sets.push("HourMeter = @HourMeter");
      rqUpd.input("HourMeter", sql.Decimal(18, 2), payload.hourMeter ?? null);
    }

    if (payload.jam !== undefined) {
      const jamInt = payload.jam === null ? null : parseJamToInt(payload.jam);
      sets.push("Jam = @Jam");
      rqUpd.input("Jam", sql.Int, jamInt);
    }

    if (payload.hourStart !== undefined) {
      sets.push(`
        HourStart =
          CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL
               ELSE CAST(@HourStart AS time(7)) END
      `);
      rqUpd.input("HourStart", sql.VarChar(20), payload.hourStart ?? null);
    }

    if (payload.hourEnd !== undefined) {
      sets.push(`
        HourEnd =
          CASE WHEN @HourEnd IS NULL OR LTRIM(RTRIM(@HourEnd)) = '' THEN NULL
               ELSE CAST(@HourEnd AS time(7)) END
      `);
      rqUpd.input("HourEnd", sql.VarChar(20), payload.hourEnd ?? null);
    }

    if (sets.length === 0) throw badReq("No fields to update");

    rqUpd.input("NoCrusherProduksi", sql.VarChar(50), noCrusherProduksi);

    const sqlUpdate = `
      UPDATE dbo.CrusherProduksi_h
      SET ${sets.join(", ")}
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      SELECT *
      FROM dbo.CrusherProduksi_h
      WHERE NoCrusherProduksi = @NoCrusherProduksi;
    `;

    const resUpd = await rqUpd.query(sqlUpdate);
    const updatedHeader = resUpd.recordset?.[0] || null;

    await tx.commit();
    return { header: updatedHeader };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * DELETE CRUSHER PRODUCTION
 * Deletes header and all related inputs/partials
 * Validates that no outputs exist before deletion
 * Resets DateUsage and IsPartial flags for affected materials
 */
async function deleteCrusherProduksi(noCrusherProduksi, ctx) {
  if (!noCrusherProduksi) throw badReq("noCrusherProduksi wajib");

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // =====================================================
    // 0) SET SESSION_CONTEXT (WAJIB untuk trigger audit)
    // =====================================================
    const actorIdNum = Number(ctx?.actorId);
    if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
      throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
    }

    const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
    const requestId = String(ctx?.requestId || "").trim();

    const auditReq = new sql.Request(tx);
    await applyAuditContext(auditReq, {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    // -------------------------------------------------------
    // 1) AMBIL docDateOnly DARI CONFIG (LOCK HEADER)
    // -------------------------------------------------------
    const { docDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "crusherProduksi",
      codeValue: noCrusherProduksi,
      runner: tx,
      useLock: true, // DELETE = write
      throwIfNotFound: true,
    });

    // -------------------------------------------------------
    // 2) GUARD TUTUP TRANSAKSI
    // -------------------------------------------------------
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "delete CrusherProduksi",
      useLock: true,
    });

    // -------------------------------------------------------
    // 3) CEK OUTPUT
    // -------------------------------------------------------
    const rqCheck = new sql.Request(tx);
    const outCheck = await rqCheck.input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      noCrusherProduksi,
    ).query(`
        SELECT COUNT(*) AS CntOutput
        FROM dbo.CrusherProduksiOutput
        WHERE NoCrusherProduksi = @NoCrusherProduksi;
      `);

    const hasOutput = (outCheck.recordset?.[0]?.CntOutput || 0) > 0;
    if (hasOutput) {
      throw badReq(
        "Tidak dapat menghapus Nomor Produksi ini karena memiliki data output.",
      );
    }

    // -------------------------------------------------------
    // 4) DELETE INPUT + PARTIAL + RESET + DELETE HEADER
    // -------------------------------------------------------
    const req = new sql.Request(tx);
    req.input("NoCrusherProduksi", sql.VarChar(50), noCrusherProduksi);

    const sqlDelete = `
      ---------------------------------------------------------
      -- TABLE VARIABLE UNTUK MENYIMPAN KEY TERDAMPAK
      ---------------------------------------------------------
      DECLARE @BBKeys TABLE (
        NoBahanBaku varchar(50),
        NoPallet    varchar(50),
        NoSak       varchar(50)
      );

      DECLARE @BonggolanKeys TABLE (
        NoBonggolan varchar(50)
      );

      DECLARE @RejectKeys TABLE (
        NoReject varchar(50)
      );

      ---------------------------------------------------------
      -- 1. BAHAN BAKU (FULL + PARTIAL)
      ---------------------------------------------------------
      INSERT INTO @BBKeys (NoBahanBaku, NoPallet, NoSak)
      SELECT DISTINCT bb.NoBahanBaku, bb.NoPallet, bb.NoSak
      FROM dbo.BahanBaku_d AS bb
      WHERE EXISTS (
        SELECT 1
        FROM dbo.CrusherProduksiInputBB AS map
        WHERE map.NoCrusherProduksi = @NoCrusherProduksi
          AND map.NoBahanBaku = bb.NoBahanBaku
          AND ISNULL(map.NoPallet,'') = ISNULL(bb.NoPallet,'')
          AND map.NoSak = bb.NoSak
      )
      OR EXISTS (
        SELECT 1
        FROM dbo.CrusherProduksiInputBBPartial AS mp
        JOIN dbo.BahanBakuPartial AS bp
          ON bp.NoBBPartial = mp.NoBBPartial
        WHERE mp.NoCrusherProduksi = @NoCrusherProduksi
          AND bp.NoBahanBaku = bb.NoBahanBaku
          AND ISNULL(bp.NoPallet,'') = ISNULL(bb.NoPallet,'')
          AND bp.NoSak = bb.NoSak
      );

      DELETE bp
      FROM dbo.BahanBakuPartial AS bp
      JOIN dbo.CrusherProduksiInputBBPartial AS mp
        ON mp.NoBBPartial = bp.NoBBPartial
      WHERE mp.NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputBBPartial
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputBB
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      UPDATE bb
      SET bb.DateUsage = NULL,
          bb.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.BahanBakuPartial bp
              WHERE bp.NoBahanBaku = bb.NoBahanBaku
                AND ISNULL(bp.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND bp.NoSak = bb.NoSak
            ) THEN 1 ELSE 0 END
      FROM dbo.BahanBaku_d bb
      JOIN @BBKeys k
        ON k.NoBahanBaku = bb.NoBahanBaku
       AND ISNULL(k.NoPallet,'') = ISNULL(bb.NoPallet,'')
       AND k.NoSak = bb.NoSak;

      ---------------------------------------------------------
      -- 2. BONGGOLAN (FULL ONLY)
      ---------------------------------------------------------
      INSERT INTO @BonggolanKeys (NoBonggolan)
      SELECT DISTINCT map.NoBonggolan
      FROM dbo.CrusherProduksiInputBonggolan map
      WHERE map.NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputBonggolan
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      UPDATE b
      SET b.DateUsage = NULL
      FROM dbo.Bonggolan b
      JOIN @BonggolanKeys k ON k.NoBonggolan = b.NoBonggolan;

      ---------------------------------------------------------
      -- 2b. REJECT (FULL ONLY)
      ---------------------------------------------------------
      INSERT INTO @RejectKeys (NoReject)
      SELECT DISTINCT r.NoReject
      FROM dbo.RejectV2 r
      WHERE EXISTS (
        SELECT 1 FROM dbo.CrusherProduksiInputReject map
        WHERE map.NoCrusherProduksi = @NoCrusherProduksi
          AND map.NoReject = r.NoReject
      )
      OR EXISTS (
        SELECT 1
        FROM dbo.CrusherProduksiInputRejectPartial mp
        JOIN dbo.RejectV2Partial rp ON rp.NoRejectPartial = mp.NoRejectPartial
        WHERE mp.NoCrusherProduksi = @NoCrusherProduksi
          AND rp.NoReject = r.NoReject
      );

      DELETE rp
      FROM dbo.RejectV2Partial rp
      JOIN dbo.CrusherProduksiInputRejectPartial mp
        ON mp.NoRejectPartial = rp.NoRejectPartial
      WHERE mp.NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputRejectPartial
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputReject
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      UPDATE r
      SET r.DateUsage = NULL,
          r.IsPartial = CASE
            WHEN EXISTS (SELECT 1 FROM dbo.RejectV2Partial rp WHERE rp.NoReject = r.NoReject)
            THEN 1 ELSE 0 END
      FROM dbo.RejectV2 r
      JOIN @RejectKeys k ON k.NoReject = r.NoReject;

      ---------------------------------------------------------
      -- 2c. MIXER (FULL + PARTIAL)
      ---------------------------------------------------------
      DECLARE @MixerKeys TABLE (
        NoMixer varchar(50),
        NoSak   int
      );

      INSERT INTO @MixerKeys (NoMixer, NoSak)
      SELECT DISTINCT im.NoMixer, im.NoSak
      FROM dbo.CrusherProduksiInputMixer im
      WHERE im.NoCrusherProduksi = @NoCrusherProduksi;

      INSERT INTO @MixerKeys (NoMixer, NoSak)
      SELECT DISTINCT mdet.NoMixer, mdet.NoSak
      FROM dbo.CrusherProduksiInputMixerPartial mp
      JOIN dbo.MixerPartial mdet ON mdet.NoMixerPartial = mp.NoMixerPartial
      WHERE mp.NoCrusherProduksi = @NoCrusherProduksi
        AND NOT EXISTS (
          SELECT 1 FROM @MixerKeys k
          WHERE k.NoMixer = mdet.NoMixer AND k.NoSak = mdet.NoSak
        );

      -- delete partial rows
      DELETE bp
      FROM dbo.MixerPartial bp
      JOIN dbo.CrusherProduksiInputMixerPartial mp
        ON mp.NoMixerPartial = bp.NoMixerPartial
      WHERE mp.NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputMixerPartial
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      DELETE FROM dbo.CrusherProduksiInputMixer
      WHERE NoCrusherProduksi = @NoCrusherProduksi;

      -- reset source Mixer_d
      UPDATE m
      SET m.DateUsage = NULL,
          m.IsPartial = CASE
            WHEN EXISTS (SELECT 1 FROM dbo.MixerPartial mp2 WHERE mp2.NoMixer = m.NoMixer AND mp2.NoSak = m.NoSak)
            THEN 1 ELSE 0 END
      FROM dbo.Mixer_d m
      JOIN @MixerKeys k
        ON k.NoMixer = m.NoMixer AND k.NoSak = m.NoSak;

      ---------------------------------------------------------
      -- 3. DELETE HEADER (TRIGGER AUDIT AKAN JALAN)
      ---------------------------------------------------------
      DELETE FROM dbo.CrusherProduksi_h
      WHERE NoCrusherProduksi = @NoCrusherProduksi;
    `;

    const res = await req.query(sqlDelete);
    if (res.rowsAffected?.[res.rowsAffected.length - 1] === 0) {
      throw notFound(`NoCrusherProduksi tidak ditemukan: ${noCrusherProduksi}`);
    }

    await tx.commit();
    return { success: true };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * Buka kunci produksi: IsComplete 1 -> 0. Kebalikan dari completeCrusherProduksi.
 */
async function uncompleteCrusherProduksi(noCrusherProduksi, ctx) {
  const no = String(noCrusherProduksi || "").trim();
  if (!no) throw badReq("noCrusherProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const checkRes = await new sql.Request(tx)
      .input("NoCrusherProduksi", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoCrusherProduksi, IsComplete
        FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoCrusherProduksi = @NoCrusherProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoCrusherProduksi tidak ditemukan: ${no}`);
    }
    if (!checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} belum complete.`);
    }

    await new sql.Request(tx)
      .input("NoCrusherProduksi", sql.VarChar(50), no)
      .query(`
        UPDATE dbo.CrusherProduksi_h
        SET IsComplete = 0
        WHERE NoCrusherProduksi = @NoCrusherProduksi;
      `);

    await tx.commit();
    return { noCrusherProduksi: no, isComplete: false, status: "incomplete" };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

async function completeCrusherProduksi(noCrusherProduksi, ctx) {
  const no = String(noCrusherProduksi || "").trim();
  if (!no) throw badReq("noCrusherProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const checkRes = await new sql.Request(tx).input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      no,
    ).query(`
        SELECT TOP 1 NoCrusherProduksi, IsComplete
        FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoCrusherProduksi = @NoCrusherProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoCrusherProduksi tidak ditemukan: ${no}`);
    }

    if (checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} sudah complete.`);
    }

    await new sql.Request(tx).input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      no,
    ).query(`
        UPDATE dbo.CrusherProduksi_h
        SET IsComplete = 1
        WHERE NoCrusherProduksi = @NoCrusherProduksi;
      `);

    await tx.commit();

    return {
      noCrusherProduksi: no,
      isComplete: true,
      status: "complete",
    };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

/**
 * FETCH INPUTS for Crusher Production
 * Categories: BB (with partial) + Bonggolan (no partial)
 */
async function fetchInputs(noCrusherProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noCrusherProduksi);

  const q = `
    /* ===================== [1] MAIN INPUTS (UNION) ===================== */
    
    /* Bahan Baku (non-partial) */
    SELECT 
      'bb' AS Src,
      ibb.NoCrusherProduksi,
      ibb.NoBahanBaku AS Ref1,
      ibb.NoPallet    AS Ref2,
      ibb.NoSak       AS Ref3,
      bb.Berat AS Berat,
      bb.BeratAct AS BeratAct,
      bb.IsPartial AS IsPartial,
      bbh.IdJenisPlastik AS IdJenis,
      jp.Nama           AS NamaJenis
    FROM dbo.CrusherProduksiInputBB ibb WITH (NOLOCK)
    LEFT JOIN dbo.BahanBaku_d bb WITH (NOLOCK)
      ON bb.NoBahanBaku = ibb.NoBahanBaku 
      AND bb.NoPallet = ibb.NoPallet 
      AND bb.NoSak = ibb.NoSak
    LEFT JOIN dbo.BahanBakuPallet_h bbh WITH (NOLOCK)
      ON bbh.NoBahanBaku = ibb.NoBahanBaku 
      AND bbh.NoPallet = ibb.NoPallet
    LEFT JOIN dbo.MstBahanBaku jp WITH (NOLOCK)
      ON jp.IdBB = bbh.IdJenisPlastik
    WHERE ibb.NoCrusherProduksi = @no

    UNION ALL

    /* Bonggolan (no partial) — jenis dari MstBonggolan */
    SELECT
      'bonggolan' AS Src,
      ib.NoCrusherProduksi,
      ib.NoBonggolan AS Ref1,
      CAST(NULL AS varchar(50)) AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      b.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      CAST(NULL AS bit) AS IsPartial,
      b.IdBonggolan AS IdJenis,
      CAST(COALESCE(mb.NamaBonggolan, 'Bonggolan') AS varchar(100)) AS NamaJenis
    FROM dbo.CrusherProduksiInputBonggolan ib WITH (NOLOCK)
    LEFT JOIN dbo.Bonggolan b WITH (NOLOCK)
      ON b.NoBonggolan = ib.NoBonggolan
    LEFT JOIN dbo.MstBonggolan mb WITH (NOLOCK)
      ON mb.IdBonggolan = b.IdBonggolan
    WHERE ib.NoCrusherProduksi = @no

    UNION ALL

    /* Mixer (sak-based) - jenis dari MstMixer */
    SELECT
      'mixer' AS Src,
      im.NoCrusherProduksi,
      im.NoMixer AS Ref1,
      im.NoSak AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      md.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      CAST(NULL AS bit) AS IsPartial,
      mh.IdMixer AS IdJenis,
      mm.Jenis AS NamaJenis
    FROM dbo.CrusherProduksiInputMixer im WITH (NOLOCK)
    LEFT JOIN dbo.Mixer_d md WITH (NOLOCK)
      ON md.NoMixer = im.NoMixer AND md.NoSak = im.NoSak
    LEFT JOIN dbo.Mixer_h mh WITH (NOLOCK)
      ON mh.NoMixer = im.NoMixer
    LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
      ON mm.IdMixer = mh.IdMixer
    WHERE im.NoCrusherProduksi = @no

    UNION ALL

    /* Reject (full only) — jenis dari MstReject */
    SELECT
      'reject' AS Src,
      ir.NoCrusherProduksi,
      ir.NoReject AS Ref1,
      CAST(NULL AS varchar(50)) AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      rj.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      CAST(NULL AS bit) AS IsPartial,
      rj.IdReject AS IdJenis,
      CAST(COALESCE(mr.NamaReject, 'Reject') AS varchar(100)) AS NamaJenis
    FROM dbo.CrusherProduksiInputReject ir WITH (NOLOCK)
    LEFT JOIN dbo.RejectV2 rj WITH (NOLOCK)
      ON rj.NoReject = ir.NoReject
    LEFT JOIN dbo.MstReject mr WITH (NOLOCK)
      ON mr.IdReject = rj.IdReject
    WHERE ir.NoCrusherProduksi = @no
    ORDER BY Ref1 DESC, Ref2 ASC;


    /* =========== [2] PARTIALS (hanya BB yang ada partial) =========== */

    /* BB partial → jenis plastik dari header pallet */
    SELECT
      pmap.NoBBPartial,
      pdet.NoBahanBaku,
      pdet.NoPallet,
      pdet.NoSak,
      pdet.Berat,
      bbh.IdJenisPlastik AS IdJenis,
      jp.Nama           AS NamaJenis
    FROM dbo.CrusherProduksiInputBBPartial pmap WITH (NOLOCK)
    LEFT JOIN dbo.BahanBakuPartial pdet WITH (NOLOCK)
      ON pdet.NoBBPartial = pmap.NoBBPartial
    LEFT JOIN dbo.BahanBakuPallet_h bbh WITH (NOLOCK)
      ON bbh.NoBahanBaku = pdet.NoBahanBaku 
      AND bbh.NoPallet = pdet.NoPallet
    LEFT JOIN dbo.MstBahanBaku jp WITH (NOLOCK)
      ON jp.IdBB = bbh.IdJenisPlastik
    WHERE pmap.NoCrusherProduksi = @no
    ORDER BY pmap.NoBBPartial DESC;

    /* Mixer partial - jenis mixer */
    SELECT
      mmap.NoMixerPartial,
      mdet.NoMixer,
      mdet.NoSak,
      mdet.Berat,
      mh.IdMixer AS IdJenis,
      mm.Jenis AS NamaJenis
    FROM dbo.CrusherProduksiInputMixerPartial mmap WITH (NOLOCK)
    LEFT JOIN dbo.MixerPartial mdet WITH (NOLOCK)
      ON mdet.NoMixerPartial = mmap.NoMixerPartial
    LEFT JOIN dbo.Mixer_h mh WITH (NOLOCK)
      ON mh.NoMixer = mdet.NoMixer
    LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
      ON mm.IdMixer = mh.IdMixer
    WHERE mmap.NoCrusherProduksi = @no
    ORDER BY mmap.NoMixerPartial DESC;

    /* Reject partial → jenis reject */
    SELECT
      rmap.NoRejectPartial,
      rdet.NoReject,
      rdet.Berat,
      rj.IdReject   AS IdJenis,
      mr.NamaReject AS NamaJenis
    FROM dbo.CrusherProduksiInputRejectPartial rmap WITH (NOLOCK)
    LEFT JOIN dbo.RejectV2Partial rdet WITH (NOLOCK)
      ON rdet.NoRejectPartial = rmap.NoRejectPartial
    LEFT JOIN dbo.RejectV2 rj WITH (NOLOCK)
      ON rj.NoReject = rdet.NoReject
    LEFT JOIN dbo.MstReject mr WITH (NOLOCK)
      ON mr.IdReject = rj.IdReject
    WHERE rmap.NoCrusherProduksi = @no
    ORDER BY rmap.NoRejectPartial DESC;
  `;

  const rs = await req.query(q);

  const mainRows = rs.recordsets?.[0] || [];
  const bbPart = rs.recordsets?.[1] || [];
  const mixPart = rs.recordsets?.[2] || [];
  const rejPart = rs.recordsets?.[3] || [];

  const out = {
    bb: [],
    bonggolan: [],
    mixer: [],
    reject: [],
    summary: {
      bb: 0,
      bonggolan: 0,
      mixer: 0,
      reject: 0,
    },
  };

  // MAIN rows
  for (const r of mainRows) {
    const base = {
      berat: r.Berat ?? null,
      beratAct: r.BeratAct ?? null,
      isPartial: r.IsPartial ?? null,
      idJenis: r.IdJenis ?? null,
      namaJenis: r.NamaJenis ?? null,
    };

    switch (r.Src) {
      case "bb":
        out.bb.push({
          noBahanBaku: r.Ref1,
          noPallet: r.Ref2,
          noSak: r.Ref3,
          ...base,
        });
        break;
      case "bonggolan":
        out.bonggolan.push({
          noBonggolan: r.Ref1,
          ...base,
        });
        break;
      case "mixer":
        out.mixer.push({
          noMixer: r.Ref1,
          noSak: r.Ref2,
          ...base,
        });
        break;
      case "reject":
        out.reject.push({
          noReject: r.Ref1,
          ...base,
        });
        break;
    }
  }

  // PARTIAL rows (only BB)
  for (const p of bbPart) {
    out.bb.push({
      noBBPartial: p.NoBBPartial,
      noBahanBaku: p.NoBahanBaku ?? null,
      noPallet: p.NoPallet ?? null,
      noSak: p.NoSak ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
    });
  }

  for (const p of mixPart) {
    out.mixer.push({
      noMixerPartial: p.NoMixerPartial,
      noMixer: p.NoMixer ?? null,
      noSak: p.NoSak ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
    });
  }

  for (const p of rejPart) {
    out.reject.push({
      noRejectPartial: p.NoRejectPartial,
      noReject: p.NoReject ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
    });
  }

  // Summary
  out.summary.bb = out.bb.length;
  out.summary.bonggolan = out.bonggolan.length;
  out.summary.mixer = out.mixer.length;
  out.summary.reject = out.reject.length;

  return out;
}

async function fetchOutputs(noCrusherProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noCrusherProduksi);

  const q = `
    SELECT DISTINCT
      o.NoCrusherProduksi,
      o.NoCrusher,
      c.IdCrusher AS IdJenis,
      mc.NamaCrusher AS NamaJenis,
      ISNULL(c.HasBeenPrinted, 0) AS HasBeenPrinted,
      c.Berat
    FROM dbo.CrusherProduksiOutput o WITH (NOLOCK)
    INNER JOIN dbo.Crusher c WITH (NOLOCK)
      ON c.NoCrusher = o.NoCrusher
    LEFT JOIN dbo.MstCrusher mc WITH (NOLOCK)
      ON mc.IdCrusher = c.IdCrusher
    WHERE o.NoCrusherProduksi = @no
    ORDER BY o.NoCrusher DESC;
  `;

  const rs = await req.query(q);
  const rows = rs.recordset || [];
  return rows.map((r) => ({
    NoProduksi: r.NoCrusherProduksi,
    NoCrusher: r.NoCrusher,
    IdJenis: r.IdJenis ?? null,
    NamaJenis: r.NamaJenis ?? null,
    HasBeenPrinted: r.HasBeenPrinted ?? 0,
    Berat: r.Berat ?? null,
  }));
}

async function getFormulaInputsByNoCrusherProduksi(noCrusherProduksi) {
  const no = String(noCrusherProduksi || "").trim();
  if (!no) throw badReq("noCrusherProduksi wajib");

  const pool = await poolPromise;
  const request = pool.request();
  request.input("NoCrusherProduksi", sql.VarChar(50), no);

  const headerRes = await request.query(`
    SELECT TOP 1
      h.NoCrusherProduksi,
      h.OutputJenisId AS OutputId,
      mc.NamaCrusher AS OutputNama
    FROM dbo.CrusherProduksi_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstCrusher mc WITH (NOLOCK)
      ON mc.IdCrusher = h.OutputJenisId
    WHERE h.NoCrusherProduksi = @NoCrusherProduksi;
  `);

  const header = headerRes.recordset?.[0];
  if (!header) {
    throw notFound(`CrusherProduksi ${no} tidak ditemukan`);
  }

  const outputId = Number(header.OutputId);
  const normalizedOutputs = Number.isFinite(outputId) && outputId > 0
    ? [
        {
          idJenis: outputId,
          namaJenis: header.OutputNama ?? null,
        },
      ]
    : [];

  return {
    noProduksi: no,
    ...(await getFormulaInputsByCategory({
      pool,
      outputCategory: "crusher",
      outputs: normalizedOutputs,
    })),
  };
}

/**
 * VALIDATE LABEL for Crusher Production
 * Only supports: A. (BahanBaku_d) and M. (Bonggolan)
 */
async function validateLabel(labelCode) {
  const pool = await poolPromise;

  // ---------- helpers ----------
  const toCamel = (s) => {
    if (!s) return s;
    // handle snake / kebab quickly
    let out = s.replace(/[_-]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
    // lower-case first char (IdLokasi -> idLokasi)
    out = out.charAt(0).toLowerCase() + out.slice(1);
    return out;
  };

  const camelize = (val) => {
    if (Array.isArray(val)) return val.map(camelize);
    if (val && typeof val === "object") {
      const o = {};
      for (const [k, v] of Object.entries(val)) {
        o[toCamel(k)] = camelize(v);
      }
      return o;
    }
    return val;
  };

  // ---------- normalize label ----------
  const raw = String(labelCode || "").trim();
  if (!raw) throw new Error("Label code is required");

  const prefix =
    raw.substring(0, 3).toUpperCase() === "BF."
      ? "BF."
      : raw.substring(0, 2).toUpperCase();

  let query = "";
  let tableName = "";

  // Helper eksekusi single-query
  async function run(label) {
    const req = pool.request();
    req.input("labelCode", sql.VarChar(50), label);
    const rs = await req.query(query);
    const rows = rs.recordset || [];
    return camelize({
      found: rows.length > 0,
      count: rows.length,
      prefix,
      tableName,
      data: rows,
    });
  }

  switch (prefix) {
    // =========================
    // A. BahanBaku_d (A.xxxxx-<pallet>)
    // =========================
    case "A.": {
      tableName = "BahanBaku_d";
      // Format: A.0000000001-1
      const parts = raw.split("-");
      if (parts.length !== 2) {
        throw new Error(
          "Invalid format for A. prefix. Expected: A.0000000001-1",
        );
      }
      const noBahanBaku = parts[0].trim();
      const noPallet = parseInt(parts[1], 10);

      query = `
        ;WITH PartialAgg AS (
          SELECT
            p.NoBahanBaku,
            p.NoPallet,
            p.NoSak,
            SUM(ISNULL(p.Berat, 0)) AS PartialBerat
          FROM dbo.BahanBakuPartial AS p WITH (NOLOCK)
          GROUP BY p.NoBahanBaku, p.NoPallet, p.NoSak
        )
        SELECT
          d.NoBahanBaku,
          d.NoPallet,
          d.NoSak,
          Berat = CASE
                    WHEN ISNULL(NULLIF(d.BeratAct, 0), d.Berat) - ISNULL(pa.PartialBerat, 0) < 0
                      THEN 0
                    ELSE ISNULL(NULLIF(d.BeratAct, 0), d.Berat) - ISNULL(pa.PartialBerat, 0)
                  END,
          d.DateUsage,
          d.IsPartial,
          ph.IdJenisPlastik      AS idJenis,
          jp.Nama               AS namaJenis

        FROM dbo.BahanBaku_d AS d WITH (NOLOCK)
        LEFT JOIN PartialAgg AS pa
          ON pa.NoBahanBaku = d.NoBahanBaku
         AND pa.NoPallet    = d.NoPallet
         AND pa.NoSak       = d.NoSak
        LEFT JOIN dbo.BahanBakuPallet_h AS ph WITH (NOLOCK)
          ON ph.NoBahanBaku = d.NoBahanBaku
         AND ph.NoPallet    = d.NoPallet
        LEFT JOIN dbo.MstBahanBaku AS jp WITH (NOLOCK)
          ON jp.IdBB = ph.IdJenisPlastik
        WHERE d.NoBahanBaku = @noBahanBaku
          AND d.NoPallet    = @noPallet
          AND d.DateUsage IS NULL
        ORDER BY d.NoBahanBaku, d.NoPallet, d.NoSak;
      `;

      const reqA = pool.request();
      reqA.input("noBahanBaku", sql.VarChar(50), noBahanBaku);
      reqA.input("noPallet", sql.Int, noPallet);
      const rsA = await reqA.query(query);
      const rows = rsA.recordset || [];

      return camelize({
        found: rows.length > 0,
        count: rows.length,
        prefix,
        tableName,
        data: rows,
      });
    }

    // =========================
    // M. Bonggolan
    // =========================
    case "M.":
      tableName = "Bonggolan";
      query = `
        SELECT
          b.NoBonggolan,
          b.DateCreate,
          b.IdBonggolan      AS idJenis,
          mb.NamaBonggolan   AS namaJenis,
          b.IdWarehouse,
          b.DateUsage,
          b.Berat,
          b.IdStatus,
          b.Blok,
          b.IdLokasi,
          b.CreateBy,
          b.DateTimeCreate
        FROM dbo.Bonggolan AS b WITH (NOLOCK)
        LEFT JOIN dbo.MstBonggolan AS mb WITH (NOLOCK)
          ON mb.IdBonggolan = b.IdBonggolan
        WHERE b.NoBonggolan = @labelCode
          AND b.DateUsage IS NULL
        ORDER BY b.NoBonggolan;
      `;
      return await run(raw);

    // =========================
    // BF. RejectV2 (berat = sisa setelah partial)
    // =========================
    case "BF.":
      tableName = "RejectV2";
      query = `
        ;WITH PartialSum AS (
          SELECT rp.NoReject, SUM(ISNULL(rp.Berat, 0)) AS BeratPartial
          FROM dbo.RejectV2Partial AS rp WITH (NOLOCK)
          WHERE rp.NoReject = @labelCode
          GROUP BY rp.NoReject
        )
        SELECT
          r.NoReject,
          r.IdReject       AS idJenis,
          mr.NamaReject    AS namaJenis,
          r.DateCreate,
          r.DateUsage,
          r.IdWarehouse,
          CAST(r.Berat - ISNULL(ps.BeratPartial, 0) AS DECIMAL(18,2)) AS berat,
          r.Jam,
          r.CreateBy,
          r.DateTimeCreate,
          r.Blok,
          r.IdLokasi,
          CASE WHEN ISNULL(ps.BeratPartial, 0) > 0
            THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS isPartial
        FROM dbo.RejectV2 AS r WITH (NOLOCK)
        LEFT JOIN PartialSum AS ps ON ps.NoReject = r.NoReject
        LEFT JOIN dbo.MstReject AS mr WITH (NOLOCK) ON mr.IdReject = r.IdReject
        WHERE r.NoReject = @labelCode
          AND r.DateUsage IS NULL
          AND (r.Berat - ISNULL(ps.BeratPartial, 0)) > 0
        ORDER BY r.NoReject;
      `;
      return await run(raw);

    // =========================
    // H. Mixer_d
    // =========================
    case "H.": {
      tableName = "Mixer_d";
      query = `
      ;WITH PartialSum AS (
        SELECT
            mp.NoMixer,
            mp.NoSak,
            SUM(ISNULL(mp.Berat, 0)) AS BeratPartial
        FROM dbo.MixerPartial AS mp WITH (NOLOCK)
        GROUP BY mp.NoMixer, mp.NoSak
      )
      SELECT
          d.NoMixer                       AS noMixer,
          d.NoSak                         AS noSak,
          CAST(d.Berat - ISNULL(ps.BeratPartial, 0) AS DECIMAL(18,2)) AS berat,
          d.DateUsage                     AS dateUsage,
          CASE WHEN ISNULL(ps.BeratPartial, 0) > 0 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS isPartial,
          d.IdLokasi                      AS idLokasi,
          h.IdMixer                       AS idJenis,
          mm.Jenis                        AS namaJenis
      FROM dbo.Mixer_d AS d WITH (NOLOCK)
      LEFT JOIN PartialSum AS ps
        ON ps.NoMixer = d.NoMixer
      AND ps.NoSak   = d.NoSak
      LEFT JOIN dbo.Mixer_h AS h WITH (NOLOCK)
        ON h.NoMixer = d.NoMixer
      LEFT JOIN dbo.MstMixer AS mm WITH (NOLOCK)
        ON mm.IdMixer = h.IdMixer
      WHERE d.NoMixer = @labelCode
        AND d.DateUsage IS NULL
        AND (d.Berat - ISNULL(ps.BeratPartial, 0)) > 0
      ORDER BY d.NoMixer, d.NoSak;
      `;
      return await run(raw);
    }

    default:
      throw new Error(
        `Invalid prefix: ${prefix}. Crusher production only supports A. (Bahan Baku), M. (Bonggolan), H. (Mixer) and BF. (Reject)`,
      );
  }
}

/**
 * UPSERT INPUTS & PARTIALS for Crusher Production
 * Payload shape:
 * {
 *   bb: [{ noBahanBaku, noPallet, noSak }],
 *   bonggolan: [{ noBonggolan }],
 *   bbPartialNew: [{ noBahanBaku, noPallet, noSak, berat }]
 * }
 */

async function upsertInputsAndPartials(noProduksi, payload, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib diisi");

  const body = payload && typeof payload === "object" ? payload : {};

  // ✅ ctx wajib (audit)
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";

  // requestId wajib string (kalau kosong, nanti di applyAuditContext dibuat fallback juga)
  const requestId = String(ctx?.requestId || "").trim();

  // ✅ forward ctx yang sudah dinormalisasi
  return sharedInputService.upsertInputsAndPartials(
    "crusherProduksi",
    no,
    body,
    {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    },
  );
}

/**
 * ✅ Delete inputs & partials dengan audit context
 */
async function deleteInputsAndPartials(noProduksi, payload, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib diisi");

  const body = payload && typeof payload === "object" ? payload : {};

  // ✅ Validate audit context
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  // ✅ Forward to shared service
  return sharedInputService.deleteInputsAndPartials(
    "crusherProduksi",
    no,
    body,
    {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    },
  );
}

async function splitProduksiTime(selector, payload, ctx) {
  const idMesin = Number(selector?.idMesin);
  const tanggal = String(selector?.tanggal || "").trim();
  if (!Number.isInteger(idMesin) || idMesin <= 0) {
    throw badReq("idMesin harus integer positif");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
    throw badReq("tanggal harus format YYYY-MM-DD");
  }

  const hourStart = String(payload?.hourStart || "").trim();
  const outputJenisId = Number(payload?.outputJenisId);
  if (!hourStart) throw badReq("hourStart wajib diisi");
  if (!Number.isInteger(outputJenisId) || outputJenisId <= 0) {
    throw badReq("outputJenisId wajib integer positif");
  }

  const toSeconds = (hhmmss) => {
    const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
      String(hhmmss || "").trim(),
    );
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = Number(m[3] || "0");
    if (hh > 23 || mm > 59 || ss > 59) return null;
    return hh * 3600 + mm * 60 + ss;
  };
  const normalizeTimeValue = (v) => {
    if (v == null) return null;
    if (v instanceof Date) {
      const hh = String(v.getUTCHours()).padStart(2, "0");
      const mm = String(v.getUTCMinutes()).padStart(2, "0");
      const ss = String(v.getUTCSeconds()).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    }
    const s = String(v).trim();
    const m = /(\d{2}):(\d{2}):(\d{2})/.exec(s);
    return m ? `${m[1]}:${m[2]}:${m[3]}` : null;
  };
  const reqStartSec = toSeconds(hourStart);
  if (reqStartSec == null) {
    throw badReq("Format hourStart harus HH:mm atau HH:mm:ss");
  }
  const normalizeIntoShiftWindow = (sec, shiftStartSec, shiftEndSec) => {
    const isOvernight = shiftStartSec > shiftEndSec;
    if (!isOvernight) return sec;
    return sec < shiftStartSec ? sec + 86400 : sec;
  };

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // Barang discontinue tidak boleh dipakai sebagai jenis output baru
    await assertNotDiscontinued(tx, "crusher", outputJenisId);

    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const srcRes = await new sql.Request(tx)
      .input("IdMesin", sql.Int, idMesin)
      .input("Tanggal", sql.Date, tanggal).query(`
        SELECT TOP 1 *
        FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, Tanggal) = @Tanggal
        ORDER BY HourStart DESC, NoCrusherProduksi DESC
      `);

    const src = srcRes.recordset?.[0];
    if (!src) {
      throw notFound(
        `Produksi crusher tidak ditemukan untuk idMesin ${idMesin} dan tanggal ${tanggal}`,
      );
    }
    const sourceNo = String(src.NoCrusherProduksi || "").trim();
    if (!sourceNo) throw conflict("Data produksi terakhir tidak valid");
    const srcShift = Number(src.Shift);
    if (!Number.isInteger(srcShift) || srcShift <= 0) {
      throw conflict(
        `Data shift produksi sumber tidak valid pada ${sourceNo}.`,
      );
    }

    const shiftRefRes = await new sql.Request(tx)
      .input("Tanggal", sql.Date, tanggal)
      .input("NoShift", sql.Int, srcShift).query(`
        ;WITH LatestShiftSet AS (
          SELECT TOP 1
            h.IdShiftHourSet,
            h.ValidFrmDate
          FROM dbo.MstShiftHourSet h WITH (NOLOCK)
          WHERE CONVERT(date, h.ValidFrmDate) <= @Tanggal
          ORDER BY CONVERT(date, h.ValidFrmDate) DESC, h.IdShiftHourSet DESC
        )
        SELECT TOP 1
          ls.IdShiftHourSet,
          ls.ValidFrmDate,
          d.NoShift,
          CONVERT(varchar(8), d.HourStart, 108) AS HourStart,
          CONVERT(varchar(8), d.HourEnd, 108) AS HourEnd
        FROM LatestShiftSet ls
        INNER JOIN dbo.MstShiftHourSet_d d WITH (NOLOCK)
          ON d.IdShiftHourSet = ls.IdShiftHourSet
        WHERE d.NoShift = @NoShift;
      `);

    const shiftRef = shiftRefRes.recordset?.[0];
    if (!shiftRef) {
      throw notFound(
        `Master shift tidak ditemukan untuk tanggal ${tanggal} dan shift ${srcShift}.`,
      );
    }

    const shiftStartSec = toSeconds(shiftRef.HourStart);
    const hourEnd = String(shiftRef.HourEnd || "").trim();
    const shiftEndSec = toSeconds(hourEnd);
    if (shiftStartSec == null || shiftEndSec == null) {
      throw conflict("Master shift memiliki HourStart/HourEnd tidak valid.");
    }

    const reqStartInWindow = normalizeIntoShiftWindow(
      reqStartSec,
      shiftStartSec,
      shiftEndSec,
    );
    const reqEndInWindow = normalizeIntoShiftWindow(
      shiftEndSec,
      shiftStartSec,
      shiftEndSec,
    );
    const shiftEndBound =
      shiftStartSec > shiftEndSec ? shiftEndSec + 86400 : shiftEndSec;

    if (
      reqStartInWindow < shiftStartSec ||
      reqStartInWindow > shiftEndBound ||
      reqEndInWindow < shiftStartSec ||
      reqEndInWindow > shiftEndBound
    ) {
      throw badReq(
        `Range jam harus berada dalam batas shift ${srcShift} (${shiftRef.HourStart}-${shiftRef.HourEnd}) untuk tanggal ${tanggal}.`,
      );
    }
    if (reqEndInWindow <= reqStartInWindow) {
      throw badReq(
        "hourEnd harus lebih besar dari hourStart dalam rentang shift yang sama",
      );
    }

    const srcHourStartStr = normalizeTimeValue(src.HourStart);
    const srcStartSec = toSeconds(srcHourStartStr);
    const srcHourEndStr = normalizeTimeValue(src.HourEnd);
    const srcEndSec = toSeconds(srcHourEndStr);
    if (srcStartSec == null || srcEndSec == null) {
      throw conflict(
        `Data jam produksi sumber tidak valid pada ${sourceNo} (HourStart/HourEnd).`,
      );
    }
    const reqStartInSource = normalizeIntoShiftWindow(
      reqStartSec,
      srcStartSec,
      srcEndSec,
    );
    if (reqStartInSource <= srcStartSec) {
      throw badReq(`Jam Mulai harus lebih besar dari ${srcHourStartStr}.`);
    }

    const duplicateRes = await new sql.Request(tx)
      .input("IdMesin", sql.Int, idMesin)
      .input("Tanggal", sql.Date, tanggal)
      .input("HourStart", sql.VarChar(20), hourStart)
      .input("HourEnd", sql.VarChar(20), hourEnd).query(`
        SELECT TOP 1 NoCrusherProduksi
        FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, Tanggal) = @Tanggal
          AND HourStart = CAST(@HourStart AS time(7))
          AND HourEnd = CAST(@HourEnd AS time(7))
        ORDER BY NoCrusherProduksi DESC
      `);
    if (duplicateRes.recordset?.length) {
      const existingNo = duplicateRes.recordset[0].NoCrusherProduksi;
      throw conflict(
        `Rentang waktu ${hourStart}-${hourEnd} sudah ada pada produksi ${existingNo}.`,
      );
    }

    const docDateOnly = toDateOnly(src.Tanggal);
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: `split time CrusherProduksi ${sourceNo}`,
      useLock: true,
    });

    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.CrusherProduksi_h",
        columnName: "NoCrusherProduksi",
        prefix: "G.",
        width: 10,
      });

    let newNoProduksi = await gen();
    const exists = await new sql.Request(tx).input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT 1 FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoCrusherProduksi = @NoCrusherProduksi
      `);
    if (exists.recordset.length > 0) {
      const retry = await gen();
      const exists2 = await new sql.Request(tx).input(
        "NoCrusherProduksi",
        sql.VarChar(50),
        retry,
      ).query(`
          SELECT 1 FROM dbo.CrusherProduksi_h WITH (UPDLOCK, HOLDLOCK)
          WHERE NoCrusherProduksi = @NoCrusherProduksi
        `);
      if (exists2.recordset.length > 0) {
        throw conflict("Gagal generate NoCrusherProduksi unik, coba lagi.");
      }
      newNoProduksi = retry;
    }

    const insReq = new sql.Request(tx);
    insReq
      .input("NewNoCrusherProduksi", sql.VarChar(50), newNoProduksi)
      .input("SourceNoCrusherProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart)
      .input("NewHourEnd", sql.VarChar(20), hourEnd)
      .input("OutputJenisId", sql.Int, outputJenisId);

    const insertRes = await insReq.query(`
      DECLARE @out TABLE (
        NoCrusherProduksi varchar(50),
        Tanggal date,
        IdMesin int,
        IdOperator int,
        OutputJenisId int,
        Jam int,
        Shift int,
        CreateBy varchar(100),
        CheckBy1 varchar(100),
        CheckBy2 varchar(100),
        ApproveBy varchar(100),
        JmlhAnggota int,
        Hadir int,
        HourMeter decimal(18,2),
        HourStart time(7),
        HourEnd time(7),
        IdRegu int
      );

      INSERT INTO dbo.CrusherProduksi_h (
        NoCrusherProduksi, Tanggal, IdMesin, IdOperator, OutputJenisId, Jam, Shift, CreateBy,
        CheckBy1, CheckBy2, ApproveBy, JmlhAnggota, Hadir, HourMeter, HourStart, HourEnd, IdRegu
      )
      OUTPUT
        INSERTED.NoCrusherProduksi, INSERTED.Tanggal, INSERTED.IdMesin, INSERTED.IdOperator,
        INSERTED.OutputJenisId, INSERTED.Jam, INSERTED.Shift, INSERTED.CreateBy, INSERTED.CheckBy1, INSERTED.CheckBy2,
        INSERTED.ApproveBy, INSERTED.JmlhAnggota, INSERTED.Hadir, INSERTED.HourMeter,
        INSERTED.HourStart, INSERTED.HourEnd, INSERTED.IdRegu
      INTO @out
      SELECT
        @NewNoCrusherProduksi,
        h.Tanggal,
        h.IdMesin,
        h.IdOperator,
        @OutputJenisId,
        h.Jam,
        h.Shift,
        h.CreateBy,
        h.CheckBy1,
        h.CheckBy2,
        h.ApproveBy,
        h.JmlhAnggota,
        h.Hadir,
        h.HourMeter,
        CAST(@NewHourStart AS time(7)),
        CAST(@NewHourEnd AS time(7)),
        h.IdRegu
      FROM dbo.CrusherProduksi_h h WITH (UPDLOCK, HOLDLOCK)
      WHERE h.NoCrusherProduksi = @SourceNoCrusherProduksi;

      SELECT
        o.*,
        mc.NamaCrusher AS OutputJenisNama
      FROM @out o
      LEFT JOIN dbo.MstCrusher mc WITH (NOLOCK)
        ON mc.IdCrusher = o.OutputJenisId;
    `);

    await new sql.Request(tx)
      .input("SourceNoCrusherProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart).query(`
        UPDATE dbo.CrusherProduksi_h
        SET HourEnd = CAST(@NewHourStart AS time(7))
        WHERE NoCrusherProduksi = @SourceNoCrusherProduksi
      `);

    await new sql.Request(tx)
      .input("SourceNoCrusherProduksi", sql.VarChar(50), sourceNo)
      .input("NewNoCrusherProduksi", sql.VarChar(50), newNoProduksi).query(`
        INSERT INTO dbo.CrusherProduksiOperator_d (NoCrusherProduksi, IdOperator)
        SELECT @NewNoCrusherProduksi, od.IdOperator
        FROM dbo.CrusherProduksiOperator_d od
        WHERE od.NoCrusherProduksi = @SourceNoCrusherProduksi;
      `);

    const opRes = await new sql.Request(tx).input(
      "NoCrusherProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT IdOperator
        FROM dbo.CrusherProduksiOperator_d
        WHERE NoCrusherProduksi = @NoCrusherProduksi
        ORDER BY IdOperator;
      `);
    const idOperators = (opRes.recordset || [])
      .map((r) => Number(r.IdOperator))
      .filter((n) => Number.isFinite(n))
      .map((n) => Math.trunc(n));

    await tx.commit();
    return {
      idMesin,
      tanggal,
      sourceNoProduksi: sourceNo,
      newNoProduksi,
      sourceHourEndUpdatedTo: hourStart,
      newHourStart: hourStart,
      newHourEnd: hourEnd,
      header: {
        ...(insertRes.recordset?.[0] || {}),
        IdOperators: [...new Set(idOperators)],
      },
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

async function runLaporanHasilProduksiHarianCrusher(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .execute("SP_LapHasilProduksiHarianCrusher");
  return res.recordset || [];
}

async function fetchCrusherDowntimeRows(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .query(
      `SELECT NoProduksi = NoCrusherProduksi, NoUrut, TimeStart, TimeEnd, Remarks
       FROM dbo.CrusherProduksi_dDownTime
       WHERE NoCrusherProduksi = @NoProduksi
         AND TimeStart IS NOT NULL
         AND TimeEnd IS NOT NULL
       ORDER BY NoUrut`,
    );
  return res.recordset || [];
}

module.exports = {
  getAllProduksi,
  getProduksiByDate,
  getCrusherMasters,
  createCrusherProduksi,
  completeCrusherProduksi,
  uncompleteCrusherProduksi,
  updateCrusherProduksi,
  deleteCrusherProduksi,
  fetchInputs,
  getFormulaInputsByNoCrusherProduksi,
  fetchOutputs,
  validateLabel,
  upsertInputsAndPartials,
  deleteInputsAndPartials,
  splitProduksiTime,
  runLaporanHasilProduksiHarianCrusher,
  fetchCrusherDowntimeRows,
};
