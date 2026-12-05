// services/mixer-production-service.js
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
const { applyAuditContext } = require("../../../core/utils/db-audit-context");
const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");

// MstShiftHourSet.IdBagian di-hardcode = 5 (bagian Mixer) — samakan dengan
// master-shift-service.js agar split-time tidak salah ambil set jam shift
// milik bagian lain.
const ID_BAGIAN_MIXER = 5;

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
        NoProduksi,
        TglProduksi,
        Shift
      FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
      WHERE IdMesin = @IdMesin
        AND ISNULL(IsComplete, 0) = 0
      ORDER BY TglProduksi ASC, HourStart ASC, NoProduksi ASC;
    `);

  const activeRow = activeRes.recordset?.[0] || null;
  const activeNoProduksi = String(activeRow?.NoProduksi || "").trim();

  if (activeNoProduksi) {
    const tanggalPanjang =
      formatTanggalPanjangIndonesia(activeRow?.TglProduksi) || "-";
    const shiftText =
      activeRow?.Shift == null || activeRow?.Shift === ""
        ? "-"
        : String(activeRow.Shift).trim();

    throw conflict(
      `Terdapat produksi yang belum di selesaikan pada ${tanggalPanjang}, shift ${shiftText} dengan Nomor Produksi ${activeNoProduksi}. Selesaikan produksi tersebut terlebih dahulu.`,
    );
  }
}

async function getProduksiByDate(date) {
  const pool = await poolPromise;
  const request = pool.request();

  const query = `
    SELECT 
      h.NoProduksi,
      h.TglProduksi,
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
      h.IsComplete
    FROM [dbo].[MixerProduksi_h] h
    LEFT JOIN dbo.MstMesin m ON h.IdMesin = m.IdMesin
    WHERE CONVERT(date, h.TglProduksi) = @date
    ORDER BY h.Jam ASC;
  `;

  request.input("date", sql.Date, date);
  const result = await request.query(query);
  return result.recordset;
}

/**
 * Paginated fetch for dbo.MixerProduksi_h
 * Join MstMesin untuk ambil NamaMesin.
 * (Opsional) Join MstOperator untuk NamaOperator (biar sama kayak Broker).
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
    WHERE (@search = '' OR h.NoProduksi LIKE '%' + @search + '%')
      AND (@idMesin IS NULL OR h.IdMesin = @idMesin)
      AND (@tanggal IS NULL OR CONVERT(date, h.TglProduksi) = @tanggal)
      AND (@shift IS NULL OR h.Shift = @shift)
  `;

  const countQry = `
    SELECT COUNT(1) AS total
    FROM dbo.MixerProduksi_h h WITH (NOLOCK)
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
      FROM dbo.MixerProduksiOperator_d od WITH (NOLOCK)
      INNER JOIN dbo.MixerProduksi_h h WITH (NOLOCK) ON h.NoProduksi = od.NoProduksi
      ${whereClause}
    ),
    OpDistinct AS (
      SELECT DISTINCT NoProduksi, IdOperator
      FROM OpRows
      WHERE IdOperator IS NOT NULL
    )
    SELECT
      h.NoProduksi,
      h.TglProduksi,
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
      mm.Jenis AS OutputJenisNama,
      h.Jam    AS JamKerja,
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
      CONVERT(VARCHAR(8), h.HourEnd,   108) AS HourEnd,

      lc.LastClosedDate AS LastClosedDate,

      CASE
        WHEN lc.LastClosedDate IS NOT NULL
         AND CONVERT(date, h.TglProduksi) <= lc.LastClosedDate
        THEN CAST(1 AS bit)
        ELSE CAST(0 AS bit)
      END AS IsLocked

    FROM dbo.MixerProduksi_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstMesin  ms WITH (NOLOCK) ON ms.IdMesin  = h.IdMesin
    LEFT JOIN dbo.MstRegu   rg WITH (NOLOCK) ON rg.IdRegu   = h.IdRegu
    LEFT JOIN dbo.MstMixer  mm WITH (NOLOCK) ON mm.IdMixer  = h.OutputJenisId

    OUTER APPLY (
      SELECT TOP 1 LastClosedDate
      FROM LastClosed
    ) lc

    ${whereClause}

    ORDER BY h.TglProduksi DESC, h.Jam ASC, h.NoProduksi DESC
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
    IdOperators:
      typeof r.IdOperators === "string"
        ? JSON.parse(r.IdOperators).map((x) => x.value)
        : (r.IdOperators ?? []),
  }));

  return { data: rows, total };
}

// =========================
// create MixerProduksi_h
// =========================
async function createMixerProduksi(payload, ctx) {
  const operatorIdsRaw = Array.isArray(payload?.idOperators)
    ? payload.idOperators
    : payload?.idOperator != null
      ? [payload.idOperator]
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
  if (!payload?.tglProduksi) must.push("tglProduksi");
  if (payload?.idMesin == null) must.push("idMesin");
  if (primaryOperatorId == null) must.push("idOperators");
  if (payload?.outputJenisId == null) must.push("outputJenisId");
  if (payload?.idRegu == null) must.push("idRegu");
  if (payload?.shift == null) must.push("shift");
  if (must.length) throw badReq(`Field wajib: ${must.join(", ")}`);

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
    await assertNotDiscontinued(tx, "mixer", payload.outputJenisId);

    // 1) Set SESSION_CONTEXT jika trigger audit diperlukan
    const auditReq = new sql.Request(tx);
    const audit = await applyAuditContext(auditReq, auditCtx);

    // 2) Guard tutup transaksi
    const effectiveDate = resolveEffectiveDateForCreate(payload.tglProduksi);
    await assertNotLocked({
      date: effectiveDate,
      runner: tx,
      action: "create MixerProduksi",
      useLock: true,
    });

    await assertNoIncompleteProduksiForMesin(tx, payload.idMesin);

    // 3) Generate NoProduksi unik via generic helper
    let noProduksi = await generateNextCode(tx, {
      tableName: "dbo.MixerProduksi_h",
      columnName: "NoProduksi",
      prefix: "I.",
      width: 10,
    });

    // 4) Double-check exist + lock (anti-race)
    const rqCheck = new sql.Request(tx);
    const exist = await rqCheck
      .input("NoProduksi", sql.VarChar(50), noProduksi)
      .query(
        `SELECT 1 FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK) WHERE NoProduksi = @NoProduksi`,
      );

    if (exist.recordset.length > 0) {
      noProduksi = await generateNextCode(tx, {
        tableName: "dbo.MixerProduksi_h",
        columnName: "NoProduksi",
        prefix: "I.",
        width: 10,
      });
    }

    // 5) Parse jam -> int (atau hitung dari hourStart-hourEnd)
    let jamKerja = payload.jam ?? null;
    if (jamKerja == null) {
      const calc = calcJamKerjaFromStartEnd(
        payload?.hourStart,
        payload?.hourEnd,
      );
      if (calc != null) jamKerja = calc;
    }
    if (jamKerja == null)
      throw badReq("Field wajib: jam (atau isi hourStart-hourEnd)");
    const jamInt = parseJamToInt(jamKerja);

    // 6) Insert header
    const rqIns = new sql.Request(tx);
    rqIns
      .input("NoProduksi", sql.VarChar(50), noProduksi)
      .input("IdOperator", sql.Int, primaryOperatorId)
      .input("IdMesin", sql.Int, payload.idMesin)
      .input("TglProduksi", sql.Date, effectiveDate)
      .input("OutputJenisId", sql.Int, payload.outputJenisId ?? null)
      .input("IdRegu", sql.Int, payload.idRegu ?? null)
      .input("Jam", sql.Int, jamInt)
      .input("Shift", sql.Int, payload.shift)
      .input("CreateBy", sql.VarChar(100), payload.createBy)
      .input("CheckBy1", sql.VarChar(100), payload.checkBy1 ?? null)
      .input("CheckBy2", sql.VarChar(100), payload.checkBy2 ?? null)
      .input("ApproveBy", sql.VarChar(100), payload.approveBy ?? null)
      .input("JmlhAnggota", sql.Int, payload.jmlhAnggota ?? null)
      .input("Hadir", sql.Int, payload.hadir ?? null)
      .input("HourMeter", sql.Decimal(18, 2), payload.hourMeter ?? null)
      .input("HourStart", sql.VarChar(20), payload.hourStart ?? null)
      .input("HourEnd", sql.VarChar(20), payload.hourEnd ?? null);

    const insertSql = `
      INSERT INTO dbo.MixerProduksi_h (
        NoProduksi, IdOperator, IdMesin, TglProduksi,
        OutputJenisId, IdRegu, Jam, Shift,
        CreateBy, CheckBy1, CheckBy2, ApproveBy, JmlhAnggota, Hadir,
        HourMeter, HourStart, HourEnd
      )
      VALUES (
        @NoProduksi, @IdOperator, @IdMesin, @TglProduksi,
        @OutputJenisId, @IdRegu, @Jam, @Shift,
        @CreateBy, @CheckBy1, @CheckBy2, @ApproveBy, @JmlhAnggota, @Hadir,
        @HourMeter,
        CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL ELSE CAST(@HourStart AS time(7)) END,
        CASE WHEN @HourEnd   IS NULL OR LTRIM(RTRIM(@HourEnd))   = '' THEN NULL ELSE CAST(@HourEnd   AS time(7)) END
      );

      SELECT * FROM dbo.MixerProduksi_h WHERE NoProduksi = @NoProduksi;
    `;

    const insRes = await rqIns.query(insertSql);

    // 7) Insert operator detail rows
    if (operatorIds.length > 0) {
      const rqOp = new sql.Request(tx);
      rqOp.input("NoProduksi", sql.VarChar(50), noProduksi);
      const opValues = operatorIds.map((opId, i) => {
        const p = `DetailOp${i}`;
        rqOp.input(p, sql.Int, opId);
        return `(@NoProduksi, @${p})`;
      });
      await rqOp.query(`
        INSERT INTO dbo.MixerProduksiOperator_d (NoProduksi, IdOperator)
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

