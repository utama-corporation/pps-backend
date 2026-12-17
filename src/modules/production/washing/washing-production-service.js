// services/production-service.js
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

const sharedInputService = require("../../../core/shared/produksi-input.service");

const {
  badReq,
  conflict,
  notFound,
} = require("../../../core/utils/http-error");
const { applyAuditContext } = require("../../../core/utils/db-audit-context");
const { getIo } = require("../../../core/utils/socket-instance");
const {
  getFormulaInputsByCategory,
} = require("../../../core/shared/production-formula.service");

const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");

const {
  parseJamToInt,
  calcJamKerjaFromStartEnd,
} = require("../../../core/utils/jam-kerja-helper");

const { buildQcBuckets } = require("../../../core/utils/qc-bucket");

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
      FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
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

async function getAllProduksi(
  page = 1,
  pageSize = 20,
  search = "",
  idMesin = null,
  tanggal = null,
  shift = null,
  complete = null,
) {
  const pool = await poolPromise;

  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(200, Number(pageSize) || 20)); // batasin biar aman
  const offset = (p - 1) * ps;

  const searchTerm = (search || "").trim();

  const whereClause = `
    WHERE (@search = '' OR h.NoProduksi LIKE '%' + @search + '%')
      AND (@idMesin IS NULL OR h.IdMesin = @idMesin)
      AND (@tanggal IS NULL OR CONVERT(date, h.TglProduksi) = @tanggal)
      AND (@shift IS NULL OR h.Shift = @shift)
      AND (@complete IS NULL OR h.IsComplete = @complete)
  `;

  // 1) Total baris (tetap sederhana)
  const countQry = `
    SELECT COUNT(1) AS total
    FROM dbo.WashingProduksi_h h WITH (NOLOCK)
    ${whereClause};
  `;

  const countReq = pool.request();
  countReq.input("search", sql.VarChar(100), searchTerm);
  countReq.input("idMesin", sql.Int, idMesin);
  countReq.input("tanggal", sql.Date, tanggal);
  countReq.input("shift", sql.Int, shift);
  countReq.input("complete", sql.Bit, complete);

  const countRes = await countReq.query(countQry);
  const total = countRes.recordset?.[0]?.total || 0;

  if (total === 0) return { data: [], total: 0 };

  // 2) Data halaman + Flag Tutup Transaksi (ambil lastClosed sekali)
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
      FROM dbo.WashingProduksiOperator_d od WITH (NOLOCK)
      INNER JOIN dbo.WashingProduksi_h h WITH (NOLOCK) ON h.NoProduksi = od.NoProduksi
      ${whereClause}
    ),
    OpDistinct AS (
      SELECT DISTINCT
        NoProduksi,
        IdOperator
      FROM OpRows
      WHERE IdOperator IS NOT NULL
    )
    SELECT
      h.NoProduksi,
      h.IdMesin,
      ms.NamaMesin,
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
      mw.Nama AS OutputJenisNama,
      h.TglProduksi,
      h.JamKerja,
      h.Shift,
      h.IsComplete,
      h.CreateBy,
      h.CheckBy1,
      h.CheckBy2,
      h.ApproveBy,
      h.JmlhAnggota,
      h.Hadir,
      h.HourMeter,
      h.IsBlower,
      CONVERT(VARCHAR(8), h.HourStart, 108) AS HourStart,
      CONVERT(VARCHAR(8), h.HourEnd, 108) AS HourEnd,
      h.IdRegu,
      rg.NamaRegu,

      -- (opsional tapi berguna untuk frontend)
      lc.LastClosedDate AS LastClosedDate,

      -- ✅ flag tutup transaksi
      CASE
        WHEN lc.LastClosedDate IS NOT NULL
         AND CONVERT(date, h.TglProduksi) <= lc.LastClosedDate
        THEN CAST(1 AS bit)
        ELSE CAST(0 AS bit)
      END AS IsLocked

    FROM dbo.WashingProduksi_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstMesin     ms WITH (NOLOCK) ON ms.IdMesin    = h.IdMesin
    LEFT JOIN dbo.MstWashing   mw WITH (NOLOCK) ON mw.IdWashing  = h.OutputJenisId
    LEFT JOIN dbo.MstRegu rg WITH (NOLOCK) ON rg.IdRegu = h.IdRegu

    -- bikin LastClosed selalu 1 row juga saat tabel tutup transaksi kosong
    OUTER APPLY (
      SELECT TOP 1 LastClosedDate
      FROM LastClosed
    ) lc

    ${whereClause}

    ORDER BY h.TglProduksi DESC, h.JamKerja ASC, h.NoProduksi ASC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
  `;

  const dataReq = pool.request();
  dataReq.input("search", sql.VarChar(100), searchTerm);
  dataReq.input("idMesin", sql.Int, idMesin);
  dataReq.input("tanggal", sql.Date, tanggal);
  dataReq.input("shift", sql.Int, shift);
  dataReq.input("complete", sql.Bit, complete);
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

async function getProduksiByDate(date) {
  const pool = await poolPromise;
  const request = pool.request();
  const query = `
    SELECT 
      h.NoProduksi, h.IdOperator, h.IdMesin, m.NamaMesin,
      h.TglProduksi, h.JamKerja, h.Shift, h.CreateBy,
      h.CheckBy1, h.CheckBy2, h.ApproveBy,
      h.JmlhAnggota, h.Hadir, h.HourMeter, h.IsBlower, h.IsComplete
    FROM WashingProduksi_h h
    LEFT JOIN MstMesin m ON h.IdMesin = m.IdMesin
    WHERE CONVERT(date, h.TglProduksi) = @date
    ORDER BY h.JamKerja ASC;
  `;
  request.input("date", sql.Date, date);
  const result = await request.query(query);
  return result.recordset;
}

// =========================
//  CREATE WashingProduksi_h
// =========================
async function createWashingProduksi(payload, ctx) {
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
  if (!body?.tglProduksi) must.push("tglProduksi");
  if (body?.idMesin == null) must.push("idMesin");
  if (primaryOperatorId == null) must.push("idOperator");
  if (body?.outputJenisId == null) must.push("outputJenisId");
  if (body?.shift == null) must.push("shift");
  if (must.length) throw badReq(`Field wajib: ${must.join(", ")}`);

  // jamKerja bisa dari body.jamKerja atau dihitung dari hourStart-hourEnd (biar konsisten dg broker)
  let jamKerja = body?.jamKerja ?? null;
  if (jamKerja == null) {
    const calc = calcJamKerjaFromStartEnd(body?.hourStart, body?.hourEnd);
    if (calc != null) jamKerja = calc;
  }
  if (jamKerja == null)
    throw badReq("Field wajib: jamKerja (atau isi hourStart-hourEnd)");

  const jamInt = parseJamToInt(jamKerja);
  const docDateOnly = toDateOnly(body.tglProduksi);

  // ===============================
  // 1) Validasi + normalisasi ctx (audit)
  // ===============================
  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim(); // boleh kosong, applyAuditContext akan fallback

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
    await assertNotDiscontinued(tx, "washing", body.outputJenisId);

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
      action: "create WashingProduksi",
      useLock: true,
    });

    // =====================================================
    // 4) Precondition: satu mesin tidak boleh punya produksi washing
    // aktif lebih dari satu pada saat create.
    // =====================================================
    await assertNoIncompleteProduksiForMesin(tx, body.idMesin);

    // =====================================================
    // 5) Generate NoProduksi
    // =====================================================
    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.WashingProduksi_h",
        columnName: "NoProduksi",
        prefix: "C.",
        width: 10,
      });

    let noProduksi = await gen();

    // optional double-check (lebih bagus kalau kolom ada UNIQUE)
    const exist = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      noProduksi,
    ).query(`
        SELECT 1
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi
      `);

    if (exist.recordset.length > 0) {
      const retry = await gen();
      const exist2 = await new sql.Request(tx).input(
        "NoProduksi",
        sql.VarChar(50),
        retry,
      ).query(`
          SELECT 1
          FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
          WHERE NoProduksi = @NoProduksi
        `);

      if (exist2.recordset.length > 0) {
        throw conflict("Gagal generate NoProduksi unik, coba lagi.");
      }
      noProduksi = retry;
    }

    // =====================================================
    // 6) Insert header (FIX: OUTPUT ... INTO @out)
    // =====================================================
    const rqIns = new sql.Request(tx);
    rqIns
      .input("NoProduksi", sql.VarChar(50), noProduksi)
      .input("TglProduksi", sql.Date, docDateOnly)
      .input("IdMesin", sql.Int, body.idMesin)
      .input("IdOperator", sql.Int, primaryOperatorId)
      .input("OutputJenisId", sql.Int, body.outputJenisId ?? null)
      .input("JamKerja", sql.Int, jamInt)
      .input("Shift", sql.Int, body.shift)
      .input("CreateBy", sql.VarChar(100), body.createBy) // controller overwrite dari token
      .input("CheckBy1", sql.VarChar(100), body.checkBy1 ?? null)
      .input("CheckBy2", sql.VarChar(100), body.checkBy2 ?? null)
      .input("ApproveBy", sql.VarChar(100), body.approveBy ?? null)
      .input("JmlhAnggota", sql.Int, body.jmlhAnggota ?? null)
      .input("Hadir", sql.Int, body.hadir ?? null)
      .input("HourMeter", sql.Decimal(18, 2), body.hourMeter ?? null)
      .input("IsBlower", sql.Bit, body.isBlower ?? null)
      .input("IdRegu", sql.Int, body.idRegu ?? null)
      // kirim string, biar SQL yang CAST ke time(7)
      .input("HourStart", sql.VarChar(20), body.hourStart ?? null)
      .input("HourEnd", sql.VarChar(20), body.hourEnd ?? null);

    const insertSql = `
      DECLARE @out TABLE (
        NoProduksi   varchar(50),
        TglProduksi  date,
        IdMesin      int,
        IdOperator   int,
        OutputJenisId int,
        JamKerja     int,
        Shift        int,
        CreateBy     varchar(100),
        CheckBy1     varchar(100),
        CheckBy2     varchar(100),
        ApproveBy    varchar(100),
        JmlhAnggota  int,
        Hadir        int,
        HourMeter    decimal(18,2),
        IsBlower     bit,
        HourStart    time(7),
        HourEnd      time(7),
        IdRegu       int
      );

      INSERT INTO dbo.WashingProduksi_h (
        NoProduksi,
        TglProduksi,
        IdMesin,
        IdOperator,
        OutputJenisId,
        JamKerja,
        Shift,
        CreateBy,
        CheckBy1,
        CheckBy2,
        ApproveBy,
        JmlhAnggota,
        Hadir,
        HourMeter,
        IsBlower,
        HourStart,
        HourEnd,
        IdRegu
      )
      OUTPUT
        INSERTED.NoProduksi,
        INSERTED.TglProduksi,
        INSERTED.IdMesin,
        INSERTED.IdOperator,
        INSERTED.OutputJenisId,
        INSERTED.JamKerja,
        INSERTED.Shift,
        INSERTED.CreateBy,
        INSERTED.CheckBy1,
        INSERTED.CheckBy2,
        INSERTED.ApproveBy,
        INSERTED.JmlhAnggota,
        INSERTED.Hadir,
        INSERTED.HourMeter,
        INSERTED.IsBlower,
        INSERTED.HourStart,
        INSERTED.HourEnd,
        INSERTED.IdRegu
      INTO @out
      VALUES (
        @NoProduksi,
        @TglProduksi,
        @IdMesin,
        @IdOperator,
        @OutputJenisId,
        @JamKerja,
        @Shift,
        @CreateBy,
        @CheckBy1,
        @CheckBy2,
        @ApproveBy,
        @JmlhAnggota,
        @Hadir,
        @HourMeter,
        @IsBlower,
        CASE WHEN @HourStart IS NULL OR LTRIM(RTRIM(@HourStart)) = '' THEN NULL ELSE CAST(@HourStart AS time(7)) END,
        CASE WHEN @HourEnd   IS NULL OR LTRIM(RTRIM(@HourEnd))   = '' THEN NULL ELSE CAST(@HourEnd   AS time(7)) END,
        @IdRegu
      );

      SELECT * FROM @out;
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
        INSERT INTO dbo.WashingProduksiOperator_d (NoProduksi, IdOperator)
        VALUES ${opValues.join(", ")};
      `);
    }

    await tx.commit();

    return {
      header: {
        ...(insRes.recordset?.[0] || {}),
        IdOperators: operatorIds,
      },
      audit, // optional debug / tracing
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * Update Washing Production Header
 *
 * Features:
 * - Dynamic SET clause (hanya update field yang dikirim)
 * - SERIALIZABLE transaction untuk data consistency
 * - Auto-sync DateUsage untuk semua input labels saat TglProduksi berubah
 *
 * DateUsage sync untuk:
 * - Bahan Baku (Full + Partial)
 * - Washing (Full only - NO PARTIAL)
 * - Gilingan (Full + Partial)
 *
 * PERBEDAAN dengan Broker:
 * - Field: JamKerja (bukan Jam)
 * - Tidak ada UpdateBy field (pakai CreateBy untuk tracking)
 *
 * @param {string} noProduksi - Nomor produksi (PK)
 * @param {object} payload - Fields to update (partial)
 * @returns {object} { header: updatedRecord }
 */

async function updateWashingProduksi(noProduksi, payload, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  // Guard: jenis output header tidak boleh diubah bila produksi sudah
  // memiliki data input atau output.
  await assertOutputJenisChangeAllowed({
    noProduksi: noProduksi,
    newOutputJenisId: payload?.outputJenisId,
    headerTable: "WashingProduksi_h",
    headerPk: "NoProduksi",
    outputTables: ["WashingProduksiOutput"],
    outputPk: "NoProduksi",
    fetchInputs,
  });

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // Barang discontinue tidak boleh dipakai sebagai jenis output baru
    await assertLabelEditAllowed(tx, "washing", {
      headerTable: "WashingProduksi_h",
      keyCol: "NoProduksi",
      key: noProduksi,
      itemCol: "OutputJenisId",
      newItemId: payload?.outputJenisId,
    });

    // =====================================================
    // 0) Set SESSION_CONTEXT untuk trigger audit (1x di awal tx)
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
    // 1) AMBIL docDateOnly DARI CONFIG (LOCK HEADER ROW)
    // -------------------------------------------------------
    const { docDateOnly: oldDocDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "washingProduksi", // pastikan sesuai config tutup-transaksi
      codeValue: noProduksi,
      runner: tx,
      useLock: true,
      throwIfNotFound: true,
    });

    // -------------------------------------------------------
    // 2) Jika user mengubah tanggal, hitung tanggal barunya (date-only)
    // -------------------------------------------------------
    const isChangingDate = payload?.tglProduksi !== undefined;
    let newDocDateOnly = null;

    if (isChangingDate) {
      if (!payload.tglProduksi) throw badReq("tglProduksi tidak boleh kosong");
      newDocDateOnly = resolveEffectiveDateForCreate(payload.tglProduksi);
    }

    // -------------------------------------------------------
    // 3) GUARD TUTUP TRANSAKSI
    // -------------------------------------------------------
    await assertNotLocked({
      date: oldDocDateOnly,
      runner: tx,
      action: "update WashingProduksi (current date)",
      useLock: true,
    });

    if (isChangingDate) {
      await assertNotLocked({
        date: newDocDateOnly,
        runner: tx,
        action: "update WashingProduksi (new date)",
        useLock: true,
      });
    }

    // -------------------------------------------------------
    // 4) BUILD SET DINAMIS
    // -------------------------------------------------------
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

    if (payload.jamKerja !== undefined) {
      const jamInt =
        payload.jamKerja === null ? null : parseJamToInt(payload.jamKerja);
      sets.push("JamKerja = @JamKerja");
      rqUpd.input("JamKerja", sql.Int, jamInt);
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

    if (payload.isBlower !== undefined) {
      sets.push("IsBlower = @IsBlower");
      rqUpd.input("IsBlower", sql.Bit, payload.isBlower ?? null);
    }

    // hourStart / hourEnd (lebih aman kalau null / kosong)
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

    rqUpd.input("NoProduksi", sql.VarChar(50), noProduksi);

    // -------------------------------------------------------
    // 5) UPDATE + RETURN row (FIX: OUTPUT ... INTO @out)
    // -------------------------------------------------------
    const updateSql = `
      DECLARE @out TABLE (
        NoProduksi   varchar(50),
        TglProduksi  date,
        IdMesin      int,
        IdOperator   int,
        JamKerja     int,
        Shift        int,
        CreateBy     varchar(100),
        CheckBy1     varchar(100),
        CheckBy2     varchar(100),
        ApproveBy    varchar(100),
        JmlhAnggota  int,
        Hadir        int,
        HourMeter    decimal(18,2),
        IsBlower     bit,
        HourStart    time(7),
        HourEnd      time(7)
      );

      UPDATE dbo.WashingProduksi_h
      SET ${sets.join(", ")}
      OUTPUT
        INSERTED.NoProduksi,
        INSERTED.TglProduksi,
        INSERTED.IdMesin,
        INSERTED.IdOperator,
        INSERTED.JamKerja,
        INSERTED.Shift,
        INSERTED.CreateBy,
        INSERTED.CheckBy1,
        INSERTED.CheckBy2,
        INSERTED.ApproveBy,
        INSERTED.JmlhAnggota,
        INSERTED.Hadir,
        INSERTED.HourMeter,
        INSERTED.IsBlower,
        INSERTED.HourStart,
        INSERTED.HourEnd
      INTO @out
      WHERE NoProduksi = @NoProduksi;

      SELECT * FROM @out;
    `;

    const updRes = await rqUpd.query(updateSql);
    const updatedHeader = updRes.recordset?.[0] || null;

    if (!updatedHeader)
      throw notFound(`NoProduksi tidak ditemukan: ${noProduksi}`);

    // -------------------------------------------------------
    // 6) Jika TglProduksi berubah → (optional) sinkron DateUsage
    //    pakai tanggal hasil DB agar konsisten
    // -------------------------------------------------------
    if (isChangingDate) {
      const usageDate = resolveEffectiveDateForCreate(
        updatedHeader.TglProduksi,
      );

      const rqUsage = new sql.Request(tx);
      rqUsage
        .input("NoProduksi", sql.VarChar(50), noProduksi)
        .input("TglProduksi", sql.Date, usageDate);

      const sqlUpdateUsage = `
        -------------------------------------------------------
        -- BAHAN BAKU (FULL + PARTIAL)  [sesuaikan mapping tabelmu]
        -------------------------------------------------------
        UPDATE bb
        SET bb.DateUsage = @TglProduksi
        FROM dbo.BahanBaku_d AS bb
        WHERE bb.DateUsage IS NOT NULL
          AND (
            EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInput AS map
              WHERE map.NoProduksi   = @NoProduksi
                AND map.NoBahanBaku  = bb.NoBahanBaku
                AND ISNULL(map.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND map.NoSak        = bb.NoSak
            )
            OR
            EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputBBPartial AS mp
              JOIN dbo.BahanBakuPartial AS bp
                ON bp.NoBBPartial = mp.NoBBPartial
              WHERE mp.NoProduksi   = @NoProduksi
                AND bp.NoBahanBaku  = bb.NoBahanBaku
                AND ISNULL(bp.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND bp.NoSak        = bb.NoSak
            )
          );

        -------------------------------------------------------
        -- (CONTOH) WASHING (kalau WashingProduksi juga consume Washing_d)
        -------------------------------------------------------
        UPDATE w
        SET w.DateUsage = @TglProduksi
        FROM dbo.Washing_d AS w
        WHERE w.DateUsage IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM dbo.WashingProduksiInputWashing AS map
            WHERE map.NoProduksi = @NoProduksi
              AND map.NoWashing  = w.NoWashing
              AND map.NoSak      = w.NoSak
          );

        -------------------------------------------------------
        -- (CONTOH) GILINGAN (FULL + PARTIAL)
        -------------------------------------------------------
        UPDATE g
        SET g.DateUsage = @TglProduksi
        FROM dbo.Gilingan AS g
        WHERE g.DateUsage IS NOT NULL
          AND (
            EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputGilingan AS map
              WHERE map.NoProduksi = @NoProduksi
                AND map.NoGilingan = g.NoGilingan
            )
            OR
            EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputGilinganPartial AS mp
              JOIN dbo.GilinganPartial AS gp
                ON gp.NoGilinganPartial = mp.NoGilinganPartial
              WHERE mp.NoProduksi = @NoProduksi
                AND gp.NoGilingan = g.NoGilingan
            )
          );
      `;

      await rqUsage.query(sqlUpdateUsage);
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

/**
 * Delete washing production header + inputs + reset DateUsage
 * @param {string} noProduksi
 */
async function deleteWashingProduksi(noProduksi, ctx) {
  if (!noProduksi) throw badReq("noProduksi wajib");

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    // =====================================================
    // 0) Set SESSION_CONTEXT untuk trigger audit (1x di awal tx)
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
    // 1) AMBIL docDateOnly DARI CONFIG (LOCK HEADER ROW)
    // -------------------------------------------------------
    const { docDateOnly } = await loadDocDateOnlyFromConfig({
      entityKey: "washingProduksi", // pastikan sesuai config tutup-transaksi
      codeValue: noProduksi,
      runner: tx,
      useLock: true, // DELETE = write action
      throwIfNotFound: true,
    });

    // -------------------------------------------------------
    // 2) GUARD TUTUP TRANSAKSI (DELETE = WRITE)
    // -------------------------------------------------------
    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "delete WashingProduksi",
      useLock: true,
    });

    // -------------------------------------------------------
    // 3) CEK DULU: SUDAH PUNYA OUTPUT ATAU BELUM
    // -------------------------------------------------------
    const rqCheck = new sql.Request(tx);
    const outCheck = await rqCheck.input(
      "NoProduksi",
      sql.VarChar(50),
      noProduksi,
    ).query(`
        SELECT COUNT(*) AS CntOutput
        FROM dbo.WashingProduksiOutput
        WHERE NoProduksi = @NoProduksi;
      `);

    const row = outCheck.recordset?.[0] || { CntOutput: 0 };
    const hasOutput = (row.CntOutput || 0) > 0;

    if (hasOutput) {
      throw badReq(
        "Tidak dapat menghapus Nomor Produksi ini karena memiliki data output.",
      );
    }

    // -------------------------------------------------------
    // 4) DELETE INPUT + PARTIAL + RESET DATEUSAGE + DELETE HEADER (OUTPUT INTO)
    // -------------------------------------------------------
    const req = new sql.Request(tx);
    req.input("NoProduksi", sql.VarChar(50), noProduksi);

    const sqlDelete = `
      ---------------------------------------------------------
      -- TABLE VARIABLE UNTUK MENYIMPAN KEY YANG TERDAMPAK
      ---------------------------------------------------------
      DECLARE @BBKeys TABLE (
        NoBahanBaku varchar(50),
        NoPallet    varchar(50),
        NoSak       varchar(50)
      );

      DECLARE @WashingKeys TABLE ( NoWashing varchar(50) );

      DECLARE @GilinganKeys TABLE ( NoGilingan varchar(50) );

      ---------------------------------------------------------
      -- OUT TABLE: RETURN HEADER YANG TERHAPUS
      ---------------------------------------------------------
      DECLARE @outHeader TABLE (
        NoProduksi   varchar(50),
        TglProduksi  date,
        IdMesin      int,
        IdOperator   int,
        JamKerja     int,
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
      -- 0. PASTIKAN HEADER ADA (kalau tidak, stop cepat)
      ---------------------------------------------------------
      IF NOT EXISTS (SELECT 1 FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK) WHERE NoProduksi = @NoProduksi)
      BEGIN
        SELECT * FROM @outHeader;
        RETURN;
      END

      ---------------------------------------------------------
      -- 1. BAHAN BAKU (FULL + PARTIAL)
      --    NOTE: sesuaikan nama mapping FULL BB kamu:
      --          (a) WashingProduksiInput  <-- rekomendasi
      --          (b) atau WashingProduksiInput (punya kolom NoBahanBaku/NoPallet/NoSak)
      ---------------------------------------------------------
      INSERT INTO @BBKeys (NoBahanBaku, NoPallet, NoSak)
      SELECT DISTINCT bb.NoBahanBaku, bb.NoPallet, bb.NoSak
      FROM dbo.BahanBaku_d AS bb
      WHERE EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInput AS map
              WHERE map.NoProduksi   = @NoProduksi
                AND map.NoBahanBaku  = bb.NoBahanBaku
                AND ISNULL(map.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND map.NoSak        = bb.NoSak
          )
         OR EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputBBPartial AS mp
              JOIN dbo.BahanBakuPartial AS bp
                ON bp.NoBBPartial = mp.NoBBPartial
              WHERE mp.NoProduksi   = @NoProduksi
                AND bp.NoBahanBaku  = bb.NoBahanBaku
                AND ISNULL(bp.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND bp.NoSak        = bb.NoSak
          );

      DELETE bp
      FROM dbo.BahanBakuPartial AS bp
      JOIN dbo.WashingProduksiInputBBPartial AS mp
        ON mp.NoBBPartial = bp.NoBBPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE FROM dbo.WashingProduksiInputBBPartial
      WHERE NoProduksi = @NoProduksi;

      DELETE FROM dbo.WashingProduksiInput
      WHERE NoProduksi = @NoProduksi;

      UPDATE bb
      SET bb.DateUsage = NULL,
          bb.IsPartial = CASE
            WHEN EXISTS (
              SELECT 1
              FROM dbo.BahanBakuPartial AS bp
              WHERE bp.NoBahanBaku = bb.NoBahanBaku
                AND ISNULL(bp.NoPallet,'') = ISNULL(bb.NoPallet,'')
                AND bp.NoSak = bb.NoSak
            ) THEN 1 ELSE 0 END
      FROM dbo.BahanBaku_d AS bb
      JOIN @BBKeys AS k
        ON k.NoBahanBaku = bb.NoBahanBaku
       AND ISNULL(k.NoPallet,'') = ISNULL(bb.NoPallet,'')
       AND k.NoSak = bb.NoSak;

      ---------------------------------------------------------
      -- 2. WASHING (FULL ONLY)
      ---------------------------------------------------------
      INSERT INTO @WashingKeys (NoWashing)
      SELECT DISTINCT map.NoWashing
      FROM dbo.WashingProduksiInputWashing AS map
      WHERE map.NoProduksi = @NoProduksi;

      UPDATE w
      SET w.DateUsage = NULL
      FROM dbo.Washing_d AS w
      JOIN @WashingKeys AS k
        ON k.NoWashing = w.NoWashing;

      DELETE FROM dbo.WashingProduksiInputWashing
      WHERE NoProduksi = @NoProduksi;

      ---------------------------------------------------------
      -- 3. GILINGAN (FULL + PARTIAL)
      ---------------------------------------------------------
      INSERT INTO @GilinganKeys (NoGilingan)
      SELECT DISTINCT g.NoGilingan
      FROM dbo.Gilingan AS g
      WHERE EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputGilingan AS map
              WHERE map.NoProduksi = @NoProduksi
                AND map.NoGilingan = g.NoGilingan
          )
         OR EXISTS (
              SELECT 1
              FROM dbo.WashingProduksiInputGilinganPartial AS mp
              JOIN dbo.GilinganPartial AS gp
                ON gp.NoGilinganPartial = mp.NoGilinganPartial
              WHERE mp.NoProduksi = @NoProduksi
                AND gp.NoGilingan = g.NoGilingan
          );

      DELETE gp
      FROM dbo.GilinganPartial AS gp
      JOIN dbo.WashingProduksiInputGilinganPartial AS mp
        ON mp.NoGilinganPartial = gp.NoGilinganPartial
      WHERE mp.NoProduksi = @NoProduksi;

      DELETE FROM dbo.WashingProduksiInputGilinganPartial
      WHERE NoProduksi = @NoProduksi;

      DELETE FROM dbo.WashingProduksiInputGilingan
      WHERE NoProduksi = @NoProduksi;

      UPDATE g
      SET g.DateUsage = NULL,
          g.IsPartial = CASE
            WHEN EXISTS (SELECT 1 FROM dbo.GilinganPartial gp WHERE gp.NoGilingan = g.NoGilingan)
            THEN 1 ELSE 0 END
      FROM dbo.Gilingan AS g
      JOIN @GilinganKeys AS k ON k.NoGilingan = g.NoGilingan;

      ---------------------------------------------------------
      -- 4. TERAKHIR: HAPUS HEADER (OUTPUT INTO) + RETURN
      ---------------------------------------------------------
      DELETE FROM dbo.WashingProduksi_h
      OUTPUT
        DELETED.NoProduksi,
        DELETED.TglProduksi,
        DELETED.IdMesin,
        DELETED.IdOperator,
        DELETED.JamKerja,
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

    const delRes = await req.query(sqlDelete);
    const deletedHeader = delRes.recordset?.[0] || null;

    if (!deletedHeader)
      throw notFound(`NoProduksi tidak ditemukan: ${noProduksi}`);

    await tx.commit();
    return { success: true, header: deletedHeader };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

