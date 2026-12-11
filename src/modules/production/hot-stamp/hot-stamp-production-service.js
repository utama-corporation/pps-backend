// services/hotstamping-production-service.js
const { sql, poolPromise } = require("../../../core/config/db");
const { attachLokasiToStok } = require("../../../core/shared/stok-lokasi.helper");
const {
  assertOutputJenisChangeAllowed,
} = require("../../../core/utils/output-jenis-guard");
const {
  assertNotDiscontinued,
  assertLabelEditAllowed,
} = require("../../../core/utils/discontinue-guard");
const {
  deriveProduksiStatus,
} = require("../../../core/utils/produksi-status");
const {
  resolveEffectiveDateForCreate,
  toDateOnly,
  assertNotLocked,
  formatYMD,
  loadDocDateOnlyFromConfig,
} = require("../../../core/shared/tutup-transaksi-guard");
const sharedInputService = require("../../../core/shared/produksi-input.service");
const { badReq, conflict, notFound } = require("../../../core/utils/http-error");
const { applyAuditContext } = require("../../../core/utils/db-audit-context");
const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");
const {
  parseJamToInt,
  calcJamKerjaFromStartEnd,
} = require("../../../core/utils/jam-kerja-helper");

async function getProduksiByDate(date) {
  const pool = await poolPromise;
  const request = pool.request();

  const query = `
    SELECT 
      h.NoProduksi,
      h.Tanggal,
      h.IdMesin,
      m.NamaMesin,
      h.IdOperator,
      o.NamaOperator,       -- sesuaikan kalau nama kolom beda
      h.Shift,
      h.JamKerja,
      h.CreateBy,
      h.CheckBy1,
      h.CheckBy2,
      h.ApproveBy,
      h.HourMeter,
      ISNULL(h.IsComplete, 0) AS IsComplete
    FROM [dbo].[HotStamping_h] h
    LEFT JOIN [dbo].[MstMesin] m
      ON h.IdMesin = m.IdMesin
    LEFT JOIN [dbo].[MstOperator] o
      ON h.IdOperator = o.IdOperator
    WHERE CONVERT(date, h.Tanggal) = @date
    ORDER BY h.JamKerja ASC;
  `;

  request.input("date", sql.Date, date);
  const result = await request.query(query);
  return (result.recordset || []).map((row) => ({
    ...row,
    status: deriveProduksiStatus(row),
  }));
}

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
    WHERE (@search = '' OR h.NoProduksi LIKE '%' + @search + '%')
      AND (@idMesin IS NULL OR h.IdMesin = @idMesin)
      AND (@tanggal IS NULL OR CONVERT(date, h.Tanggal) = @tanggal)
      AND (@shift IS NULL OR h.Shift = @shift)
  `;

  const countQry = `
    SELECT COUNT(1) AS total
    FROM dbo.HotStamping_h h WITH (NOLOCK)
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
        od.NoProduksi,
        od.IdOperator
      FROM dbo.HotStampingOperator_d od WITH (NOLOCK)
      INNER JOIN dbo.HotStamping_h h WITH (NOLOCK) ON h.NoProduksi = od.NoProduksi
      ${whereClause}
    ),
    OpDistinct AS (
      SELECT DISTINCT NoProduksi, IdOperator
      FROM OpRows
      WHERE IdOperator IS NOT NULL
    )
    SELECT
      h.NoProduksi,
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
            WHERE d.NoProduksi = h.NoProduksi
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
          WHERE d.NoProduksi = h.NoProduksi
        ),
        ''
      ) AS NamaOperators,
      h.OutputJenisId,
      cw.Nama AS OutputJenisNama,
      h.JamKerja,
      h.Shift,
      h.CreateBy,
      h.CheckBy1,
      h.CheckBy2,
      h.ApproveBy,
      h.HourMeter,
      CONVERT(VARCHAR(8), h.HourStart, 108) AS HourStart,
      CONVERT(VARCHAR(8), h.HourEnd,   108) AS HourEnd,

      lc.LastClosedDate AS LastClosedDate,

      CASE
        WHEN lc.LastClosedDate IS NOT NULL
         AND CONVERT(date, h.Tanggal) <= lc.LastClosedDate
        THEN CAST(1 AS bit)
        ELSE CAST(0 AS bit)
      END AS IsLocked,

      ISNULL(h.IsComplete, 0) AS IsComplete

    FROM dbo.HotStamping_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstMesin    ms WITH (NOLOCK) ON ms.IdMesin    = h.IdMesin
    LEFT JOIN dbo.MstRegu     rg WITH (NOLOCK) ON rg.IdRegu     = h.IdRegu
    LEFT JOIN dbo.MstCabinetWIP cw WITH (NOLOCK) ON cw.IdCabinetWIP = h.OutputJenisId

    OUTER APPLY (
      SELECT TOP 1 LastClosedDate
      FROM LastClosed
    ) lc

    ${whereClause}

    ORDER BY h.Tanggal DESC, h.JamKerja ASC, h.NoProduksi DESC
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

  const rows = (dataRes.recordset || []).map((r) => ({
    ...r,
    IdOperators: typeof r.IdOperators === "string"
      ? JSON.parse(r.IdOperators).map((x) => x.value)
      : (r.IdOperators ?? []),
    status: deriveProduksiStatus(r),
  }));

  return { data: rows, total };
}

/**
 * CREATE header HotStamping_h
 * payload:
 *  tglProduksi, idMesin, idOperator, shift,
 *  jamKerja?, hourStart, hourEnd, hourMeter, createBy, checkBy*, approveBy*
 */