async function updateMixerProduksi(noProduksi, payload, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  // Guard: jenis output header tidak boleh diubah bila produksi sudah
  // memiliki data input atau output.
  await assertOutputJenisChangeAllowed({
    noProduksi: noProduksi,
    newOutputJenisId: payload?.outputJenisId,
    headerTable: "MixerProduksi_h",
    headerPk: "NoProduksi",
    outputTables: ["MixerProduksiOutput"],
    outputPk: "NoProduksi",
    fetchInputs,
  });

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // Barang discontinue tidak boleh dipakai sebagai jenis output baru
    await assertLabelEditAllowed(tx, "mixer", {
      headerTable: "MixerProduksi_h",
      keyCol: "NoProduksi",
      key: noProduksi,
      itemCol: "OutputJenisId",
      newItemId: payload?.outputJenisId,
    });

    // ===============================
    // 0) SET AUDIT CONTEXT
    // ===============================
    const actorIdNum = Number(ctx?.actorId);
    if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
      throw badReq("ctx.actorId wajib");
    }
    const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
    const requestId = String(ctx?.requestId || "").trim();

    const auditReq = new sql.Request(tx);
    await applyAuditContext(auditReq, {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    // ===============================
    // 1) LOAD docDateOnly (LOCK HEADER ROW)
    // ===============================
    const { docDateOnly: oldDocDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "mixerProduksi",
      codeValue: noProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // ===============================
    // 2) HANDLE TANGGAL
    // ===============================
    const isChangingDate = payload?.tglProduksi !== undefined;
    let newDocDateOnly = null;
    if (isChangingDate) {
      if (!payload.tglProduksi) throw badReq("tglProduksi tidak boleh kosong");
      newDocDateOnly = resolveEffectiveDateForCreate(payload.tglProduksi);
    }

    // ===============================
    // 3) GUARD LOCK
    // ===============================
    await assertNotLocked({
      date: oldDocDateOnly,
      runner: tx,
      action: "update MixerProduksi (current date)",
      useLock: true,
    });
    if (isChangingDate) {
      await assertNotLocked({
        date: newDocDateOnly,
        runner: tx,
        action: "update MixerProduksi (new date)",
        useLock: true,
      });
    }

    // ===============================
    // 4) BUILD DYNAMIC SET
    // ===============================
    const sets = [];
    const rqUpd = new sql.Request(tx);

    if (isChangingDate) {
      sets.push("TglProduksi = @TglProduksi");
      rqUpd.input("TglProduksi", sql.Date, newDocDateOnly);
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
    if (payload.jam !== undefined) {
      sets.push("Jam = @Jam");
      rqUpd.input(
        "Jam",
        sql.Int,
        payload.jam === null ? null : parseJamToInt(payload.jam),
      );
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

    if (sets.length === 0) throw badReq("No fields to update");
    rqUpd.input("NoProduksi", sql.VarChar(50), noProduksi);

    const updateSql = `
      UPDATE dbo.MixerProduksi_h
      SET ${sets.join(", ")}
      WHERE NoProduksi = @NoProduksi;

      SELECT * FROM dbo.MixerProduksi_h WHERE NoProduksi = @NoProduksi;
    `;

    const updRes = await rqUpd.query(updateSql);
    const updatedHeader = updRes.recordset?.[0] || null;

    // ===============================
    // 5) SYNC DateUsage (FULL + PARTIAL)
    // ===============================
    if (isChangingDate && updatedHeader) {
      const usageDate = resolveEffectiveDateForCreate(
        updatedHeader.TglProduksi,
      );
      const rqUsage = new sql.Request(tx);
      rqUsage
        .input("NoProduksi", sql.VarChar(50), noProduksi)
        .input("TglProduksi", sql.Date, usageDate);

      await rqUsage.query(/* SQL update DateUsage FULL + PARTIAL (sama seperti versi sebelumnya) */);
    }

    await tx.commit();
    return { header: updatedHeader };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

async function deleteMixerProduksi(noProduksi, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // ===============================
    // 0) SET SESSION_CONTEXT untuk trigger audit
    // ===============================
    const actorIdNum = Number(ctx?.actorId);
    if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
      throw badReq("ctx.actorId wajib");
    }
    const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
    const requestId = String(ctx?.requestId || "").trim();

    const auditReq = new sql.Request(tx);
    await applyAuditContext(auditReq, {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    // ===============================
    // 1) LOCK HEADER (ambil docDateOnly)
    // ===============================
    const { docDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "mixerProduksi",
      codeValue: noProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // ===============================
    // 2) GUARD LOCK
    // ===============================
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "delete MixerProduksi",
      useLock: true,
    });

    // ===============================
    // 3) DELETE INPUT + PARTIAL + RESET DateUsage + DELETE HEADER
    // ===============================
    const reqSql = new sql.Request(tx);
    reqSql.input("NoProduksi", sql.VarChar(50), noProduksi);

    const sqlDelete = `
      SET NOCOUNT ON;

      ---------------------------------------------------------
      -- TABLE VARIABLE: KEY TERDAMPAK
      ---------------------------------------------------------
      DECLARE @BrokerKeys TABLE (NoBroker varchar(50), NoSak int);
      DECLARE @BBKeys TABLE (NoBahanBaku varchar(50), NoPallet varchar(50), NoSak int);
      DECLARE @GilinganKeys TABLE (NoGilingan varchar(50));
      DECLARE @MixerKeys TABLE (NoMixer varchar(50), NoSak int);
      DECLARE @CrusherKeys TABLE (NoCrusher varchar(50));

      DECLARE @outHeader TABLE (
        NoProduksi   varchar(50),
        TglProduksi  date,
        IdMesin      int,
        IdOperator   int,
        Jam          int,
        Shift        int,
        CreateBy     varchar(100),
        CheckBy1     varchar(100),
        CheckBy2     varchar(100),
        ApproveBy    varchar(100),
        JmlhAnggota  int,
        Hadir        int,
        HourMeter    decimal(18,2),
        HourStart    time(7),
        HourEnd      time(7)
      );

      ---------------------------------------------------------
      -- EARLY EXIT: HEADER TIDAK ADA
      ---------------------------------------------------------
      IF NOT EXISTS (
        SELECT 1
        FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi
      )
      BEGIN
        SELECT * FROM @outHeader;
        RETURN;
      END

      ---------------------------------------------------------
      -- KUMPULKAN KEY DARI INPUT FULL
      ---------------------------------------------------------
      INSERT INTO @BrokerKeys (NoBroker, NoSak)
      SELECT DISTINCT NoBroker, NoSak
      FROM dbo.MixerProduksiInputBroker
      WHERE NoProduksi = @NoProduksi;

      INSERT INTO @BBKeys (NoBahanBaku, NoPallet, NoSak)
      SELECT DISTINCT NoBahanBaku, NoPallet, NoSak
      FROM dbo.MixerProduksiInputBB
      WHERE NoProduksi = @NoProduksi;

      INSERT INTO @GilinganKeys (NoGilingan)
      SELECT DISTINCT NoGilingan
      FROM dbo.MixerProduksiInputGilingan
      WHERE NoProduksi = @NoProduksi;

      INSERT INTO @MixerKeys (NoMixer, NoSak)
      SELECT DISTINCT NoMixer, NoSak
      FROM dbo.MixerProduksiInputMixer
      WHERE NoProduksi = @NoProduksi;

      -- NOTE: kolom di tabel mapping crusher bernama NoCruher (tanpa "s")
      INSERT INTO @CrusherKeys (NoCrusher)
      SELECT DISTINCT NoCruher
      FROM dbo.MixerProduksiInputCrusher
      WHERE NoProduksi = @NoProduksi;

      ---------------------------------------------------------
      -- KUMPULKAN KEY DARI INPUT PARTIAL (ANTI DUPLIKAT)
      ---------------------------------------------------------
      INSERT INTO @BrokerKeys (NoBroker, NoSak)
      SELECT DISTINCT bp.NoBroker, bp.NoSak
      FROM dbo.MixerProduksiInputBrokerPartial mp
      JOIN dbo.BrokerPartial bp
        ON bp.NoBrokerPartial = mp.NoBrokerPartial
      WHERE mp.NoProduksi = @NoProduksi
        AND NOT EXISTS (
          SELECT 1
          FROM @BrokerKeys k
          WHERE k.NoBroker = bp.NoBroker AND k.NoSak = bp.NoSak
        );

      INSERT INTO @BBKeys (NoBahanBaku, NoPallet, NoSak)
      SELECT DISTINCT bp.NoBahanBaku, bp.NoPallet, bp.NoSak
      FROM dbo.MixerProduksiInputBBPartial mp
      JOIN dbo.BahanBakuPartial bp
        ON bp.NoBBPartial = mp.NoBBPartial
      WHERE mp.NoProduksi = @NoProduksi
        AND NOT EXISTS (
          SELECT 1
          FROM @BBKeys k
          WHERE k.NoBahanBaku = bp.NoBahanBaku
            AND ISNULL(k.NoPallet, '') = ISNULL(bp.NoPallet, '')
            AND k.NoSak = bp.NoSak
        );

      INSERT INTO @GilinganKeys (NoGilingan)
      SELECT DISTINCT gp.NoGilingan
      FROM dbo.MixerProduksiInputGilinganPartial mp
      JOIN dbo.GilinganPartial gp
        ON gp.NoGilinganPartial = mp.NoGilinganPartial
      WHERE mp.NoProduksi = @NoProduksi
        AND NOT EXISTS (
          SELECT 1
          FROM @GilinganKeys k
          WHERE k.NoGilingan = gp.NoGilingan
        );

      INSERT INTO @MixerKeys (NoMixer, NoSak)
      SELECT DISTINCT mpd.NoMixer, mpd.NoSak
      FROM dbo.MixerProduksiInputMixerPartial mp
      JOIN dbo.MixerPartial mpd
        ON mpd.NoMixerPartial = mp.NoMixerPartial
      WHERE mp.NoProduksi = @NoProduksi
        AND NOT EXISTS (
          SELECT 1
          FROM @MixerKeys k
          WHERE k.NoMixer = mpd.NoMixer AND k.NoSak = mpd.NoSak
        );

      ---------------------------------------------------------
      -- HAPUS BARIS PARTIAL MASTER (CHILD DULU, LALU MAP)
      ---------------------------------------------------------
      DELETE bp
      FROM dbo.BrokerPartial bp
      JOIN dbo.MixerProduksiInputBrokerPartial mp
        ON mp.NoBrokerPartial = bp.NoBrokerPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE bbp
      FROM dbo.BahanBakuPartial bbp
      JOIN dbo.MixerProduksiInputBBPartial mp
        ON mp.NoBBPartial = bbp.NoBBPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE gp
      FROM dbo.GilinganPartial gp
      JOIN dbo.MixerProduksiInputGilinganPartial mp
        ON mp.NoGilinganPartial = gp.NoGilinganPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE mpd
      FROM dbo.MixerPartial mpd
      JOIN dbo.MixerProduksiInputMixerPartial mp
        ON mp.NoMixerPartial = mpd.NoMixerPartial
      WHERE mp.NoProduksi = @NoProduksi;

      ---------------------------------------------------------
      -- HAPUS MAPPING INPUT (PARTIAL + FULL)
      ---------------------------------------------------------
      DELETE FROM dbo.MixerProduksiInputBrokerPartial WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputBBPartial WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputGilinganPartial WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputMixerPartial WHERE NoProduksi = @NoProduksi;

      DELETE FROM dbo.MixerProduksiInputBroker WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputBB WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputGilingan WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputMixer WHERE NoProduksi = @NoProduksi;
      DELETE FROM dbo.MixerProduksiInputCrusher WHERE NoProduksi = @NoProduksi;

      ---------------------------------------------------------
      -- RESET DATEUSAGE TERBATAS KEY TERDAMPAK
      ---------------------------------------------------------
      UPDATE b
      SET b.DateUsage = NULL,
          b.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.BrokerPartial bp
              WHERE bp.NoBroker = b.NoBroker AND bp.NoSak = b.NoSak
            ) THEN 1 ELSE 0 END
      FROM dbo.Broker_d b
      JOIN @BrokerKeys k
        ON k.NoBroker = b.NoBroker AND k.NoSak = b.NoSak;

      UPDATE bb
      SET bb.DateUsage = NULL,
          bb.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.BahanBakuPartial bp
              WHERE bp.NoBahanBaku = bb.NoBahanBaku
                AND ISNULL(bp.NoPallet, '') = ISNULL(bb.NoPallet, '')
                AND bp.NoSak = bb.NoSak
            ) THEN 1 ELSE 0 END
      FROM dbo.BahanBaku_d bb
      JOIN @BBKeys k
        ON k.NoBahanBaku = bb.NoBahanBaku
       AND ISNULL(k.NoPallet, '') = ISNULL(bb.NoPallet, '')
       AND k.NoSak = bb.NoSak;

      UPDATE g
      SET g.DateUsage = NULL,
          g.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.GilinganPartial gp
              WHERE gp.NoGilingan = g.NoGilingan
            ) THEN 1 ELSE 0 END
      FROM dbo.Gilingan g
      JOIN @GilinganKeys k
        ON k.NoGilingan = g.NoGilingan;

      UPDATE md
      SET md.DateUsage = NULL,
          md.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.MixerPartial mp
              WHERE mp.NoMixer = md.NoMixer AND mp.NoSak = md.NoSak
            ) THEN 1 ELSE 0 END
      FROM dbo.Mixer_d md
      JOIN @MixerKeys k
        ON k.NoMixer = md.NoMixer AND k.NoSak = md.NoSak;

      UPDATE c
      SET c.DateUsage = NULL
      FROM dbo.Crusher c
      JOIN @CrusherKeys k
        ON k.NoCrusher = c.NoCrusher;

      ---------------------------------------------------------
      -- DELETE HEADER + RETURN ROW YANG TERHAPUS
      ---------------------------------------------------------
      DELETE FROM dbo.MixerProduksi_h
      OUTPUT
        DELETED.NoProduksi,
        DELETED.TglProduksi,
        DELETED.IdMesin,
        DELETED.IdOperator,
        DELETED.Jam,
        DELETED.Shift,
        DELETED.CreateBy,
        DELETED.CheckBy1,
        DELETED.CheckBy2,
        DELETED.ApproveBy,
        DELETED.JmlhAnggota,
        DELETED.Hadir,
        DELETED.HourMeter,
        DELETED.HourStart,
        DELETED.HourEnd
      INTO @outHeader
      WHERE NoProduksi = @NoProduksi;

      SELECT * FROM @outHeader;
    `;

    const delRes = await reqSql.query(sqlDelete);
    const deletedHeader = delRes.recordset?.[0] || null;
    if (!deletedHeader) {
      throw notFound(`NoProduksi tidak ditemukan: ${noProduksi}`);
    }

    await tx.commit();
    return { success: true, header: deletedHeader };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

async function completeMixerProduksi(noProduksi, ctx) {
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

    const checkRes = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      no,
    ).query(`
        SELECT TOP 1 NoProduksi, IsComplete
        FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    if (checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} sudah complete.`);
    }

    await new sql.Request(tx).input("NoProduksi", sql.VarChar(50), no).query(`
        UPDATE dbo.MixerProduksi_h
        SET IsComplete = 1
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();

    return {
      noProduksi: no,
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
 * Batalkan status complete: IsComplete 1 -> 0 sehingga produksi bisa
 * diubah lagi. Kebalikan dari completeMixerProduksi. Butuh permission
 * produksi_mixer:update (di-enforce di route).
 */
async function uncompleteMixerProduksi(noProduksi, ctx) {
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

    const checkRes = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      no,
    ).query(`
        SELECT TOP 1 NoProduksi, IsComplete
        FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    if (!checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} belum complete.`);
    }

    await new sql.Request(tx).input("NoProduksi", sql.VarChar(50), no).query(`
        UPDATE dbo.MixerProduksi_h
        SET IsComplete = 0
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();

    return {
      noProduksi: no,
      isComplete: false,
      status: "incomplete",
    };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

async function fetchInputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    /* ===================== [1] MAIN INPUTS (UNION) ===================== */

    -- BROKER (FULL)
    SELECT
      'broker' AS Src,
      ib.NoProduksi,
      ib.NoBroker AS Ref1,
      ib.NoSak    AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      br.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      br.IsPartial AS IsPartial,
      bh.IdJenisPlastik AS IdJenis,
      jp.Nama          AS NamaJenis
    FROM dbo.MixerProduksiInputBroker ib WITH (NOLOCK)
    LEFT JOIN dbo.Broker_d br        WITH (NOLOCK) ON br.NoBroker = ib.NoBroker AND br.NoSak = ib.NoSak
    LEFT JOIN dbo.Broker_h bh        WITH (NOLOCK) ON bh.NoBroker = ib.NoBroker
    LEFT JOIN dbo.MstBroker jp WITH (NOLOCK) ON jp.IdBroker = bh.IdJenisPlastik
    WHERE ib.NoProduksi=@no

    UNION ALL

    -- BAHAN BAKU (FULL)
    SELECT
      'bb' AS Src,
      ibb.NoProduksi,
      ibb.NoBahanBaku AS Ref1,
      ibb.NoPallet    AS Ref2,
      ibb.NoSak       AS Ref3,
      bb.Berat AS Berat,
      bb.BeratAct AS BeratAct,
      bb.IsPartial AS IsPartial,
      bbh.IdJenisPlastik AS IdJenis,
      jpb.Nama          AS NamaJenis
    FROM dbo.MixerProduksiInputBB ibb WITH (NOLOCK)
    LEFT JOIN dbo.BahanBaku_d bb            WITH (NOLOCK)
      ON bb.NoBahanBaku = ibb.NoBahanBaku AND bb.NoPallet = ibb.NoPallet AND bb.NoSak = ibb.NoSak
    LEFT JOIN dbo.BahanBakuPallet_h bbh     WITH (NOLOCK)
      ON bbh.NoBahanBaku = ibb.NoBahanBaku AND bbh.NoPallet = ibb.NoPallet
    LEFT JOIN dbo.MstBahanBaku jpb       WITH (NOLOCK)
      ON jpb.IdBB = bbh.IdJenisPlastik
    WHERE ibb.NoProduksi=@no

    UNION ALL

    -- GILINGAN (FULL)
    SELECT
      'gilingan' AS Src,
      ig.NoProduksi,
      ig.NoGilingan AS Ref1,
      CAST(NULL AS varchar(50)) AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      g.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      g.IsPartial AS IsPartial,
      g.IdGilingan    AS IdJenis,
      mg.NamaGilingan AS NamaJenis
    FROM dbo.MixerProduksiInputGilingan ig WITH (NOLOCK)
    LEFT JOIN dbo.Gilingan g        WITH (NOLOCK) ON g.NoGilingan = ig.NoGilingan
    LEFT JOIN dbo.MstGilingan mg    WITH (NOLOCK) ON mg.IdGilingan = g.IdGilingan
    WHERE ig.NoProduksi=@no

    UNION ALL

    -- MIXER (FULL)  (input mixer produksi refer ke Mixer_d)
    SELECT
      'mixer' AS Src,
      im.NoProduksi,
      im.NoMixer AS Ref1,
      im.NoSak   AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      md.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      md.IsPartial AS IsPartial,
      mh.IdMixer  AS IdJenis,
      mm.Jenis    AS NamaJenis
    FROM dbo.MixerProduksiInputMixer im WITH (NOLOCK)
    LEFT JOIN dbo.Mixer_d md  WITH (NOLOCK)
      ON md.NoMixer = im.NoMixer AND md.NoSak = im.NoSak
    LEFT JOIN dbo.Mixer_h mh  WITH (NOLOCK)
      ON mh.NoMixer = im.NoMixer
    LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
      ON mm.IdMixer = mh.IdMixer
    WHERE im.NoProduksi=@no

    UNION ALL

    -- CRUSHER (FULL ONLY) — kolom mapping: NoCruher
    SELECT
      'crusher' AS Src,
      ic.NoProduksi,
      ic.NoCruher AS Ref1,
      CAST(NULL AS varchar(50)) AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      c.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      CAST(NULL AS bit) AS IsPartial,
      c.IdCrusher    AS IdJenis,
      mc.NamaCrusher AS NamaJenis
    FROM dbo.MixerProduksiInputCrusher ic WITH (NOLOCK)
    LEFT JOIN dbo.Crusher c     WITH (NOLOCK) ON c.NoCrusher = ic.NoCruher
    LEFT JOIN dbo.MstCrusher mc WITH (NOLOCK) ON mc.IdCrusher = c.IdCrusher
    WHERE ic.NoProduksi=@no

    ORDER BY Ref1 DESC, Ref2 ASC;


    /* ===================== [2] PARTIALS ===================== */

    -- BB partial → jenis plastik dari header pallet
    SELECT
      pmap.NoBBPartial,
      pdet.NoBahanBaku,
      pdet.NoPallet,
      pdet.NoSak,
      pdet.Berat,
      bbh.IdJenisPlastik AS IdJenis,
      jpp.Nama          AS NamaJenis
    FROM dbo.MixerProduksiInputBBPartial pmap WITH (NOLOCK)
    LEFT JOIN dbo.BahanBakuPartial pdet WITH (NOLOCK)
      ON pdet.NoBBPartial = pmap.NoBBPartial
    LEFT JOIN dbo.BahanBakuPallet_h bbh WITH (NOLOCK)
      ON bbh.NoBahanBaku = pdet.NoBahanBaku AND bbh.NoPallet = pdet.NoPallet
    LEFT JOIN dbo.MstBahanBaku jpp WITH (NOLOCK)
      ON jpp.IdBB = bbh.IdJenisPlastik
    WHERE pmap.NoProduksi = @no
    ORDER BY pmap.NoBBPartial DESC;

    -- Gilingan partial → jenis gilingan
    SELECT
      gmap.NoGilinganPartial,
      gdet.NoGilingan,
      gdet.Berat,
      gh.IdGilingan    AS IdJenis,
      mg.NamaGilingan  AS NamaJenis
    FROM dbo.MixerProduksiInputGilinganPartial gmap WITH (NOLOCK)
    LEFT JOIN dbo.GilinganPartial gdet WITH (NOLOCK)
      ON gdet.NoGilinganPartial = gmap.NoGilinganPartial
    LEFT JOIN dbo.Gilingan gh      WITH (NOLOCK) ON gh.NoGilingan = gdet.NoGilingan
    LEFT JOIN dbo.MstGilingan mg   WITH (NOLOCK) ON mg.IdGilingan = gh.IdGilingan
    WHERE gmap.NoProduksi = @no
    ORDER BY gmap.NoGilinganPartial DESC;

    -- Mixer partial → jenis mixer
    SELECT
      mmap.NoMixerPartial,
      mdet.NoMixer,
      mdet.NoSak,
      mdet.Berat,
      mh.IdMixer  AS IdJenis,
      mm.Jenis    AS NamaJenis
    FROM dbo.MixerProduksiInputMixerPartial mmap WITH (NOLOCK)
    LEFT JOIN dbo.MixerPartial mdet WITH (NOLOCK)
      ON mdet.NoMixerPartial = mmap.NoMixerPartial
    LEFT JOIN dbo.Mixer_h mh  WITH (NOLOCK)
      ON mh.NoMixer = mdet.NoMixer
    LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
      ON mm.IdMixer = mh.IdMixer
    WHERE mmap.NoProduksi = @no
    ORDER BY mmap.NoMixerPartial DESC;

    -- Broker partial → jenis plastik dari header broker
    SELECT
      bmap.NoBrokerPartial,
      bdet.NoBroker,
      bdet.NoSak,
      bdet.Berat,
      bh.IdJenisPlastik AS IdJenis,
      jp.Nama          AS NamaJenis
    FROM dbo.MixerProduksiInputBrokerPartial bmap WITH (NOLOCK)
    LEFT JOIN dbo.BrokerPartial bdet WITH (NOLOCK)
      ON bdet.NoBrokerPartial = bmap.NoBrokerPartial
    LEFT JOIN dbo.Broker_h bh WITH (NOLOCK)
      ON bh.NoBroker = bdet.NoBroker
    LEFT JOIN dbo.MstBroker jp WITH (NOLOCK)
      ON jp.IdBroker = bh.IdJenisPlastik
    WHERE bmap.NoProduksi = @no
    ORDER BY bmap.NoBrokerPartial DESC;
  `;

  const rs = await req.query(q);

  const mainRows = rs.recordsets?.[0] || [];
  const bbPart = rs.recordsets?.[1] || [];
  const gilPart = rs.recordsets?.[2] || [];
  const mixPart = rs.recordsets?.[3] || [];
  const brkPart = rs.recordsets?.[4] || [];

  const out = {
    broker: [],
    bb: [],
    gilingan: [],
    mixer: [],
    crusher: [],
    summary: { broker: 0, bb: 0, gilingan: 0, mixer: 0, crusher: 0 },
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
      case "broker":
        out.broker.push({ noBroker: r.Ref1, noSak: r.Ref2, ...base });
        break;
      case "bb":
        out.bb.push({
          noBahanBaku: r.Ref1,
          noPallet: r.Ref2,
          noSak: r.Ref3,
          ...base,
        });
        break;
      case "gilingan":
        out.gilingan.push({ noGilingan: r.Ref1, ...base });
        break;
      case "mixer":
        out.mixer.push({ noMixer: r.Ref1, noSak: r.Ref2, ...base });
        break;
      case "crusher":
        out.crusher.push({ noCrusher: r.Ref1, ...base });
        break;
    }
  }

  // PARTIAL rows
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

  for (const p of gilPart) {
    out.gilingan.push({
      noGilinganPartial: p.NoGilinganPartial,
      noGilingan: p.NoGilingan ?? null,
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

  for (const p of brkPart) {
    out.broker.push({
      noBrokerPartial: p.NoBrokerPartial,
      noBroker: p.NoBroker ?? null,
      noSak: p.NoSak ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
    });
  }

  // Summary
  for (const k of Object.keys(out.summary)) out.summary[k] = out[k].length;

  return out;
}

async function fetchOutputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    SELECT
      @no          AS NoProduksi,
      o.NoMixer,
      h.IdMixer    AS IdJenis,
      mm.Jenis     AS NamaJenis,
      ISNULL(h.HasBeenPrinted, 0) AS HasBeenPrinted,
      d.NoSak,
      d.Berat,
      d.DateUsage,
      d.IsPartial
    FROM (
      SELECT DISTINCT NoMixer
      FROM dbo.MixerProduksiOutput WITH (NOLOCK)
      WHERE NoProduksi = @no
    ) o
    LEFT JOIN dbo.Mixer_h h WITH (NOLOCK)
      ON h.NoMixer = o.NoMixer
    LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
      ON mm.IdMixer = h.IdMixer
    LEFT JOIN dbo.Mixer_d d WITH (NOLOCK)
      ON d.NoMixer = o.NoMixer
    ORDER BY o.NoMixer DESC, d.NoSak ASC;
  `;

  const rs = await req.query(q);
  const rows = rs.recordset || [];
  const byMixer = new Map();

  for (const row of rows) {
    if (!byMixer.has(row.NoMixer)) {
      byMixer.set(row.NoMixer, {
        NoProduksi: row.NoProduksi,
        NoMixer: row.NoMixer,
        IdJenis: row.IdJenis ?? null,
        NamaJenis: row.NamaJenis ?? null,
        HasBeenPrinted: row.HasBeenPrinted ?? 0,
        DetailSak: [],
      });
    }

    if (row.NoSak != null) {
      byMixer.get(row.NoMixer).DetailSak.push({
        NoSak: row.NoSak,
        Berat: row.Berat ?? null,
        DateUsage: row.DateUsage ?? null,
        IsPartial: row.IsPartial ?? null,
      });
    }
  }

  return Array.from(byMixer.values());
}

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

  let prefix = "";
  const prefix3 = raw.substring(0, 3).toUpperCase();
  if (prefix3 === "BF." || prefix3 === "AB.") {
    prefix = prefix3;
  } else {
    prefix = raw.substring(0, 2).toUpperCase();
  }

  let query = "";
  let tableName = "";

  // Helper eksekusi single-query (untuk semua prefix selain A. yang butuh dua input)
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
    case "A.":
    case "AB.": {
      tableName = "BahanBaku_d";
      // Format: A.0000000001-1 / AB.0000000001-1
      const parts = raw.split("-");
      if (parts.length !== 2) {
        throw new Error(
          "Invalid format for A./AB. prefix. Expected: A.0000000001-1 or AB.0000000001-1",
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
    // B. Washing_d
    // =========================
    case "B.":
      tableName = "Washing_d";
      query = `
        SELECT
          d.NoWashing,
          d.NoSak,
          d.Berat,
          d.DateUsage,
          d.IdLokasi,
          h.IdJenisPlastik AS idJenis,
          jp.Nama         AS namaJenis
        FROM dbo.Washing_d AS d WITH (NOLOCK)
        LEFT JOIN dbo.Washing_h AS h WITH (NOLOCK)
          ON h.NoWashing = d.NoWashing
        LEFT JOIN dbo.MstWashing AS jp WITH (NOLOCK)
          ON jp.IdWashing = h.IdJenisPlastik
        WHERE d.NoWashing = @labelCode
          AND d.DateUsage IS NULL
        ORDER BY d.NoWashing, d.NoSak;
      `;
      return await run(raw);

    // =========================
    // D. Broker_d
    // =========================
    case "D.":
      tableName = "Broker_d";
      query = `
      ;WITH PartialSum AS (
        SELECT
            bp.NoBroker,
            bp.NoSak,
            SUM(ISNULL(bp.Berat, 0)) AS BeratPartial
        FROM dbo.BrokerPartial AS bp WITH (NOLOCK)
        GROUP BY bp.NoBroker, bp.NoSak
      )
      SELECT
          d.NoBroker                    AS noBroker,
          d.NoSak                       AS noSak,
          CAST(d.Berat - ISNULL(ps.BeratPartial, 0) AS DECIMAL(18,2)) AS berat,
          d.DateUsage                   AS dateUsage,
          CASE 
            WHEN ISNULL(ps.BeratPartial, 0) > 0 
              THEN CAST(1 AS bit) 
            ELSE CAST(0 AS bit) 
          END                           AS isPartial,
          h.IdJenisPlastik              AS idJenis,
          jp.Nama                      AS namaJenis
      FROM dbo.Broker_d AS d WITH (NOLOCK)
      LEFT JOIN PartialSum AS ps
        ON ps.NoBroker = d.NoBroker
       AND ps.NoSak    = d.NoSak
      LEFT JOIN dbo.Broker_h AS h WITH (NOLOCK)
        ON h.NoBroker = d.NoBroker
      LEFT JOIN dbo.MstBroker AS jp WITH (NOLOCK)
        ON jp.IdBroker = h.IdJenisPlastik
      WHERE d.NoBroker = @labelCode
        AND d.DateUsage IS NULL
        AND (d.Berat - ISNULL(ps.BeratPartial, 0)) > 0
      ORDER BY d.NoBroker, d.NoSak;
      `;
      return await run(raw);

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
    // F. Crusher
    // =========================
    case "F.":
      tableName = "Crusher";
      query = `
        SELECT
          c.NoCrusher,
          c.DateCreate,
          c.IdCrusher      AS idJenis,
          mc.NamaCrusher   AS namaJenis,
          c.IdWarehouse,
          c.DateUsage,
          c.Berat,
          c.IdStatus,
          c.Blok,
          c.IdLokasi,
          c.CreateBy,
          c.DateTimeCreate
        FROM dbo.Crusher AS c WITH (NOLOCK)
        LEFT JOIN dbo.MstCrusher AS mc WITH (NOLOCK)
          ON mc.IdCrusher = c.IdCrusher
        WHERE c.NoCrusher = @labelCode
          AND c.DateUsage IS NULL
        ORDER BY c.NoCrusher;
      `;
      return await run(raw);

    // =========================
    // V. Gilingan
    // =========================
    case "V.":
      tableName = "Gilingan";
      query = `
        ;WITH PartialAgg AS (
          SELECT
            gp.NoGilingan,
            SUM(ISNULL(gp.Berat, 0)) AS PartialBerat
          FROM dbo.GilinganPartial AS gp WITH (NOLOCK)
          GROUP BY gp.NoGilingan
        )
        SELECT
          g.NoGilingan,
          g.DateCreate,
          g.IdGilingan      AS idJenis,
          mg.NamaGilingan   AS namaJenis,
          g.DateUsage,
          Berat       = CASE
                              WHEN g.Berat - ISNULL(pa.PartialBerat, 0) < 0 THEN 0
                              ELSE g.Berat - ISNULL(pa.PartialBerat, 0)
                            END,
          g.IsPartial

        FROM dbo.Gilingan AS g WITH (NOLOCK)
        LEFT JOIN PartialAgg AS pa
          ON pa.NoGilingan = g.NoGilingan
        LEFT JOIN dbo.MstGilingan AS mg WITH (NOLOCK)
          ON mg.IdGilingan = g.IdGilingan
        WHERE g.NoGilingan = @labelCode
          AND g.DateUsage IS NULL
        ORDER BY g.NoGilingan;
      `;
      return await run(raw);

    // =========================
    // H. Mixer_d
    // =========================
    case "H.":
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

    // =========================
    // BF. RejectV2
    // =========================
    case "BF.":
      tableName = "RejectV2";
      query = `
      ;WITH PartialSum AS (
        SELECT
            rp.NoReject,
            SUM(ISNULL(rp.Berat, 0)) AS BeratPartial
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
          CASE 
            WHEN ISNULL(ps.BeratPartial, 0) > 0 
              THEN CAST(1 AS bit) 
            ELSE CAST(0 AS bit) 
          END              AS isPartial
      FROM dbo.RejectV2 AS r WITH (NOLOCK)
      LEFT JOIN PartialSum AS ps
        ON ps.NoReject = r.NoReject
      LEFT JOIN dbo.MstReject AS mr WITH (NOLOCK)
        ON mr.IdReject = r.IdReject
      WHERE r.NoReject = @labelCode
        AND r.DateUsage IS NULL
        AND (r.Berat - ISNULL(ps.BeratPartial, 0)) > 0   -- hanya yang masih ada sisa berat
      ORDER BY r.NoReject;
      `;
      return await run(raw);

    default:
      throw new Error(
        `Invalid prefix: ${prefix}. Valid prefixes: A., AB., B., D., M., F., V., H., BF.`,
      );
  }
}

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
  return sharedInputService.upsertInputsAndPartials("mixerProduksi", no, body, {
    actorId: Math.trunc(actorIdNum),
    actorUsername,
    requestId,
  });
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
  return sharedInputService.deleteInputsAndPartials("mixerProduksi", no, body, {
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
    await assertNotDiscontinued(tx, "mixer", outputJenisId);

    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const srcRes = await new sql.Request(tx)
      .input("IdMesin", sql.Int, idMesin)
      .input("Tanggal", sql.Date, tanggal).query(`
        SELECT TOP 1 *
        FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, TglProduksi) = @Tanggal
        ORDER BY HourStart DESC, NoProduksi DESC
      `);

    const src = srcRes.recordset?.[0];
    if (!src) {
      throw notFound(
        `Produksi mixer tidak ditemukan untuk idMesin ${idMesin} dan tanggal ${tanggal}`,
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
      .input("NoShift", sql.Int, srcShift)
      .input("IdBagian", sql.Int, ID_BAGIAN_MIXER).query(`
        ;WITH LatestShiftSet AS (
          SELECT TOP 1
            h.IdShiftHourSet,
            h.ValidFrmDate
          FROM dbo.MstShiftHourSet h WITH (NOLOCK)
          WHERE h.IdBagian = @IdBagian
            AND CONVERT(date, h.ValidFrmDate) <= @Tanggal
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
        FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, TglProduksi) = @Tanggal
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

    const docDateOnly = toDateOnly(src.TglProduksi);
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: `split time MixerProduksi ${sourceNo}`,
      useLock: true,
    });

    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.MixerProduksi_h",
        columnName: "NoProduksi",
        prefix: "I.",
        width: 10,
      });

    let newNoProduksi = await gen();
    const exists = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT 1 FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi
      `);
    if (exists.recordset.length > 0) {
      const retry = await gen();
      const exists2 = await new sql.Request(tx).input(
        "NoProduksi",
        sql.VarChar(50),
        retry,
      ).query(`
          SELECT 1 FROM dbo.MixerProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
        NoProduksi    varchar(50),
        TglProduksi   date,
        IdMesin       int,
        IdOperator    int,
        OutputJenisId int,
        IdRegu        int,
        Jam           int,
        Shift         int,
        CreateBy      varchar(100),
        CheckBy1      varchar(100),
        CheckBy2      varchar(100),
        ApproveBy     varchar(100),
        JmlhAnggota   int,
        Hadir         int,
        HourMeter     decimal(18,2),
        HourStart     time(7),
        HourEnd       time(7)
      );

      INSERT INTO dbo.MixerProduksi_h (
        NoProduksi, TglProduksi, IdMesin, IdOperator, OutputJenisId, IdRegu,
        Jam, Shift, CreateBy, CheckBy1, CheckBy2, ApproveBy, JmlhAnggota, Hadir,
        HourMeter, HourStart, HourEnd
      )
      OUTPUT
        INSERTED.NoProduksi, INSERTED.TglProduksi, INSERTED.IdMesin, INSERTED.IdOperator,
        INSERTED.OutputJenisId, INSERTED.IdRegu, INSERTED.Jam, INSERTED.Shift,
        INSERTED.CreateBy, INSERTED.CheckBy1, INSERTED.CheckBy2,
        INSERTED.ApproveBy, INSERTED.JmlhAnggota, INSERTED.Hadir, INSERTED.HourMeter,
        INSERTED.HourStart, INSERTED.HourEnd
      INTO @out
      SELECT
        @NewNoProduksi,
        h.TglProduksi,
        h.IdMesin,
        h.IdOperator,
        @OutputJenisId,
        h.IdRegu,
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
        CAST(@NewHourEnd   AS time(7))
      FROM dbo.MixerProduksi_h h WITH (UPDLOCK, HOLDLOCK)
      WHERE h.NoProduksi = @SourceNoProduksi;

      SELECT
        o.*,
        mm.Jenis AS OutputJenisNama
      FROM @out o
      LEFT JOIN dbo.MstMixer mm WITH (NOLOCK)
        ON mm.IdMixer = o.OutputJenisId;
    `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart).query(`
        UPDATE dbo.MixerProduksi_h
        SET HourEnd = CAST(@NewHourStart AS time(7))
        WHERE NoProduksi = @SourceNoProduksi
      `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewNoProduksi", sql.VarChar(50), newNoProduksi).query(`
        INSERT INTO dbo.MixerProduksiOperator_d (NoProduksi, IdOperator)
        SELECT @NewNoProduksi, od.IdOperator
        FROM dbo.MixerProduksiOperator_d od
        WHERE od.NoProduksi = @SourceNoProduksi;
      `);

    const opRes = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT IdOperator
        FROM dbo.MixerProduksiOperator_d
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

async function runLaporanHasilProduksiHarianMixer(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .execute("SP_LapHasilProduksiHarianMixer");
  return res.recordset || [];
}

async function fetchMixerDowntimeRows(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .query(
      `SELECT NoProduksi, NoUrut, TimeStart, TimeEnd, Remarks
       FROM dbo.MixerProduksi_dDownTime
       WHERE NoProduksi = @NoProduksi
         AND TimeStart IS NOT NULL
         AND TimeEnd IS NOT NULL
       ORDER BY NoUrut`,
    );
  return res.recordset || [];
}

module.exports = {
  getProduksiByDate,
  getAllProduksi,
  createMixerProduksi,
  completeMixerProduksi,
  uncompleteMixerProduksi,
  updateMixerProduksi,
  deleteMixerProduksi,
  fetchInputs,
  fetchOutputs,
  validateLabel,
  upsertInputsAndPartials,
  deleteInputsAndPartials,
  splitProduksiTime,
  runLaporanHasilProduksiHarianMixer,
  fetchMixerDowntimeRows,
};