/**
 * Hitung total input & output (kg) produksi washing, lalu simpan saldo bila
 * input > output (sisa input). Dipanggil di dalam transaksi complete. Mengembalikan
 * { totalInput, totalOutput, beratSaldo } (beratSaldo = 0 bila tidak ada saldo).
 */
async function upsertSaldoTx(tx, no) {
  // Total input per jenis (semua sumber), dan total output.
  const res = await new sql.Request(tx).input("no", sql.VarChar(50), no).query(`
    SELECT Kategori, ISNULL(IdJenis, 0) AS IdJenis,
           ISNULL(MAX(NamaJenis), 'Tanpa Jenis') AS NamaJenis,
           SUM(ISNULL(Berat, 0)) AS Berat
    FROM (
      SELECT 'washing' AS Kategori, wh.IdJenisPlastik AS IdJenis, m.Nama AS NamaJenis, wd.Berat AS Berat
      FROM dbo.WashingProduksiInputWashing iw
      JOIN dbo.Washing_d wd ON wd.NoWashing = iw.NoWashing AND wd.NoSak = iw.NoSak
      LEFT JOIN dbo.Washing_h wh ON wh.NoWashing = iw.NoWashing
      LEFT JOIN dbo.MstWashing m ON m.IdWashing = wh.IdJenisPlastik
      WHERE iw.NoProduksi = @no

      UNION ALL
      SELECT 'bb', ph.IdJenisPlastik, m.Nama, ISNULL(bb.BeratAct, bb.Berat)
      FROM dbo.WashingProduksiInput ibb
      JOIN dbo.BahanBaku_d bb
        ON bb.NoBahanBaku = ibb.NoBahanBaku AND bb.NoPallet = ibb.NoPallet AND bb.NoSak = ibb.NoSak
      LEFT JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = ibb.NoBahanBaku AND ph.NoPallet = ibb.NoPallet
      LEFT JOIN dbo.MstBahanBaku m ON m.IdBB = ph.IdJenisPlastik
      WHERE ibb.NoProduksi = @no

      UNION ALL
      SELECT 'bb', ph.IdJenisPlastik, m.Nama, pd.Berat
      FROM dbo.WashingProduksiInputBBPartial pm
      JOIN dbo.BahanBakuPartial pd ON pd.NoBBPartial = pm.NoBBPartial
      LEFT JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = pd.NoBahanBaku AND ph.NoPallet = pd.NoPallet
      LEFT JOIN dbo.MstBahanBaku m ON m.IdBB = ph.IdJenisPlastik
      WHERE pm.NoProduksi = @no

      UNION ALL
      SELECT 'gilingan', g.IdGilingan, m.NamaGilingan, g.Berat
      FROM dbo.WashingProduksiInputGilingan ig
      JOIN dbo.Gilingan g ON g.NoGilingan = ig.NoGilingan
      LEFT JOIN dbo.MstGilingan m ON m.IdGilingan = g.IdGilingan
      WHERE ig.NoProduksi = @no

      UNION ALL
      SELECT 'gilingan', g.IdGilingan, m.NamaGilingan, gd.Berat
      FROM dbo.WashingProduksiInputGilinganPartial gm
      JOIN dbo.GilinganPartial gd ON gd.NoGilinganPartial = gm.NoGilinganPartial
      LEFT JOIN dbo.Gilingan g ON g.NoGilingan = gd.NoGilingan
      LEFT JOIN dbo.MstGilingan m ON m.IdGilingan = g.IdGilingan
      WHERE gm.NoProduksi = @no
    ) x
    GROUP BY Kategori, ISNULL(IdJenis, 0)
    ORDER BY Berat DESC;

    SELECT ISNULL(SUM(d.Berat), 0) AS TotalOutput
    FROM dbo.WashingProduksiOutput o
    JOIN dbo.Washing_d d ON d.NoWashing = o.NoWashing AND d.NoSak = o.NoSak
    WHERE o.NoProduksi = @no;
  `);

  const round3 = (n) => Math.round(n * 1000) / 1000;
  const jenis = res.recordsets?.[0] || [];
  const totalInput = round3(jenis.reduce((a, r) => a + Number(r.Berat || 0), 0));
  const totalOutput = Number(res.recordsets?.[1]?.[0]?.TotalOutput ?? 0);
  const selisih = round3(totalInput - totalOutput);

  // Bersihkan snapshot lama (mis. complete ulang), lalu buat baru bila ada saldo.
  await new sql.Request(tx).input("no", sql.VarChar(50), no).query(`
    DELETE FROM dbo.WashingSaldo WHERE NoProduksi = @no;
  `);

  if (selisih <= 0) {
    return { totalInput, totalOutput, beratSaldo: 0 };
  }

  // Saldo dibagi proporsional per jenis input; sisa pembulatan masuk jenis terakhir.
  let terbagi = 0;
  for (let i = 0; i < jenis.length; i++) {
    const r = jenis[i];
    const porsi =
      i === jenis.length - 1
        ? round3(selisih - terbagi)
        : round3((selisih * Number(r.Berat || 0)) / totalInput);
    terbagi = round3(terbagi + porsi);
    if (porsi <= 0) continue;

    await new sql.Request(tx)
      .input("no", sql.VarChar(50), no)
      .input("kat", sql.VarChar(20), r.Kategori)
      .input("idJenis", sql.Int, r.IdJenis)
      .input("nama", sql.NVarChar(200), r.NamaJenis)
      .input("ti", sql.Decimal(18, 3), totalInput)
      .input("to", sql.Decimal(18, 3), totalOutput)
      .input("saldo", sql.Decimal(18, 3), porsi).query(`
        INSERT INTO dbo.WashingSaldo
          (NoProduksi, Tanggal, IdMesin, Kategori, IdJenis, NamaJenis, TotalInput, TotalOutput, BeratSaldo)
        SELECT h.NoProduksi, CAST(h.TglProduksi AS date), h.IdMesin, @kat, @idJenis, @nama, @ti, @to, @saldo
        FROM dbo.WashingProduksi_h h
        WHERE h.NoProduksi = @no;
      `);
  }

  return { totalInput, totalOutput, beratSaldo: selisih };
}