async function createHotStampingProduksi(payload, ctx) {
  const body = payload && typeof payload === "object" ? payload : {};

  // ===============================
  // Validasi wajib
  // ===============================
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
  if (!body?.tglProduksi) must.push("tglProduksi");
  if (body?.idMesin == null) must.push("idMesin");
  if (primaryOperatorId == null) must.push("idOperators");
  if (body?.outputJenisId == null) must.push("outputJenisId");
  if (body?.idRegu == null) must.push("idRegu");
  if (body?.shift == null) must.push("shift");
  if (!body?.hourStart) must.push("hourStart");
  if (!body?.hourEnd) must.push("hourEnd");
  if (must.length) throw badReq(`Field wajib: ${must.join(", ")}`);

  // ===============================
  // Validasi ctx / audit
  // ===============================
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();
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
    await assertNotDiscontinued(tx, "cabinet-wip", body.outputJenisId);

    // ===============================
    // Set audit context
    // ===============================
    const auditReq = new sql.Request(tx);
    const audit = await applyAuditContext(auditReq, auditCtx);

    // ===============================
    // Lock tanggal produksi
    // ===============================
    const effectiveDate = resolveEffectiveDateForCreate(body.tglProduksi);
    await assertNotLocked({
      date: effectiveDate,
      runner: tx,
      action: "create HotStamping",
      useLock: true,
    });

    // ===============================
    // Generate NoProduksi unik
    // ===============================
    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.HotStamping_h",
        columnName: "NoProduksi",
        prefix: "BH.",
        width: 10,
      });
    let noProduksi = await gen();

    // double check anti-race
    const exist = await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), noProduksi)
      .query(
        `SELECT 1 FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK) WHERE NoProduksi=@NoProduksi`,
      );
    if (exist.recordset.length > 0) {
      noProduksi = await gen();
    }

    // ===============================
    // JamKerja
    // ===============================
    let jamKerjaInt = null;
    if (
      body.jamKerja !== null &&
      body.jamKerja !== undefined &&
      body.jamKerja !== ""
    ) {
      jamKerjaInt = parseJamToInt(body.jamKerja);
    } else {
      jamKerjaInt = calcJamKerjaFromStartEnd(body.hourStart, body.hourEnd);
    }

    // ===============================
    // Insert header dengan OUTPUT
    // ===============================
    const rqIns = new sql.Request(tx);
    rqIns
      .input("NoProduksi", sql.VarChar(50), noProduksi)
      .input("Tanggal", sql.Date, effectiveDate)
      .input("IdMesin", sql.Int, body.idMesin)
      .input("IdOperator", sql.Int, primaryOperatorId)
      .input("OutputJenisId", sql.Int, body.outputJenisId ?? null)
      .input("IdRegu", sql.Int, body.idRegu ?? null)
      .input("Shift", sql.Int, body.shift)
      .input("JamKerja", sql.Int, jamKerjaInt)
      .input("CreateBy", sql.VarChar(100), body.createBy)
      .input("CheckBy1", sql.VarChar(100), body.checkBy1 ?? null)
      .input("CheckBy2", sql.VarChar(100), body.checkBy2 ?? null)
      .input("ApproveBy", sql.VarChar(100), body.approveBy ?? null)
      .input("HourMeter", sql.Decimal(18, 2), body.hourMeter ?? null)
      .input("HourStart", sql.VarChar(20), body.hourStart)
      .input("HourEnd", sql.VarChar(20), body.hourEnd);

    const insertSql = `
      DECLARE @tmp TABLE (
        NoProduksi varchar(50), Tanggal date, IdMesin int, IdOperator int,
        OutputJenisId int, IdRegu int,
        Shift int, JamKerja int, CreateBy varchar(100),
        CheckBy1 varchar(100), CheckBy2 varchar(100), ApproveBy varchar(100),
        HourMeter decimal(18,2), HourStart time(7), HourEnd time(7)
      );

      INSERT INTO dbo.HotStamping_h (
        NoProduksi, Tanggal, IdMesin, IdOperator, OutputJenisId, IdRegu,
        Shift, JamKerja, CreateBy, CheckBy1, CheckBy2, ApproveBy,
        HourMeter, HourStart, HourEnd
      )
      OUTPUT
        INSERTED.NoProduksi, INSERTED.Tanggal, INSERTED.IdMesin, INSERTED.IdOperator,
        INSERTED.OutputJenisId, INSERTED.IdRegu,
        INSERTED.Shift, INSERTED.JamKerja, INSERTED.CreateBy,
        INSERTED.CheckBy1, INSERTED.CheckBy2, INSERTED.ApproveBy,
        INSERTED.HourMeter, INSERTED.HourStart, INSERTED.HourEnd
      INTO @tmp
      VALUES (
        @NoProduksi, @Tanggal, @IdMesin, @IdOperator, @OutputJenisId, @IdRegu,
        @Shift, @JamKerja, @CreateBy, @CheckBy1, @CheckBy2, @ApproveBy, @HourMeter,
        CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL ELSE CAST(@HourStart AS time(7)) END,
        CASE WHEN @HourEnd   IS NULL OR LTRIM(RTRIM(@HourEnd))   = '' THEN NULL ELSE CAST(@HourEnd   AS time(7)) END
      );

      SELECT * FROM @tmp;
    `;

    const insRes = await rqIns.query(insertSql);

    if (operatorIds.length > 0) {
      const rqOp = new sql.Request(tx);
      rqOp.input("NoProduksi", sql.VarChar(50), noProduksi);
      const opValues = operatorIds.map((opId, i) => {
        const p = `DetailOp${i}`;
        rqOp.input(p, sql.Int, opId);
        return `(@NoProduksi, @${p})`;
      });
      await rqOp.query(`
        INSERT INTO dbo.HotStampingOperator_d (NoProduksi, IdOperator)
        VALUES ${opValues.join(", ")};
      `);
    }

    await tx.commit();
    return {
      header: {
        ...(insRes.recordset?.[0] || {}),
        IdOperators: operatorIds,
      },
      audit,
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * UPDATE header HotStamping_h
 * - Wajib ada noProduksi
 * - Field update bersifat dinamis (yang dikirim saja)
 * - Jika Tanggal berubah -> sync DateUsage furniture wip input
 */
async function updateHotStampingProduksi(noProduksi, payload, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  // Guard: jenis output header tidak boleh diubah bila produksi sudah
  // memiliki data input atau output.
  await assertOutputJenisChangeAllowed({
    noProduksi: noProduksi,
    newOutputJenisId: payload?.outputJenisId,
    headerTable: "HotStamping_h",
    headerPk: "NoProduksi",
    outputTables: ["HotStampingOutputLabelFWIP"],
    outputPk: "NoProduksi",
    fetchInputs,
  });

  // ===============================
  // Audit context
  // ===============================
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();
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
    await assertLabelEditAllowed(tx, "cabinet-wip", {
      headerTable: "HotStamping_h",
      keyCol: "NoProduksi",
      key: noProduksi,
      itemCol: "OutputJenisId",
      newItemId: payload?.outputJenisId,
    });

    // =====================================================
    // 0) Load old doc date + lock
    // =====================================================
    const { docDateOnly: oldDocDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "hotStamping",
      codeValue: noProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // =====================================================
    // 1) Handle date change
    // =====================================================
    const isChangingDate = payload?.tglProduksi !== undefined;
    let newDocDateOnly = null;
    if (isChangingDate) {
      if (!payload.tglProduksi) throw badReq("tglProduksi tidak boleh kosong");
      newDocDateOnly = resolveEffectiveDateForCreate(payload.tglProduksi);
    }

    // =====================================================
    // 2) Guard tutup transaksi
    // =====================================================
    await assertNotLocked({
      date: oldDocDateOnly,
      runner: tx,
      action: "update HotStamping (current date)",
      useLock: true,
    });
    if (isChangingDate) {
      await assertNotLocked({
        date: newDocDateOnly,
        runner: tx,
        action: "update HotStamping (new date)",
        useLock: true,
      });
    }

    // =====================================================
    // 3) SET fields dynamically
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

    if (payload.jamKerja !== undefined) {
      const jamInt =
        payload.jamKerja === null ? null : parseJamToInt(payload.jamKerja);
      sets.push("JamKerja = @JamKerja");
      rqUpd.input("JamKerja", sql.Int, jamInt);
    }

    if (payload.hourMeter !== undefined) {
      sets.push("HourMeter = @HourMeter");
      rqUpd.input("HourMeter", sql.Decimal(18, 2), payload.hourMeter ?? null);
    }

    if (payload.hourStart !== undefined) {
      sets.push(
        `HourStart = CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL ELSE CAST(@HourStart AS time(7)) END`,
      );
      rqUpd.input("HourStart", sql.VarChar(20), payload.hourStart ?? null);
    }

    if (payload.hourEnd !== undefined) {
      sets.push(
        `HourEnd = CASE WHEN @HourEnd IS NULL OR LTRIM(RTRIM(@HourEnd)) = '' THEN NULL ELSE CAST(@HourEnd AS time(7)) END`,
      );
      rqUpd.input("HourEnd", sql.VarChar(20), payload.hourEnd ?? null);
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

    if (sets.length === 0) throw badReq("No fields to update");

    rqUpd.input("NoProduksi", sql.VarChar(50), noProduksi);

    // =====================================================
    // 4) Apply audit context
    // =====================================================
    await applyAuditContext(rqUpd, auditCtx);

    // =====================================================
    // 5) Execute update
    // =====================================================
    const updateSql = `
      UPDATE dbo.HotStamping_h
      SET ${sets.join(", ")}
      WHERE NoProduksi = @NoProduksi;

      SELECT * FROM dbo.HotStamping_h WHERE NoProduksi = @NoProduksi;
    `;
    const updRes = await rqUpd.query(updateSql);
    const updatedHeader = updRes.recordset?.[0] || null;

    // =====================================================
    // 6) Sync DateUsage jika tanggal berubah
    // =====================================================
    if (isChangingDate && updatedHeader) {
      const usageDate = resolveEffectiveDateForCreate(updatedHeader.Tanggal);
      const rqUsage = new sql.Request(tx);
      rqUsage
        .input("NoProduksi", sql.VarChar(50), noProduksi)
        .input("Tanggal", sql.Date, usageDate);

      const sqlUpdateUsage = `
        UPDATE fw
        SET fw.DateUsage = @Tanggal
        FROM dbo.FurnitureWIP AS fw
        WHERE fw.DateUsage IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM dbo.HotStampingInputLabelFWIP AS map
            WHERE map.NoProduksi = @NoProduksi
              AND map.NoFurnitureWIP = fw.NoFurnitureWIP
          );

        UPDATE fw
        SET fw.DateUsage = @Tanggal
        FROM dbo.FurnitureWIP AS fw
        WHERE fw.DateUsage IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM dbo.HotStampingInputLabelFWIPPartial AS mp
            JOIN dbo.FurnitureWIPPartial AS fwp
              ON fwp.NoFurnitureWIPPartial = mp.NoFurnitureWIPPartial
            WHERE mp.NoProduksi = @NoProduksi
              AND fwp.NoFurnitureWIP = fw.NoFurnitureWIP
          );
      `;
      await rqUsage.query(sqlUpdateUsage);
    }

    await tx.commit();
    return { header: updatedHeader, audit: auditCtx };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    // attach auditCtx agar controller tetap bisa mengirim audit info walau error
    throw Object.assign(e, auditCtx);
  }
}

async function deleteHotStampingProduksi(noProduksi, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  // ===============================
  // Audit context
  // ===============================
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();
  const auditCtx = {
    actorId: Math.trunc(actorIdNum),
    actorUsername,
    requestId,
  };

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // ===============================
    // 0) LOCK HEADER + AMBIL docDateOnly
    // ===============================
    const { docDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "hotStamping",
      codeValue: noProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // ===============================
    // 1) GUARD TUTUP TRANSAKSI
    // ===============================
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "delete HotStamping",
      useLock: true,
    });

    // ===============================
    // 2) CEK OUTPUT FWIP / REJECT
    // ===============================
    const rqOut = new sql.Request(tx);
    const outRes = await rqOut.input("NoProduksi", sql.VarChar(50), noProduksi)
      .query(`
        SELECT
          SUM(CASE WHEN Src = 'FWIP' THEN Cnt ELSE 0 END) AS CntOutputFWIP,
          SUM(CASE WHEN Src = 'REJECT' THEN Cnt ELSE 0 END) AS CntOutputReject
        FROM (
          SELECT 'FWIP' AS Src, COUNT(1) AS Cnt
          FROM dbo.HotStampingOutputLabelFWIP WITH (NOLOCK)
          WHERE NoProduksi = @NoProduksi
          UNION ALL
          SELECT 'REJECT' AS Src, COUNT(1) AS Cnt
          FROM dbo.HotStampingOutputRejectV2 WITH (NOLOCK)
          WHERE NoProduksi = @NoProduksi
        ) X;
      `);

    const row = outRes.recordset?.[0] || {
      CntOutputFWIP: 0,
      CntOutputReject: 0,
    };
    if ((row.CntOutputFWIP || 0) > 0 || (row.CntOutputReject || 0) > 0) {
      throw badReq(
        "Tidak dapat menghapus Nomor Produksi ini karena sudah memiliki data output.",
      );
    }

    // ===============================
    // 3) DELETE INPUT + RESET DATEUSAGE + DELETE HEADER
    // ===============================
    const rqDel = new sql.Request(tx);
    rqDel.input("NoProduksi", sql.VarChar(50), noProduksi);
    rqDel.input("TglProduksi", sql.Date, docDateOnly);

    // apply audit context sebelum eksekusi
    await applyAuditContext(rqDel, auditCtx);

    const sqlDelete = `
      -- SIMPAN KEY FURNITURE WIP
      DECLARE @FWIPKeys TABLE (NoFurnitureWIP varchar(50) PRIMARY KEY);

      -- SIMPAN KEY CABINET MATERIAL (sebelum mapping dihapus)
      DECLARE @MatKeys TABLE (IdCabinetMaterial int PRIMARY KEY);

      INSERT INTO @MatKeys (IdCabinetMaterial)
      SELECT DISTINCT map.IdCabinetMaterial
      FROM dbo.HotStampingInputMaterial AS map
      WHERE map.NoProduksi = @NoProduksi;

      INSERT INTO @FWIPKeys (NoFurnitureWIP)
      SELECT DISTINCT map.NoFurnitureWIP
      FROM dbo.HotStampingInputLabelFWIP AS map
      WHERE map.NoProduksi = @NoProduksi AND map.NoFurnitureWIP IS NOT NULL;

      INSERT INTO @FWIPKeys (NoFurnitureWIP)
      SELECT DISTINCT fwp.NoFurnitureWIP
      FROM dbo.HotStampingInputLabelFWIPPartial AS mp
      JOIN dbo.FurnitureWIPPartial AS fwp
        ON fwp.NoFurnitureWIPPartial = mp.NoFurnitureWIPPartial
      WHERE mp.NoProduksi = @NoProduksi
        AND fwp.NoFurnitureWIP IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM @FWIPKeys k WHERE k.NoFurnitureWIP = fwp.NoFurnitureWIP);

      DELETE FROM dbo.HotStampingInputMaterial WHERE NoProduksi = @NoProduksi;

      DELETE fwp
      FROM dbo.FurnitureWIPPartial AS fwp
      JOIN dbo.HotStampingInputLabelFWIPPartial AS mp
        ON mp.NoFurnitureWIPPartial = fwp.NoFurnitureWIPPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE FROM dbo.HotStampingInputLabelFWIPPartial WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.HotStampingInputLabelFWIP WHERE NoProduksi = @NoProduksi;

      UPDATE fw
      SET fw.DateUsage = NULL,
          fw.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1 FROM dbo.FurnitureWIPPartial p
              WHERE p.NoFurnitureWIP = fw.NoFurnitureWIP
            )
            THEN 1 ELSE 0 END
      FROM dbo.FurnitureWIP AS fw
      JOIN @FWIPKeys AS k
        ON k.NoFurnitureWIP = fw.NoFurnitureWIP;

      -- Release label Bahan Pendukung (BP.) milik material yang dihapus:
      -- kembalikan DateUsage ke NULL supaya label bisa dipanggil lagi.
      UPDATE b
      SET b.DateUsage = NULL
      FROM dbo.BahanPendukung AS b
      JOIN @MatKeys AS k
        ON k.IdCabinetMaterial = b.IdCabinetMaterial
      WHERE b.DateUsage = @TglProduksi;

      DELETE FROM dbo.HotStamping_h WHERE NoProduksi = @NoProduksi;
    `;

    await rqDel.query(sqlDelete);
    await tx.commit();

    return { success: true, audit: auditCtx };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    // attach audit context agar controller bisa tetap mengembalikan meta.audit walau error
    throw Object.assign(e, auditCtx);
  }
}

async function fetchInputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    /* ===================== [1] MAIN INPUTS (UNION) ===================== */
    
-- Full FurnitureWIP
SELECT
  'fwip' AS Src,
  map.NoProduksi,
  map.NoFurnitureWIP        AS Ref1,
  CAST(NULL AS varchar(50)) AS Ref2,

  fw.Berat,
  fw.Pcs,
  fw.IsPartial,
  fw.IDFurnitureWIP         AS IdJenis,

  mw.Nama                   AS NamaJenis,
  uom.NamaUOM               AS NamaUOM,
  CAST(NULL AS nvarchar(max)) AS NoBahanPendukung
FROM dbo.HotStampingInputLabelFWIP map WITH (NOLOCK)
LEFT JOIN dbo.FurnitureWIP fw WITH (NOLOCK)
  ON fw.NoFurnitureWIP = map.NoFurnitureWIP

LEFT JOIN dbo.MstCabinetWIP mw WITH (NOLOCK)
  ON mw.IdCabinetWIP = fw.IDFurnitureWIP

LEFT JOIN dbo.MstUOM uom WITH (NOLOCK)
  ON uom.IdUOM = mw.IdUOM

WHERE map.NoProduksi = @no


    UNION ALL

    -- Material
    SELECT
      'material' AS Src,
      im.NoProduksi,
      CAST(im.IdCabinetMaterial AS varchar(50)) AS Ref1,
      CAST(NULL AS varchar(50)) AS Ref2,
      
      CAST(NULL AS decimal(18,3)) AS Berat,
      CAST(im.Jumlah AS int) AS Pcs,
      CAST(NULL AS bit) AS IsPartial,
      CAST(NULL AS int) AS IdJenis,
      mm.Nama AS NamaJenis,
      uom.NamaUOM,
      im.NoBahanPendukung AS NoBahanPendukung
    FROM dbo.HotStampingInputMaterial im WITH (NOLOCK)
    LEFT JOIN dbo.MstCabinetMaterial mm WITH (NOLOCK)
      ON mm.IdCabinetMaterial = im.IdCabinetMaterial
    LEFT JOIN dbo.MstUOM uom WITH (NOLOCK)
      ON uom.IdUOM = mm.IdUOM
    WHERE im.NoProduksi = @no

    ORDER BY Ref1 DESC, Ref2 ASC;


    /* ===================== [2] PARTIALS ===================== */
    