async function completeWashingProduksi(noProduksi, ctx) {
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
        SELECT TOP 1 h.NoProduksi, h.IsComplete, h.TglProduksi, mw.Nama AS OutputJenisNama
        FROM dbo.WashingProduksi_h h WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN dbo.MstWashing mw WITH (NOLOCK) ON mw.IdWashing = h.OutputJenisId
        WHERE h.NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    const row = checkRes.recordset[0];
    if (row.IsComplete) {
      throw conflict(`Produksi ${no} sudah complete.`);
    }

    await new sql.Request(tx).input("NoProduksi", sql.VarChar(50), no).query(`
        UPDATE dbo.WashingProduksi_h
        SET IsComplete = 1
        WHERE NoProduksi = @NoProduksi;
      `);

    // Hitung saldo: sisa input (input - output) > 0 disimpan sebagai saldo untuk Proses Tenggelam.
    const saldo = await upsertSaldoTx(tx, no);

    await tx.commit();

    const completedAt = new Date().toISOString();

    try {
      const io = getIo();
      if (io) {
        io.emit("production_need_verification", {
          jenisProduksi: "washing",
          noProduksi: no,
          tglProduksi: row.TglProduksi,
          outputJenisNama: row.OutputJenisNama ?? null,
          completedBy: actorUsername,
          completedAt,
        });
      }
    } catch (emitErr) {
      console.error("[washing.completeWashingProduksi] emit failed", emitErr);
    }

    return {
      noProduksi: no,
      isComplete: true,
      status: "complete",
      saldo,
    };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

/**
 * Buka kunci produksi: IsComplete 1 -> 0 sehingga produksi bisa diubah lagi.
 * Kebalikan dari completeWashingProduksi.
 */
async function uncompleteWashingProduksi(noProduksi, ctx) {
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
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    if (!checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} belum complete.`);
    }

    // Saldo yang sudah dipakai Tenggelam tidak boleh hilang; kalau belum dipakai, hapus.
    const usedRes = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      no,
    ).query(`
        -- Jenis yang saldonya sudah terpakai dan tidak cukup lagi bila saldo produksi ini dihapus.
        SELECT COUNT(1) AS Cnt
        FROM dbo.WashingSaldo s WITH (UPDLOCK, HOLDLOCK)
        CROSS APPLY (
          SELECT ISNULL(SUM(Berat), 0) AS Terpakai
          FROM dbo.TenggelamProduksiInputSaldo WITH (UPDLOCK, HOLDLOCK)
          WHERE Kategori = s.Kategori AND IdJenis = s.IdJenis
        ) u
        CROSS APPLY (
          SELECT ISNULL(SUM(BeratSaldo), 0) AS SaldoLain
          FROM dbo.WashingSaldo
          WHERE Kategori = s.Kategori AND IdJenis = s.IdJenis AND NoProduksi <> s.NoProduksi
        ) l
        WHERE s.NoProduksi = @NoProduksi AND u.Terpakai > 0 AND u.Terpakai > l.SaldoLain;
      `);
    if ((usedRes.recordset?.[0]?.Cnt ?? 0) > 0) {
      throw conflict(
        `Produksi ${no} tidak bisa dibuka kuncinya: saldo sudah dipakai di Proses Tenggelam.`,
      );
    }

    await new sql.Request(tx).input("NoProduksi", sql.VarChar(50), no).query(`
        DELETE FROM dbo.WashingSaldo WHERE NoProduksi = @NoProduksi;
        UPDATE dbo.WashingProduksi_h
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

async function verifyWashingProduksi(noProduksi, ctx, note) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();
  const verifyNote = String(note || "").trim() || null;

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
        SELECT TOP 1 NoProduksi, IsComplete, VerifiedAt
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    if (!checkRes.recordset[0].IsComplete) {
      throw conflict(`Produksi ${no} belum complete, tidak bisa diverifikasi.`);
    }

    if (checkRes.recordset[0].VerifiedAt) {
      throw conflict(`Produksi ${no} sudah diverifikasi.`);
    }

    await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .input("ActorId", sql.Int, Math.trunc(actorIdNum))
      .input("Note", sql.NVarChar(500), verifyNote).query(`
        UPDATE dbo.WashingProduksi_h
        SET VerifiedBy = @ActorId,
            VerifiedAt = SYSUTCDATETIME(),
            VerifiedNote = @Note
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();

    return {
      noProduksi: no,
      verified: true,
      verifiedBy: Math.trunc(actorIdNum),
      verifiedNote: verifyNote,
    };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

async function unverifyWashingProduksi(noProduksi, ctx, note) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();
  const unverifyNote = String(note || "").trim() || null;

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
        SELECT TOP 1 NoProduksi, VerifiedAt
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    }

    if (!checkRes.recordset[0].VerifiedAt) {
      throw conflict(`Produksi ${no} belum diverifikasi.`);
    }

    await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .input("Note", sql.NVarChar(500), unverifyNote).query(`
        UPDATE dbo.WashingProduksi_h
        SET VerifiedBy = NULL,
            VerifiedAt = NULL,
            VerifiedNote = @Note
        WHERE NoProduksi = @NoProduksi;
      `);

    await tx.commit();

    return {
      noProduksi: no,
      verified: false,
      verifiedNote: unverifyNote,
    };
  } catch (error) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw error;
  }
}

/**
 * Ambil semua input untuk produksi Washing:
 * - Washing (full)
 * - Bahan Baku (full)
 * - Gilingan (full)
 * - Bahan Baku Partial
 * - Gilingan Partial
 */
async function queryRawInputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    /* ===================== [1] MAIN INPUTS (UNION) ===================== */
    SELECT 
      'washing' AS Src,
      iw.NoProduksi,
      iw.NoWashing AS Ref1,
      iw.NoSak     AS Ref2,
      CAST(NULL AS varchar(50)) AS Ref3,
      wd.Berat AS Berat,
      CAST(NULL AS decimal(18,3)) AS BeratAct,
      CAST(NULL AS bit) AS IsPartial,
      wh.IdJenisPlastik AS IdJenis,
      jp.Nama          AS NamaJenis
    FROM dbo.WashingProduksiInputWashing iw WITH (NOLOCK)
    LEFT JOIN dbo.Washing_d wd         WITH (NOLOCK)
      ON wd.NoWashing = iw.NoWashing AND wd.NoSak = iw.NoSak
    LEFT JOIN dbo.Washing_h wh         WITH (NOLOCK)
      ON wh.NoWashing = iw.NoWashing
    LEFT JOIN dbo.MstWashing jp   WITH (NOLOCK)
      ON jp.IdWashing = wh.IdJenisPlastik
    WHERE iw.NoProduksi = @no

    UNION ALL
    SELECT
      'bb' AS Src,
      ibb.NoProduksi,
      ibb.NoBahanBaku AS Ref1,
      ibb.NoPallet    AS Ref2,
      ibb.NoSak       AS Ref3,
      bb.Berat    AS Berat,
      bb.BeratAct AS BeratAct,
      bb.IsPartial AS IsPartial,
      bbh.IdJenisPlastik AS IdJenis,
      mbb.Nama           AS NamaJenis
    FROM dbo.WashingProduksiInput ibb WITH (NOLOCK)
    LEFT JOIN dbo.BahanBaku_d bb            WITH (NOLOCK)
      ON bb.NoBahanBaku = ibb.NoBahanBaku
     AND bb.NoPallet    = ibb.NoPallet
     AND bb.NoSak       = ibb.NoSak
    LEFT JOIN dbo.BahanBakuPallet_h bbh     WITH (NOLOCK)
      ON bbh.NoBahanBaku = ibb.NoBahanBaku
     AND bbh.NoPallet    = ibb.NoPallet
    LEFT JOIN dbo.MstBahanBaku mbb          WITH (NOLOCK)
      ON mbb.IdBB = bbh.IdJenisPlastik
    WHERE ibb.NoProduksi = @no

    UNION ALL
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
    FROM dbo.WashingProduksiInputGilingan ig WITH (NOLOCK)
    LEFT JOIN dbo.Gilingan g        WITH (NOLOCK)
      ON g.NoGilingan = ig.NoGilingan
    LEFT JOIN dbo.MstGilingan mg    WITH (NOLOCK)
      ON mg.IdGilingan = g.IdGilingan
    WHERE ig.NoProduksi = @no

    ORDER BY Ref1 DESC, Ref2 ASC;


    /* =========== [2] PARTIALS (BB & GILINGAN) =========== */

    /* BB partial → jenis plastik dari header pallet */
    SELECT
      pmap.NoBBPartial,
      pdet.NoBahanBaku,
      pdet.NoPallet,
      pdet.NoSak,
      pdet.Berat,
      bbh.IdJenisPlastik AS IdJenis,
      mbb.Nama           AS NamaJenis
    FROM dbo.WashingProduksiInputBBPartial pmap WITH (NOLOCK)
    LEFT JOIN dbo.BahanBakuPartial pdet WITH (NOLOCK)
      ON pdet.NoBBPartial = pmap.NoBBPartial
    LEFT JOIN dbo.BahanBakuPallet_h bbh WITH (NOLOCK)
      ON bbh.NoBahanBaku = pdet.NoBahanBaku
     AND bbh.NoPallet    = pdet.NoPallet
    LEFT JOIN dbo.MstBahanBaku mbb WITH (NOLOCK)
      ON mbb.IdBB = bbh.IdJenisPlastik
    WHERE pmap.NoProduksi = @no
    ORDER BY pmap.NoBBPartial DESC;

    /* Gilingan partial → jenis gilingan */
    SELECT
      gmap.NoGilinganPartial,
      gdet.NoGilingan,
      gdet.Berat,
      gh.IdGilingan    AS IdJenis,
      mg.NamaGilingan  AS NamaJenis
    FROM dbo.WashingProduksiInputGilinganPartial gmap WITH (NOLOCK)
    LEFT JOIN dbo.GilinganPartial gdet WITH (NOLOCK)
      ON gdet.NoGilinganPartial = gmap.NoGilinganPartial
    LEFT JOIN dbo.Gilingan gh      WITH (NOLOCK)
      ON gh.NoGilingan = gdet.NoGilingan
    LEFT JOIN dbo.MstGilingan mg   WITH (NOLOCK)
      ON mg.IdGilingan = gh.IdGilingan
    WHERE gmap.NoProduksi = @no
    ORDER BY gmap.NoGilinganPartial DESC;
  `;

  const rs = await req.query(q);

  return {
    mainRows: rs.recordsets?.[0] || [],
    bbPart: rs.recordsets?.[1] || [],
    gilPart: rs.recordsets?.[2] || [],
  };
}

async function fetchInputs(noProduksi) {
  const { mainRows, bbPart, gilPart } = await queryRawInputs(noProduksi);

  const out = {
    washing: [],
    bb: [],
    gilingan: [],
    summary: { washing: 0, bb: 0, gilingan: 0 },
  };

  // ===================== MAIN ROWS =====================
  for (const r of mainRows) {
    const base = {
      berat: r.Berat ?? null,
      beratAct: r.BeratAct ?? null,
      isPartial: r.IsPartial ?? null,
      idJenis: r.IdJenis ?? null,
      namaJenis: r.NamaJenis ?? null,
    };

    switch (r.Src) {
      case "washing":
        out.washing.push({
          noWashing: r.Ref1,
          noSak: r.Ref2,
          ...base,
        });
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
        out.gilingan.push({
          noGilingan: r.Ref1,
          ...base,
        });
        break;
    }
  }

  // ===================== PARTIAL BB =====================
  for (const p of bbPart) {
    out.bb.push({
      noBBPartial: p.NoBBPartial,
      noBahanBaku: p.NoBahanBaku ?? null,
      noPallet: p.NoPallet ?? null,
      noSak: p.NoSak ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
      // isPartial sengaja tidak diisi: identifikasi dari adanya noBBPartial
    });
  }

  // ===================== PARTIAL GILINGAN =====================
  for (const p of gilPart) {
    out.gilingan.push({
      noGilinganPartial: p.NoGilinganPartial,
      noGilingan: p.NoGilingan ?? null,
      berat: p.Berat ?? null,
      idJenis: p.IdJenis ?? null,
      namaJenis: p.NamaJenis ?? null,
      // sama: noGilinganPartial yang menandakan partial
    });
  }

  // ===================== SUMMARY =====================
  for (const k of Object.keys(out.summary)) {
    out.summary[k] = out[k].length;
  }

  return out;
}

/**
 * Sama seperti fetchInputs, tapi digrup per label (mirip shape fetchOutputs:
 * header + DetailSak[]) supaya frontend tidak perlu grouping manual lagi.
 */
async function fetchInputsV2(noProduksi) {
  const { mainRows, bbPart, gilPart } = await queryRawInputs(noProduksi);

  const washingMap = new Map();
  const bbMap = new Map();
  const gilinganMap = new Map();

  // ===================== MAIN ROWS =====================
  for (const r of mainRows) {
    if (r.Src === "washing") {
      if (!washingMap.has(r.Ref1)) {
        washingMap.set(r.Ref1, {
          NoProduksi: r.NoProduksi,
          NoWashing: r.Ref1,
          IdJenis: r.IdJenis ?? null,
          NamaJenis: r.NamaJenis ?? null,
          DetailSak: [],
        });
      }
      washingMap.get(r.Ref1).DetailSak.push({
        NoSak: r.Ref2 ?? null,
        Berat: r.Berat ?? null,
        BeratAct: r.BeratAct ?? null,
        IsPartial: r.IsPartial ?? null,
      });
    } else if (r.Src === "bb") {
      const key = `${r.Ref1}::${r.Ref2}`;
      if (!bbMap.has(key)) {
        bbMap.set(key, {
          NoProduksi: r.NoProduksi,
          NoBahanBaku: r.Ref1,
          NoPallet: r.Ref2,
          IdJenis: r.IdJenis ?? null,
          NamaJenis: r.NamaJenis ?? null,
          DetailSak: [],
        });
      }
      bbMap.get(key).DetailSak.push({
        NoSak: r.Ref3 ?? null,
        NoBBPartial: null,
        Berat: r.Berat ?? null,
        BeratAct: r.BeratAct ?? null,
        IsPartial: r.IsPartial ?? null,
      });
    } else if (r.Src === "gilingan") {
      if (!gilinganMap.has(r.Ref1)) {
        gilinganMap.set(r.Ref1, {
          NoProduksi: r.NoProduksi,
          NoGilingan: r.Ref1,
          IdJenis: r.IdJenis ?? null,
          NamaJenis: r.NamaJenis ?? null,
          DetailSak: [],
        });
      }
      gilinganMap.get(r.Ref1).DetailSak.push({
        NoGilinganPartial: null,
        Berat: r.Berat ?? null,
        IsPartial: r.IsPartial ?? null,
      });
    }
  }

  // ===================== PARTIAL BB =====================
  for (const p of bbPart) {
    const key = `${p.NoBahanBaku}::${p.NoPallet}`;
    if (!bbMap.has(key)) {
      bbMap.set(key, {
        NoProduksi: noProduksi,
        NoBahanBaku: p.NoBahanBaku ?? null,
        NoPallet: p.NoPallet ?? null,
        IdJenis: p.IdJenis ?? null,
        NamaJenis: p.NamaJenis ?? null,
        DetailSak: [],
      });
    }
    bbMap.get(key).DetailSak.push({
      NoSak: p.NoSak ?? null,
      NoBBPartial: p.NoBBPartial ?? null,
      Berat: p.Berat ?? null,
      BeratAct: null,
      IsPartial: true,
    });
  }

  // ===================== PARTIAL GILINGAN =====================
  for (const p of gilPart) {
    if (!gilinganMap.has(p.NoGilingan)) {
      gilinganMap.set(p.NoGilingan, {
        NoProduksi: noProduksi,
        NoGilingan: p.NoGilingan ?? null,
        IdJenis: p.IdJenis ?? null,
        NamaJenis: p.NamaJenis ?? null,
        DetailSak: [],
      });
    }
    gilinganMap.get(p.NoGilingan).DetailSak.push({
      NoGilinganPartial: p.NoGilinganPartial ?? null,
      Berat: p.Berat ?? null,
      IsPartial: true,
    });
  }

  return {
    washing: Array.from(washingMap.values()),
    bb: Array.from(bbMap.values()),
    gilingan: Array.from(gilinganMap.values()),
  };
}

async function fetchOutputs(noProduksi) {
  const pool = await poolPromise;
  const req = pool.request();
  req.input("no", sql.VarChar(50), noProduksi);

  const q = `
    SELECT
      o.NoProduksi,
      o.NoWashing,
      h.IdJenisPlastik AS IdJenis,
      jp.Nama AS NamaJenis,
      ISNULL(h.HasBeenPrinted, 0) AS HasBeenPrinted,
      o.NoSak,
      d.Berat,
      d.DateUsage,
      d.IdLokasi
    FROM dbo.WashingProduksiOutput o WITH (NOLOCK)
    LEFT JOIN dbo.Washing_d d WITH (NOLOCK)
      ON d.NoWashing = o.NoWashing
     AND d.NoSak = o.NoSak
    LEFT JOIN dbo.Washing_h h WITH (NOLOCK)
      ON h.NoWashing = o.NoWashing
    LEFT JOIN dbo.MstWashing jp WITH (NOLOCK)
      ON jp.IdWashing = h.IdJenisPlastik
    WHERE o.NoProduksi = @no
    ORDER BY o.NoWashing DESC, d.NoSak;
  `;

  const rs = await req.query(q);
  const rows = rs.recordset || [];
  const byWashing = new Map();

  for (const row of rows) {
    if (!byWashing.has(row.NoWashing)) {
      byWashing.set(row.NoWashing, {
        NoProduksi: row.NoProduksi,
        NoWashing: row.NoWashing,
        IdJenis: row.IdJenis ?? null,
        NamaJenis: row.NamaJenis ?? null,
        HasBeenPrinted: row.HasBeenPrinted,
        DetailSak: [],
      });
    }

    if (row.NoSak != null) {
      byWashing.get(row.NoWashing).DetailSak.push({
        NoSak: row.NoSak,
        Berat: row.Berat ?? null,
        DateUsage: row.DateUsage ?? null,
        IdLokasi: row.IdLokasi ?? null,
      });
    }
  }

  return Array.from(byWashing.values());
}

/**
 * Sama seperti fetchOutputs, tapi dibungkus per kategori sumber (saat ini
 * hanya "washing") supaya shape-nya konsisten dengan fetchInputsV2.
 */
async function fetchOutputsV2(noProduksi) {
  const washing = await fetchOutputs(noProduksi);
  return { washing };
}

async function getFormulaInputsByNoProduksi(noProduksi) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

  const pool = await poolPromise;
  const request = pool.request();
  request.input("NoProduksi", sql.VarChar(50), no);

  const headerRes = await request.query(`
    SELECT TOP 1
      h.NoProduksi,
      h.OutputJenisId AS OutputId,
      mw.Nama AS OutputNama
    FROM dbo.WashingProduksi_h h WITH (NOLOCK)
    LEFT JOIN dbo.MstWashing mw WITH (NOLOCK)
      ON mw.IdWashing = h.OutputJenisId
    WHERE h.NoProduksi = @NoProduksi;
  `);

  const header = headerRes.recordset?.[0];
  if (!header) {
    throw notFound(`WashingProduksi ${no} tidak ditemukan`);
  }

  const outputId = Number(header.OutputId);
  const normalizedOutputs =
    Number.isFinite(outputId) && outputId > 0
      ? [
          {
            idJenis: outputId,
            namaJenis: header.OutputNama ?? null,
          },
        ]
      : [];

  // Output utama ke-2: baris MstFormulaOutput berkategori washing.
  const coRes = await pool
    .request()
    .input("OutputId", sql.Int, outputId || 0).query(`
      SELECT mw.IdWashing AS idJenis, mw.Nama AS namaJenis
      FROM dbo.MstFormulaOutput o WITH (NOLOCK)
      INNER JOIN dbo.MstKategori k WITH (NOLOCK)
        ON k.IdKategori = o.MainOutputKategoriId
       AND k.IdKategori = o.SecondaryOutputKategoriId
       AND LOWER(k.KodeKategori) = 'washing'
      INNER JOIN dbo.MstWashing mw WITH (NOLOCK)
        ON mw.IdWashing = o.SecondaryOutputId
      WHERE o.MainOutputId = @OutputId;
    `);

  return {
    noProduksi: no,
    ...(await getFormulaInputsByCategory({
      pool,
      outputCategory: "washing",
      outputs: normalizedOutputs,
    })),
    coOutputs: coRes.recordset || [],
  };
}

/**
 * Validate label untuk Washing Production
 * Support prefix: A. (Bahan Baku), B. (Washing), V. (Gilingan)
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

  const prefix = raw.substring(0, 2).toUpperCase();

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
          d.Berat,
          d.DateUsage,
          d.IsPartial,
          ph.IdJenisPlastik      AS idJenis,
          mbb.Nama               AS namaJenis

        FROM dbo.BahanBaku_d AS d WITH (NOLOCK)
        LEFT JOIN PartialAgg AS pa
          ON pa.NoBahanBaku = d.NoBahanBaku
         AND pa.NoPallet    = d.NoPallet
         AND pa.NoSak       = d.NoSak
        LEFT JOIN dbo.BahanBakuPallet_h AS ph WITH (NOLOCK)
          ON ph.NoBahanBaku = d.NoBahanBaku
         AND ph.NoPallet    = d.NoPallet
        LEFT JOIN dbo.MstBahanBaku AS mbb WITH (NOLOCK)
          ON mbb.IdBB = ph.IdJenisPlastik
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

    default:
      throw new Error(
        `Invalid prefix: ${prefix}. Valid prefixes for Washing: A., B., V.`,
      );
  }
}

/**
 * Produksi yang sudah dikunci (IsComplete = 1) tidak boleh diubah input/output-nya,
 * supaya saldo yang sudah dihitung tidak berubah.
 */
async function assertNotComplete(no) {
  const pool = await poolPromise;
  const r = await pool
    .request()
    .input("no", sql.VarChar(50), no)
    .query(
      `SELECT TOP 1 IsComplete FROM dbo.WashingProduksi_h WITH (NOLOCK) WHERE NoProduksi = @no`,
    );
  if (r.recordset?.[0]?.IsComplete) {
    throw conflict(
      `Produksi ${no} sudah dikunci. Buka kunci dulu untuk mengubah input/output.`,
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

  await assertNotComplete(no);

  // ✅ forward ctx yang sudah dinormalisasi
  return sharedInputService.upsertInputsAndPartials(
    "washingProduksi",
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

  await assertNotComplete(no);

  // ✅ Forward to shared service
  return sharedInputService.deleteInputsAndPartials(
    "washingProduksi",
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
    await assertNotDiscontinued(tx, "washing", outputJenisId);

    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const srcRes = await new sql.Request(tx)
      .input("IdMesin", sql.Int, idMesin)
      .input("Tanggal", sql.Date, tanggal).query(`
        SELECT TOP 1 *
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE IdMesin = @IdMesin
          AND CONVERT(date, TglProduksi) = @Tanggal
        ORDER BY HourStart DESC, NoProduksi DESC
      `);

    const src = srcRes.recordset?.[0];
    if (!src) {
      throw notFound(
        `Produksi washing tidak ditemukan untuk idMesin ${idMesin} dan tanggal ${tanggal}`,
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
        FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
      action: `split time WashingProduksi ${sourceNo}`,
      useLock: true,
    });

    const gen = async () =>
      generateNextCode(tx, {
        tableName: "dbo.WashingProduksi_h",
        columnName: "NoProduksi",
        prefix: "C.",
        width: 10,
      });

    let newNoProduksi = await gen();
    const exists = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT 1 FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi
      `);
    if (exists.recordset.length > 0) {
      const retry = await gen();
      const exists2 = await new sql.Request(tx).input(
        "NoProduksi",
        sql.VarChar(50),
        retry,
      ).query(`
          SELECT 1 FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
        TglProduksi date,
        IdMesin int,
        IdOperator int,
        OutputJenisId int,
        JamKerja int,
        Shift int,
        CreateBy varchar(100),
        CheckBy1 varchar(100),
        CheckBy2 varchar(100),
        ApproveBy varchar(100),
        JmlhAnggota int,
        Hadir int,
        HourMeter decimal(18,2),
        IsBlower bit,
        HourStart time(7),
        HourEnd time(7),
        IdRegu int
      );

      INSERT INTO dbo.WashingProduksi_h (
        NoProduksi, TglProduksi, IdMesin, IdOperator, OutputJenisId, JamKerja, Shift, CreateBy,
        CheckBy1, CheckBy2, ApproveBy, JmlhAnggota, Hadir, HourMeter, IsBlower,
        HourStart, HourEnd, IdRegu
      )
      OUTPUT
        INSERTED.NoProduksi, INSERTED.TglProduksi, INSERTED.IdMesin, INSERTED.IdOperator,
        INSERTED.OutputJenisId, INSERTED.JamKerja, INSERTED.Shift, INSERTED.CreateBy, INSERTED.CheckBy1, INSERTED.CheckBy2,
        INSERTED.ApproveBy, INSERTED.JmlhAnggota, INSERTED.Hadir, INSERTED.HourMeter, INSERTED.IsBlower,
        INSERTED.HourStart, INSERTED.HourEnd, INSERTED.IdRegu
      INTO @out
      SELECT
        @NewNoProduksi,
        h.TglProduksi,
        h.IdMesin,
        h.IdOperator,
        @OutputJenisId,
        h.JamKerja,
        h.Shift,
        h.CreateBy,
        h.CheckBy1,
        h.CheckBy2,
        h.ApproveBy,
        h.JmlhAnggota,
        h.Hadir,
        h.HourMeter,
        h.IsBlower,
        CAST(@NewHourStart AS time(7)),
        CAST(@NewHourEnd AS time(7)),
        h.IdRegu
      FROM dbo.WashingProduksi_h h WITH (UPDLOCK, HOLDLOCK)
      WHERE h.NoProduksi = @SourceNoProduksi;

      SELECT
        o.*,
        mw.Nama AS OutputJenisNama
      FROM @out o
      LEFT JOIN dbo.MstWashing mw WITH (NOLOCK)
        ON mw.IdWashing = o.OutputJenisId;
    `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewHourStart", sql.VarChar(20), hourStart).query(`
        UPDATE dbo.WashingProduksi_h
        SET HourEnd = CAST(@NewHourStart AS time(7))
        WHERE NoProduksi = @SourceNoProduksi
      `);

    await new sql.Request(tx)
      .input("SourceNoProduksi", sql.VarChar(50), sourceNo)
      .input("NewNoProduksi", sql.VarChar(50), newNoProduksi).query(`
        INSERT INTO dbo.WashingProduksiOperator_d (NoProduksi, IdOperator)
        SELECT @NewNoProduksi, od.IdOperator
        FROM dbo.WashingProduksiOperator_d od
        WHERE od.NoProduksi = @SourceNoProduksi;
      `);

    const opRes = await new sql.Request(tx).input(
      "NoProduksi",
      sql.VarChar(50),
      newNoProduksi,
    ).query(`
        SELECT IdOperator
        FROM dbo.WashingProduksiOperator_d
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

// ── QC Downtime (catatan downtime per produksi washing) ─────────────────────

function mapWashingQcRow(row) {
  return {
    id: Number(row.Id),
    noProduksi: String(row.NoProduksi || ""),
    idMesin: row.IdMesin == null ? null : Number(row.IdMesin),
    hourStart: row.HourStart ? String(row.HourStart).slice(0, 5) : null,
    keterangan: row.Keterangan ?? null,
    dateTimeCreate: row.DateTimeCreate ?? null,
  };
}

async function getWashingQcByNoProduksi(noProduksi) {
  const pool = await poolPromise;
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib diisi");

  const headerRes = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(50), no)
    .query(`
      SELECT TOP 1
        NoProduksi,
        TglProduksi,
        Shift,
        CONVERT(VARCHAR(8), HourStart, 108) AS HourStart,
        CONVERT(VARCHAR(8), HourEnd, 108) AS HourEnd
      FROM dbo.WashingProduksi_h WITH (NOLOCK)
      WHERE NoProduksi = @NoProduksi;
    `);

  const headerRow = headerRes.recordset?.[0];
  if (!headerRow) throw notFound(`Produksi ${no} tidak ditemukan`);

  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(50), no)
    .query(`
      SELECT Id, NoProduksi, IdMesin, HourStart, Keterangan, DateTimeCreate
      FROM dbo.WashingProduksiQc WITH (NOLOCK)
      WHERE NoProduksi = @NoProduksi
      ORDER BY DateTimeCreate ASC, Id ASC;
    `);

  const items = (res.recordset || []).map(mapWashingQcRow);
  const buckets = buildQcBuckets(
    headerRow.TglProduksi,
    headerRow.HourStart ? String(headerRow.HourStart).slice(0, 5) : null,
    headerRow.HourEnd ? String(headerRow.HourEnd).slice(0, 5) : null,
    headerRow.Shift,
  );

  return {
    header: {
      noProduksi: String(headerRow.NoProduksi || ""),
      tglProduksi: headerRow.TglProduksi ?? null,
      shift: headerRow.Shift == null ? null : Number(headerRow.Shift),
      hourStart: headerRow.HourStart
        ? String(headerRow.HourStart).slice(0, 5)
        : null,
      hourEnd: headerRow.HourEnd
        ? String(headerRow.HourEnd).slice(0, 5)
        : null,
    },
    items,
    buckets,
  };
}

async function createWashingQc(noProduksi, idMesin, hourStart, keterangan) {
  const no = String(noProduksi || "").trim();
  const text = String(keterangan || "").trim();
  const hs =
    hourStart == null || String(hourStart).trim() === ""
      ? null
      : String(hourStart).trim().slice(0, 5);
  if (!no) throw badReq("noProduksi wajib diisi");
  if (!text) throw badReq("keterangan downtime wajib diisi");

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  try {
    await tx.begin();
    const exist = await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoProduksi FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @NoProduksi;
      `);
    if (!exist.recordset || exist.recordset.length === 0) {
      throw notFound(`Produksi ${no} tidak ditemukan`);
    }

    const insert = await new sql.Request(tx)
      .input("NoProduksi", sql.VarChar(50), no)
      .input("IdMesin", sql.Int, idMesin == null ? null : Number(idMesin))
      .input("HourStart", sql.VarChar(5), hs)
      .input("Keterangan", sql.NVarChar(500), text)
      .query(`
        INSERT INTO dbo.WashingProduksiQc (NoProduksi, IdMesin, HourStart, Keterangan, DateTimeCreate)
        OUTPUT INSERTED.Id, INSERTED.NoProduksi, INSERTED.IdMesin, INSERTED.HourStart, INSERTED.Keterangan, INSERTED.DateTimeCreate
        VALUES (@NoProduksi, @IdMesin, @HourStart, @Keterangan, GETDATE());
      `);
    await tx.commit();
    return mapWashingQcRow(insert.recordset[0]);
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

async function updateWashingQc(id, keterangan) {
  const idNum = Number(id);
  const text = String(keterangan || "").trim();
  if (!Number.isInteger(idNum) || idNum <= 0) throw badReq("id wajib integer positif");
  if (!text) throw badReq("keterangan downtime wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("Id", sql.Int, idNum)
    .input("Keterangan", sql.NVarChar(500), text)
    .query(`
      UPDATE dbo.WashingProduksiQc
      SET Keterangan = @Keterangan
      OUTPUT INSERTED.Id, INSERTED.NoProduksi, INSERTED.IdMesin, INSERTED.HourStart, INSERTED.Keterangan, INSERTED.DateTimeCreate
      WHERE Id = @Id;
    `);
  if (!res.recordset || res.recordset.length === 0) {
    throw notFound(`Catatan downtime id ${idNum} tidak ditemukan`);
  }
  return mapWashingQcRow(res.recordset[0]);
}

async function deleteWashingQc(id) {
  const idNum = Number(id);
  if (!Number.isInteger(idNum) || idNum <= 0) throw badReq("id wajib integer positif");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("Id", sql.Int, idNum)
    .query(`
      DELETE FROM dbo.WashingProduksiQc WHERE Id = @Id;
    `);
  if (!res.rowsAffected || res.rowsAffected[0] === 0) {
    throw notFound(`Catatan downtime id ${idNum} tidak ditemukan`);
  }
  return { id: idNum, deleted: true };
}

async function runLaporanHasilProduksiHarianWashing(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .execute("SP_LapHasilProduksiHarianWashing");
  return res.recordset || [];
}

async function fetchWashingDowntimeRows(noProduksi) {
  const noProduksiStr = String(noProduksi || "").trim();
  if (!noProduksiStr) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(20), noProduksiStr)
    .query(
      `SELECT NoProduksi, NoUrut, TimeStart, TimeEnd, Remarks
       FROM dbo.WashingProduksi_dDownTime
       WHERE NoProduksi = @NoProduksi
       ORDER BY NoUrut`,
    );
  return res.recordset || [];
}

module.exports = {
  getProduksiByDate,
  getAllProduksi,
  createWashingProduksi,
  getWashingQcByNoProduksi,
  createWashingQc,
  updateWashingQc,
  deleteWashingQc,
  completeWashingProduksi,
  uncompleteWashingProduksi,
  verifyWashingProduksi,
  unverifyWashingProduksi,
  updateWashingProduksi,
  deleteWashingProduksi,
  fetchInputs,
  fetchInputsV2,
  fetchOutputs,
  fetchOutputsV2,
  getFormulaInputsByNoProduksi,
  validateLabel,
  upsertInputsAndPartials,
  deleteInputsAndPartials,
  splitProduksiTime,
  runLaporanHasilProduksiHarianWashing,
  fetchWashingDowntimeRows,
}; // ⬅️ pastikan ini ada