-- FurnitureWIP Partial
SELECT
  mp.NoFurnitureWIPPartial,
  fwp.NoFurnitureWIP,
  fwp.Pcs                AS PcsPartial,
  fw.Pcs                 AS PcsHeader,
  fw.IDFurnitureWIP AS IdJenis,

  mw.Nama           AS NamaJenis,
  uom.NamaUOM       AS NamaUOM
FROM dbo.HotStampingInputLabelFWIPPartial mp WITH (NOLOCK)
LEFT JOIN dbo.FurnitureWIPPartial fwp WITH (NOLOCK)
  ON fwp.NoFurnitureWIPPartial = mp.NoFurnitureWIPPartial
LEFT JOIN dbo.FurnitureWIP fw WITH (NOLOCK)
  ON fw.NoFurnitureWIP = fwp.NoFurnitureWIP

LEFT JOIN dbo.MstCabinetWIP mw WITH (NOLOCK)
  ON mw.IdCabinetWIP = fw.IDFurnitureWIP

LEFT JOIN dbo.MstUOM uom WITH (NOLOCK)
  ON uom.IdUOM = mw.IdUOM

WHERE mp.NoProduksi = @no
ORDER BY mp.NoFurnitureWIPPartial DESC;
  `;

  const rs = await req.query(q);

  const mainRows = rs.recordsets?.[0] || [];
  const fwipPart = rs.recordsets?.[1] || [];

  const out = {
    furnitureWip: [],
    cabinetMaterial: [],
    summary: {
      furnitureWip: 0,
      cabinetMaterial: 0,
    },
  };

  // ========== MAIN ROWS ==========
  for (const r of mainRows) {
    const base = {
      pcs: r.Pcs ?? null,
      isPartial: r.IsPartial ?? null,
      idJenis: r.IdJenis ?? null,
      namaJenis: r.NamaJenis ?? null,
      namaUom: r.NamaUOM ?? null,
      datetimeInput: null,
    };

    switch (r.Src) {
      case "fwip":
        out.furnitureWip.push({
          noFurnitureWip: r.Ref1,
          ...base,
        });
        break;

      case "material":
        out.cabinetMaterial.push({
          idCabinetMaterial: r.Ref1,
          jumlah: r.Pcs ?? null,
          berat: r.Berat ?? null,
          noBahanPendukung: r.NoBahanPendukung ?? null,
          ...base,
        });
        break;
    }
  }

  // ========== PARTIAL ROWS ==========
  for (const p of fwipPart) {
    out.furnitureWip.push({
      noFurnitureWipPartial: p.NoFurnitureWIPPartial,
      noFurnitureWip: p.NoFurnitureWIP ?? null,
      pcs: p.PcsPartial ?? null,
      pcsHeader: p.PcsHeader ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
      namaUom: p.NamaUOM ?? null,
      isPartial: true,
      isPartialRow: true,
    });
  }

  // ========== SUMMARY ==========
  out.summary.furnitureWip = out.furnitureWip.length;
  out.summary.cabinetMaterial = out.cabinetMaterial.length;

  return out;
}

async function fetchOutputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    SELECT DISTINCT
      o.NoProduksi,
      o.NoFurnitureWIP,
      fw.IDFurnitureWIP AS IdJenis,
      cw.Nama           AS NamaJenis,
      ISNULL(fw.HasBeenPrinted, 0) AS HasBeenPrinted,
      fw.Berat,
      fw.Pcs
    FROM dbo.HotStampingOutputLabelFWIP o WITH (NOLOCK)
    INNER JOIN dbo.FurnitureWIP fw WITH (NOLOCK)
      ON fw.NoFurnitureWIP = o.NoFurnitureWIP
    LEFT JOIN dbo.MstCabinetWIP cw WITH (NOLOCK)
      ON cw.IdCabinetWIP = fw.IDFurnitureWIP
    WHERE o.NoProduksi = @no
    ORDER BY o.NoFurnitureWIP DESC;
  `;

  const rs = await req.query(q);
  const rows = rs.recordset || [];
  return rows.map((r) => ({
    NoProduksi: r.NoProduksi,
    NoFurnitureWIP: r.NoFurnitureWIP,
    IdJenis: r.IdJenis ?? null,
    NamaJenis: r.NamaJenis ?? null,
    HasBeenPrinted: r.HasBeenPrinted ?? 0,
    Berat: r.Berat ?? null,
    Pcs: r.Pcs ?? null,
  }));
}

async function fetchOutputsReject(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    WITH RejectPartialAgg AS (
      SELECT
        NoReject,
        SUM(ISNULL(Berat, 0)) AS TotalPartialBerat
      FROM dbo.RejectV2Partial
      GROUP BY NoReject
    )
    SELECT DISTINCT
      o.NoProduksi,
      o.NoReject,
      rj.IdReject AS IdJenis,
      mr.NamaReject AS NamaJenis,
      ISNULL(CAST(rj.HasBeenPrinted AS int), 0) AS HasBeenPrinted,
      CASE
        WHEN ISNULL(rj.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0) < 0
          THEN 0
        ELSE ISNULL(rj.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0)
      END AS Berat,
      CAST(NULL AS int) AS Pcs
    FROM dbo.HotStampingOutputRejectV2 o WITH (NOLOCK)
    LEFT JOIN dbo.RejectV2 rj WITH (NOLOCK)
      ON rj.NoReject = o.NoReject
    LEFT JOIN dbo.MstReject mr WITH (NOLOCK)
      ON mr.IdReject = rj.IdReject
    LEFT JOIN RejectPartialAgg rp
      ON rp.NoReject = rj.NoReject
    WHERE o.NoProduksi = @no
    ORDER BY o.NoReject DESC;
  `;

  const rs = await req.query(q);
  const rows = rs.recordset || [];
  return rows.map((r) => ({
    NoProduksi: r.NoProduksi,
    NoReject: r.NoReject,
    IdJenis: r.IdJenis ?? null,
    NamaJenis: r.NamaJenis ?? null,
    HasBeenPrinted: r.HasBeenPrinted ?? 0,
    Berat: r.Berat ?? null,
    Pcs: r.Pcs ?? null,
  }));
}

async function validateFwipLabel(labelCode) {
  const pool = await poolPromise;
  const raw = String(labelCode || "").trim();
  if (!raw) throw new Error("Label code is required");

  /* =========================================================
   * 1) FULL : FurnitureWIP.NoFurnitureWIP
   *    - valid jika DateUsage IS NULL
   * ========================================================= */
  {
    const req = pool.request();
    req.input("code", sql.VarChar(50), raw);

    const q = `
       ;WITH PartialSum AS (
        SELECT
          fwp.NoFurnitureWIP,
          SUM(ISNULL(fwp.Pcs, 0)) AS PcsPartial
        FROM dbo.FurnitureWIPPartial fwp WITH (NOLOCK)
        GROUP BY fwp.NoFurnitureWIP
      )
      SELECT
        fw.NoFurnitureWIP,
        fw.DateCreate,
        fw.Jam,
        CAST(fw.Pcs - ISNULL(ps.PcsPartial, 0) AS int) AS Pcs,  -- ✅ sisa pcs
        fw.IDFurnitureWIP,
        fw.Berat,
        CASE WHEN ISNULL(ps.PcsPartial, 0) > 0 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS IsPartial,
        fw.DateUsage,
        fw.IdWarehouse,
        fw.IdWarna,
        fw.CreateBy,
        fw.DateTimeCreate,
        fw.Blok,
        fw.IdLokasi,
        ISNULL(ps.PcsPartial, 0) AS PcsPartial  -- opsional debug
      FROM dbo.FurnitureWIP fw WITH (NOLOCK)
      LEFT JOIN PartialSum ps
        ON ps.NoFurnitureWIP = fw.NoFurnitureWIP
      WHERE fw.NoFurnitureWIP = @code
        AND fw.DateUsage IS NULL
        AND (fw.Pcs - ISNULL(ps.PcsPartial, 0)) > 0;
    `;

    const rs = await req.query(q);
    const rows = rs.recordset || [];

    if (rows.length > 0) {
      return {
        found: true,
        count: rows.length,
        tableName: "FurnitureWIP",
        data: rows,
      };
    }
  }

  return {
    found: false,
    count: 0,
    tableName: "",
    data: [],
  };
}

/**
 * Single entry: create NEW partials + link them, and attach EXISTING inputs.
 * All in one transaction.
 *
 * Payload shape (arrays optional):
 * {
 *   // existing inputs to attach
 *   furnitureWip:           [{ noFurnitureWip }],
 *   cabinetMaterial:        [{ idCabinetMaterial, jumlah }],
 *
 *   // NEW partials to create + map
 *   furnitureWipPartialNew: [{ noFurnitureWip, pcs }]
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

  // ✅ forward ctx yang sudah dinormalisasi ke shared service
  return sharedInputService.upsertInputsAndPartials("hotStamping", no, body, {
    actorId: Math.trunc(actorIdNum),
    actorUsername,
    requestId,
  });
}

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
  return sharedInputService.deleteInputsAndPartials("hotStamping", no, body, {
    actorId: Math.trunc(actorIdNum),
    actorUsername,
    requestId,
  });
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
    await assertNotDiscontinued(tx, "cabinet-wip", outputJenisId);

    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const srcRes = await new sql.Request(tx)
      .input("IdMesin", sql.Int, idMesin)
      .input("Tanggal", sql.Date, tanggal).query(`
        SELECT TOP 1 *
        FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, Tanggal) = @Tanggal
        ORDER BY HourStart DESC, NoProduksi DESC
      `);

    const src = srcRes.recordset?.[0];
    if (!src) {
      throw notFound(
        `Produksi hot stamp tidak ditemukan untuk idMesin ${idMesin} dan tanggal ${tanggal}`,
      );
    }
    const sourceNo = String(src.NoProduksi || "").trim();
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
        SELECT TOP 1 NoProduksi
        FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, Tanggal) = @Tanggal
          AND HourStart = CAST(@HourStart AS time(7))
          AND HourEnd = CAST(@HourEnd AS time(7))
        ORDER BY NoProduksi DESC
      `);
    if (duplicateRes.recordset?.length) {
      const existingNo = duplicateRes.recordset[0].NoProduksi;
      throw conflict(
        `Rentang waktu ${hourStart}-${hourEnd} sudah ada pada produksi ${existingNo}.`,
      );
    }

    const docDateOnly = toDateOnly(src.Tanggal);
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: `split time HotStamping ${sourceNo}`,
      useLock: true,
    });

    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.HotStamping_h",
        columnName: "NoProduksi",
        prefix: "BH.",
        width: 10,
      });

    let newNoProduksi = await gen();
    const exists = await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), newNoProduksi)
      .query(`
        SELECT 1 FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi
      `);
    if (exists.recordset.length > 0) {
      const retry = await gen();
      const exists2 = await new sql.Request(tx)
        .input("NoProduksi", sql.VarChar(50), retry)
        .query(`
          SELECT 1 FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
          WHERE NoProduksi = @NoProduksi
        `);
      if (exists2.recordset.length > 0) {
        throw conflict("Gagal generate NoProduksi unik, coba lagi.");
      }
      newNoProduksi = retry;
    }

    const insReq = new sql.Request(tx);
    insReq
      .input("NewNoProduksi", sql.VarChar(50), newNoProduksi)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart)
      .input("NewHourEnd", sql.VarChar(20), hourEnd)
      .input("OutputJenisId", sql.Int, outputJenisId);

    const insertRes = await insReq.query(`
      DECLARE @out TABLE (
        NoProduksi varchar(50),
        Tanggal date,
        IdMesin int,
        IdOperator int,
        OutputJenisId int,
        IdRegu int,
        Shift int,
        JamKerja int,
        CreateBy varchar(100),
        CheckBy1 varchar(100),
        CheckBy2 varchar(100),
        ApproveBy varchar(100),
        HourMeter decimal(18,2),
        HourStart time(7),
        HourEnd time(7)
      );

      INSERT INTO dbo.HotStamping_h (
        NoProduksi, Tanggal, IdMesin, IdOperator, OutputJenisId, IdRegu,
        Shift, JamKerja, CreateBy, CheckBy1, CheckBy2, ApproveBy,
        HourMeter, HourStart, HourEnd
      )
      OUTPUT
        INSERTED.NoProduksi, INSERTED.Tanggal, INSERTED.IdMesin, INSERTED.IdOperator,
        INSERTED.OutputJenisId, INSERTED.IdRegu, INSERTED.Shift, INSERTED.JamKerja,
        INSERTED.CreateBy, INSERTED.CheckBy1, INSERTED.CheckBy2, INSERTED.ApproveBy,
        INSERTED.HourMeter, INSERTED.HourStart, INSERTED.HourEnd
      INTO @out
      SELECT
        @NewNoProduksi,
        h.Tanggal,
        h.IdMesin,
        h.IdOperator,
        @OutputJenisId,
        h.IdRegu,
        h.Shift,
        h.JamKerja,
        h.CreateBy,
        h.CheckBy1,
        h.CheckBy2,
        h.ApproveBy,
        h.HourMeter,
        CAST(@NewHourStart AS time(7)),
        CAST(@NewHourEnd AS time(7))
      FROM dbo.HotStamping_h h WITH (UPDLOCK, HOLDLOCK)
      WHERE h.NoProduksi = @SourceNoProduksi;

      SELECT
        o.*,
        cw.Nama AS OutputJenisNama
      FROM @out o
      LEFT JOIN dbo.MstCabinetWIP cw WITH (NOLOCK)
        ON cw.IdCabinetWIP = o.OutputJenisId;
    `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart)
      .query(`
        UPDATE dbo.HotStamping_h
        SET HourEnd = CAST(@NewHourStart AS time(7))
        WHERE NoProduksi = @SourceNoProduksi
      `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewNoProduksi", sql.VarChar(50), newNoProduksi)
      .query(`
        INSERT INTO dbo.HotStampingOperator_d (NoProduksi, IdOperator)
        SELECT @NewNoProduksi, od.IdOperator
        FROM dbo.HotStampingOperator_d od
        WHERE od.NoProduksi = @SourceNoProduksi;
      `);

    const opRes = await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), newNoProduksi)
      .query(`
        SELECT IdOperator
        FROM dbo.HotStampingOperator_d
        WHERE NoProduksi = @NoProduksi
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

/**
 * Buka kunci produksi: IsComplete 1 -> 0. Kebalikan dari completeHotStampingProduksi.
 */
async function uncompleteHotStampingProduksi(noProduksi, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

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
      .input("NoProduksi", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoProduksi, IsComplete
        FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }
    if (!checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} belum complete.`);
    }

    await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .query(`
        UPDATE dbo.HotStamping_h
        SET IsComplete = 0
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();
    return { noProduksi: no, isComplete: false, status: "incomplete" };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

async function completeHotStampingProduksi(noProduksi, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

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
      .input("NoProduksi", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoProduksi, IsComplete
        FROM dbo.HotStamping_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }
    if (checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} sudah complete.`);
    }

    await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .query(`
        UPDATE dbo.HotStamping_h
        SET IsComplete = 1
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();
    return { noProduksi: no, isComplete: true, status: "complete" };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

async function getStok() {
  const pool = await poolPromise;

  const result = await pool.request().query(`
    WITH PartialSum AS (
      SELECT NoFurnitureWIP, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
      FROM dbo.FurnitureWIPPartial
      GROUP BY NoFurnitureWIP
    ),
    EffectiveDetail AS (
      SELECT
        f.NoFurnitureWIP,
        f.IdFurnitureWIP,
        f.DateCreate,
        f.Blok,
        f.IdLokasi,
        CASE
          WHEN f.IsPartial = 1 THEN
            CASE
              WHEN ISNULL(f.Pcs, 0) - ISNULL(ps.TotalPartialPcs, 0) < 0 THEN 0
              ELSE ISNULL(f.Pcs, 0) - ISNULL(ps.TotalPartialPcs, 0)
            END
          ELSE ISNULL(f.Pcs, 0)
        END AS PcsEfektif,
        ISNULL(f.Berat, 0) AS Berat
      FROM dbo.FurnitureWIP f
      INNER JOIN HotStampingOutputLabelFWIP ip
        ON f.NoFurnitureWIP = ip.NoFurnitureWIP
      LEFT JOIN PartialSum ps
        ON ps.NoFurnitureWIP = f.NoFurnitureWIP
      WHERE f.DateUsage IS NULL
    )
    SELECT
      m.IdCabinetWIP,
      m.Nama,
      ISNULL(agg.LabelSisa, 0) AS LabelSisa,
      ISNULL(agg.PcsSisa, 0)   AS PcsSisa,
      ISNULL(agg.BeratSisa, 0) AS BeratSisa,
      agg.DateCreateTertua
    FROM dbo.MstCabinetWIP m
    LEFT JOIN (
      SELECT
        IdFurnitureWIP,
        SUM(CASE WHEN PcsEfektif > 0 THEN 1 ELSE 0 END) AS LabelSisa,
        SUM(PcsEfektif) AS PcsSisa,
        SUM(Berat) AS BeratSisa,
        MIN(CASE WHEN PcsEfektif > 0 THEN DateCreate END) AS DateCreateTertua
      FROM EffectiveDetail
      GROUP BY IdFurnitureWIP
    ) agg
      ON agg.IdFurnitureWIP = m.IdCabinetWIP
    WHERE ISNULL(m.Enable, 1) = 1
    ORDER BY m.Nama ASC;
  `);

  const items = result.recordset.map((r) => ({
    IdCabinetWIP: r.IdCabinetWIP,
    Nama: r.Nama,
    LabelSisa:
      typeof r.LabelSisa === "number"
        ? r.LabelSisa
        : parseInt(r.LabelSisa, 10) || 0,
    PcsSisa:
      typeof r.PcsSisa === "number"
        ? r.PcsSisa
        : parseInt(r.PcsSisa, 10) || 0,
    BeratSisa: Number(
      (
        typeof r.BeratSisa === "number"
          ? r.BeratSisa
          : parseFloat(r.BeratSisa) || 0
      ).toFixed(2),
    ),
    DateCreateTertua: r.DateCreateTertua,
  }));

  return attachLokasiToStok(items, {
    sql: `
      SELECT
        f.IdFurnitureWIP AS IdKey,
        f.Blok,
        f.IdLokasi
      FROM dbo.FurnitureWIP f
      INNER JOIN HotStampingOutputLabelFWIP ip
        ON ip.NoFurnitureWIP = f.NoFurnitureWIP
      WHERE f.DateUsage IS NULL
        AND ISNULL(NULLIF(f.Blok, ''), '') <> ''
      GROUP BY f.IdFurnitureWIP, f.Blok, f.IdLokasi;
    `,
    idOf: (r) => r.IdCabinetWIP,
  });
}

async function getLabelByIdFurnitureWIP(idFurnitureWIP) {
  const pool = await poolPromise;

  const result = await pool
    .request()
    .input("IdFurnitureWIP", sql.Int, idFurnitureWIP)
    .query(`
      WITH PartialSum AS (
        SELECT NoFurnitureWIP, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
        FROM dbo.FurnitureWIPPartial
        GROUP BY NoFurnitureWIP
      ),
      EffectiveLabel AS (
        SELECT
          f.NoFurnitureWIP,
          f.DateCreate,
          f.Blok,
          f.IdLokasi,
          (SELECT TOP 1 ml.KodeLokasi FROM dbo.MstLokasi ml
            WHERE ml.Blok = f.Blok AND ml.IdLokasi = f.IdLokasi) AS KodeLokasi,
          CASE
            WHEN f.IsPartial = 1 THEN
              CASE
                WHEN ISNULL(f.Pcs, 0) - ISNULL(ps.TotalPartialPcs, 0) < 0 THEN 0
                ELSE ISNULL(f.Pcs, 0) - ISNULL(ps.TotalPartialPcs, 0)
              END
            ELSE ISNULL(f.Pcs, 0)
          END AS Pcs,
          ISNULL(f.Berat, 0) AS Berat
        FROM dbo.FurnitureWIP f
        INNER JOIN HotStampingOutputLabelFWIP ip
          ON ip.NoFurnitureWIP = f.NoFurnitureWIP
        LEFT JOIN PartialSum ps
          ON ps.NoFurnitureWIP = f.NoFurnitureWIP
        WHERE f.IdFurnitureWIP = @IdFurnitureWIP
          AND f.DateUsage IS NULL
      )
      SELECT
        NoFurnitureWIP,
        NoFurnitureWIP AS Label,
        DateCreate,
        Blok,
        IdLokasi,
        KodeLokasi,
        Pcs,
        Berat
      FROM EffectiveLabel
      WHERE Pcs > 0
      ORDER BY DateCreate ASC, NoFurnitureWIP ASC;
    `);

  return result.recordset.map((r) => ({
    NoFurnitureWIP: r.NoFurnitureWIP,
    Label: r.Label,
    ...(r.DateCreate && { DateCreate: r.DateCreate }),
    ...(r.Blok && r.Blok.trim()
      ? { Lokasi: `${(r.KodeLokasi && String(r.KodeLokasi).trim()) || `${r.Blok}${r.IdLokasi ?? ""}`}` }
      : {}),
    Pcs: typeof r.Pcs === "number" ? r.Pcs : parseInt(r.Pcs, 10) || 0,
    Berat: Number(
      (
        typeof r.Berat === "number"
          ? r.Berat
          : parseFloat(r.Berat) || 0
      ).toFixed(2),
    ),
  }));
}

async function runLaporanHasilProduksiHarianHotStamping(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .execute("SP_LapHasilProduksiHarianHotStamping");
  return res.recordset || [];
}

module.exports = {
  getProduksiByDate,
  getAllProduksi,
  createHotStampingProduksi,
  updateHotStampingProduksi,
  deleteHotStampingProduksi,
  completeHotStampingProduksi,
  uncompleteHotStampingProduksi,
  fetchInputs,
  fetchOutputs,
  fetchOutputsReject,
  validateFwipLabel,
  upsertInputsAndPartials,
  deleteInputsAndPartials,
  splitProduksiTime,
  getStok,
  getLabelByIdFurnitureWIP,
  runLaporanHasilProduksiHarianHotStamping,
};
