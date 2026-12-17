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
      FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
    FROM dbo.TenggelamProduksi_h h WITH (NOLOCK)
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
      FROM dbo.TenggelamProduksiOperator_d od WITH (NOLOCK)
      INNER JOIN dbo.TenggelamProduksi_h h WITH (NOLOCK) ON h.NoProduksi = od.NoProduksi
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

    FROM dbo.TenggelamProduksi_h h WITH (NOLOCK)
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
    FROM TenggelamProduksi_h h
    LEFT JOIN MstMesin m ON h.IdMesin = m.IdMesin
    WHERE CONVERT(date, h.TglProduksi) = @date
    ORDER BY h.JamKerja ASC;
  `;
  request.input("date", sql.Date, date);
  const result = await request.query(query);
  return result.recordset;
}

// =========================
//  CREATE TenggelamProduksi_h
// =========================
async function createTenggelamProduksi(payload, ctx) {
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
      action: "create TenggelamProduksi",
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
        tableName: "dbo.TenggelamProduksi_h",
        columnName: "NoProduksi",
        prefix: "TG.",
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
        FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
          FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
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

      INSERT INTO dbo.TenggelamProduksi_h (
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
        INSERT INTO dbo.TenggelamProduksiOperator_d (NoProduksi, IdOperator)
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


// =========================
//  UPDATE TenggelamProduksi_h (header saja; input hanya dari saldo)
// =========================
async function updateTenggelamProduksi(noProduksi, payload, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");
  const body = payload && typeof payload === "object" ? payload : {};

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const auditCtx = {
    actorId: Math.trunc(actorIdNum),
    actorUsername: String(ctx?.actorUsername || "").trim() || "system",
    requestId: String(ctx?.requestId || "").trim(),
  };

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), auditCtx);

    const cur = await new sql.Request(tx).input("no", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoProduksi, TglProduksi, IsComplete
        FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @no;
      `);
    const row = cur.recordset?.[0];
    if (!row) throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    if (row.IsComplete) {
      throw conflict(`Produksi ${no} sudah dikunci. Buka kunci dulu untuk mengubah.`);
    }

    await assertNotLocked({
      date: toDateOnly(row.TglProduksi),
      runner: tx,
      action: `update TenggelamProduksi ${no}`,
      useLock: true,
    });
    if (body.tglProduksi !== undefined) {
      await assertNotLocked({
        date: toDateOnly(body.tglProduksi),
        runner: tx,
        action: `update TenggelamProduksi ${no}`,
        useLock: true,
      });
    }
    if (body.outputJenisId != null) {
      await assertNotDiscontinued(tx, "washing", body.outputJenisId);
    }

    const operatorIds = Array.isArray(body.idOperators)
      ? [
          ...new Set(
            body.idOperators
              .map((v) => Math.trunc(Number(v)))
              .filter((n) => Number.isFinite(n) && n > 0),
          ),
        ]
      : null;

    const rq = new sql.Request(tx).input("no", sql.VarChar(50), no);
    const sets = [];
    const add = (col, name, type, val) => {
      if (val === undefined) return;
      rq.input(name, type, val);
      sets.push(`${col} = @${name}`);
    };

    add("TglProduksi", "tgl", sql.Date,
      body.tglProduksi === undefined ? undefined : toDateOnly(body.tglProduksi));
    add("IdMesin", "idMesin", sql.Int, body.idMesin);
    add("IdOperator", "idOperator", sql.Int,
      operatorIds ? (operatorIds[0] ?? null) : body.idOperator);
    add("OutputJenisId", "outJenis", sql.Int, body.outputJenisId);
    add("JamKerja", "jam", sql.Int,
      body.jamKerja === undefined ? undefined : parseJamToInt(body.jamKerja));
    add("Shift", "shift", sql.Int, body.shift);
    add("CheckBy1", "c1", sql.VarChar(100), body.checkBy1);
    add("CheckBy2", "c2", sql.VarChar(100), body.checkBy2);
    add("ApproveBy", "appr", sql.VarChar(100), body.approveBy);
    add("JmlhAnggota", "jml", sql.Int, body.jmlhAnggota);
    add("Hadir", "hadir", sql.Int, body.hadir);
    add("HourMeter", "hm", sql.Decimal(18, 2), body.hourMeter);
    add("IsBlower", "blower", sql.Bit, body.isBlower);
    add("IdRegu", "regu", sql.Int, body.idRegu);
    for (const [col, key] of [["HourStart", "hourStart"], ["HourEnd", "hourEnd"]]) {
      if (body[key] === undefined) continue;
      rq.input(key, sql.VarChar(20), body[key]);
      sets.push(
        `${col} = CASE WHEN @${key} IS NULL OR LTRIM(RTRIM(@${key})) = '' THEN NULL ELSE CAST(@${key} AS time(7)) END`,
      );
    }

    if (sets.length) {
      await rq.query(`
        UPDATE dbo.TenggelamProduksi_h SET ${sets.join(", ")} WHERE NoProduksi = @no;
      `);
    }

    if (operatorIds) {
      await new sql.Request(tx).input("no", sql.VarChar(50), no).query(
        `DELETE FROM dbo.TenggelamProduksiOperator_d WHERE NoProduksi = @no;`,
      );
      if (operatorIds.length) {
        const rqOp = new sql.Request(tx).input("no", sql.VarChar(50), no);
        const vals = operatorIds.map((id, i) => {
          rqOp.input(`op${i}`, sql.Int, id);
          return `(@no, @op${i})`;
        });
        await rqOp.query(
          `INSERT INTO dbo.TenggelamProduksiOperator_d (NoProduksi, IdOperator) VALUES ${vals.join(", ")};`,
        );
      }
    }

    const out = await new sql.Request(tx).input("no", sql.VarChar(50), no)
      .query(`SELECT * FROM dbo.TenggelamProduksi_h WHERE NoProduksi = @no;`);

    await tx.commit();
    return { header: out.recordset?.[0] ?? null };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

// =========================
//  DELETE TenggelamProduksi_h
// =========================
async function deleteTenggelamProduksi(noProduksi, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const auditCtx = {
    actorId: Math.trunc(actorIdNum),
    actorUsername: String(ctx?.actorUsername || "").trim() || "system",
    requestId: String(ctx?.requestId || "").trim(),
  };

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), auditCtx);

    const cur = await new sql.Request(tx).input("no", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 * FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @no;
      `);
    const header = cur.recordset?.[0];
    if (!header) throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    if (header.IsComplete) {
      throw conflict(`Produksi ${no} sudah dikunci. Buka kunci dulu untuk menghapus.`);
    }

    await assertNotLocked({
      date: toDateOnly(header.TglProduksi),
      runner: tx,
      action: `delete TenggelamProduksi ${no}`,
      useLock: true,
    });

    const outCnt = await new sql.Request(tx).input("no", sql.VarChar(50), no)
      .query(`SELECT COUNT(1) AS Cnt FROM dbo.TenggelamProduksiOutput WHERE NoProduksi = @no;`);
    if ((outCnt.recordset?.[0]?.Cnt ?? 0) > 0) {
      throw conflict(
        `Produksi ${no} masih punya output. Hapus output (label) terlebih dahulu.`,
      );
    }

    // Pemakaian saldo dilepas (saldo kembali tersedia), lalu hapus anak + header.
    await new sql.Request(tx).input("no", sql.VarChar(50), no).query(`
      DELETE FROM dbo.TenggelamProduksiInputSaldo WHERE NoProduksi = @no;
      DELETE FROM dbo.TenggelamProduksiOperator_d WHERE NoProduksi = @no;
      DELETE FROM dbo.TenggelamProduksiQc WHERE NoProduksi = @no;
      DELETE FROM dbo.TenggelamProduksi_h WHERE NoProduksi = @no;
    `);

    await tx.commit();
    return { success: true, header };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

// =========================
//  COMPLETE / UNCOMPLETE
// =========================
async function setCompleteTenggelam(noProduksi, ctx, target) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId: String(ctx?.requestId || "").trim(),
    });

    const cur = await new sql.Request(tx).input("no", sql.VarChar(50), no)
      .query(`
        SELECT TOP 1 NoProduksi, IsComplete
        FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoProduksi = @no;
      `);
    const row = cur.recordset?.[0];
    if (!row) throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    if (target && row.IsComplete) throw conflict(`Produksi ${no} sudah complete.`);
    if (!target && !row.IsComplete) throw conflict(`Produksi ${no} belum complete.`);

    await new sql.Request(tx)
      .input("no", sql.VarChar(50), no)
      .input("v", sql.Bit, target ? 1 : 0)
      .query(`UPDATE dbo.TenggelamProduksi_h SET IsComplete = @v WHERE NoProduksi = @no;`);

    await tx.commit();
    return { noProduksi: no, isComplete: target, status: target ? "complete" : "incomplete" };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

const completeTenggelamProduksi = (no, ctx) => setCompleteTenggelam(no, ctx, true);
const uncompleteTenggelamProduksi = (no, ctx) => setCompleteTenggelam(no, ctx, false);

// =========================
//  SALDO (input Tenggelam)
// =========================
// Saldo per jenis: total saldo semua produksi Washing dikurangi total pemakaian Tenggelam.
const SALDO_PER_JENIS = `
  SELECT
    s.Kategori, s.IdJenis, s.NamaJenis, s.TotalSaldo,
    ISNULL(u.Terpakai, 0) AS Terpakai,
    s.TotalSaldo - ISNULL(u.Terpakai, 0) AS Sisa
  FROM (
    SELECT Kategori, IdJenis, MAX(NamaJenis) AS NamaJenis, SUM(BeratSaldo) AS TotalSaldo
    FROM dbo.WashingSaldo WITH (NOLOCK)
    GROUP BY Kategori, IdJenis
  ) s
  LEFT JOIN (
    SELECT Kategori, IdJenis, SUM(Berat) AS Terpakai
    FROM dbo.TenggelamProduksiInputSaldo WITH (NOLOCK)
    GROUP BY Kategori, IdJenis
  ) u ON u.Kategori = s.Kategori AND u.IdJenis = s.IdJenis
`;

/**
 * Saldo per jenis. Default hanya yang masih tersedia (Sisa > 0);
 * semua = true ikut menampilkan yang minus (dipakai melebihi saldo), untuk panel stok.
 */
async function getSaldoTersedia({ semua = false } = {}) {
  const pool = await poolPromise;
  const res = await pool.request().query(`
    SELECT * FROM (${SALDO_PER_JENIS}) x
    WHERE ${semua ? "ABS(x.Sisa) > 0.001" : "x.Sisa > 0"}
    ORDER BY x.NamaJenis;
  `);
  return res.recordset || [];
}

/**
 * Asal dan pemakaian saldo satu jenis: `masuk` = produksi Washing pembentuk saldo,
 * `terpakai` = produksi Tenggelam yang memakainya.
 */
async function getSaldoDetail(kategori, idJenis) {
  const kat = String(kategori || "").trim();
  const id = Math.trunc(Number(idJenis));
  if (!kat || !Number.isFinite(id)) throw badReq("kategori dan idJenis wajib diisi");
  const pool = await poolPromise;
  const res = await pool
    .request()
    .input("kategori", sql.VarChar(20), kat)
    .input("idJenis", sql.Int, id).query(`
    SELECT s.NoProduksi, s.Tanggal, m.NamaMesin, s.TotalInput, s.TotalOutput, s.BeratSaldo AS Berat
    FROM dbo.WashingSaldo s WITH (NOLOCK)
    LEFT JOIN dbo.MstMesin m WITH (NOLOCK) ON m.IdMesin = s.IdMesin
    WHERE s.Kategori = @kategori AND s.IdJenis = @idJenis
    ORDER BY s.Tanggal, s.NoProduksi;

    SELECT u.NoProduksi, h.TglProduksi AS Tanggal, m.NamaMesin, SUM(u.Berat) AS Berat
    FROM dbo.TenggelamProduksiInputSaldo u WITH (NOLOCK)
    LEFT JOIN dbo.TenggelamProduksi_h h WITH (NOLOCK) ON h.NoProduksi = u.NoProduksi
    LEFT JOIN dbo.MstMesin m WITH (NOLOCK) ON m.IdMesin = h.IdMesin
    WHERE u.Kategori = @kategori AND u.IdJenis = @idJenis
    GROUP BY u.NoProduksi, h.TglProduksi, m.NamaMesin
    ORDER BY h.TglProduksi, u.NoProduksi;
  `);
  return { masuk: res.recordsets[0] || [], terpakai: res.recordsets[1] || [] };
}

async function getInputsSaldo(noProduksi) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib diisi");
  const pool = await poolPromise;
  const res = await pool.request().input("no", sql.VarChar(50), no).query(`
    SELECT u.Id, u.NoProduksi, u.Kategori, u.IdJenis, u.Berat, u.CreatedAt, x.NamaJenis, x.Sisa
    FROM dbo.TenggelamProduksiInputSaldo u WITH (NOLOCK)
    LEFT JOIN (${SALDO_PER_JENIS}) x ON x.Kategori = u.Kategori AND x.IdJenis = u.IdJenis
    WHERE u.NoProduksi = @no
    ORDER BY u.Id;
  `);
  const rows = res.recordset || [];
  return {
    saldo: rows,
    totalInput: rows.reduce((a, r) => a + Number(r.Berat || 0), 0),
  };
}

/**
 * items: [{ kategori, idJenis, berat }]. Boleh melebihi sisa (sisa jadi negatif) -> dilaporkan di `overuse`.
 */
async function addInputSaldo(noProduksi, items, ctx) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("noProduksi wajib diisi");
  if (!Array.isArray(items) || items.length === 0) {
    throw badReq("items wajib berisi minimal 1 saldo");
  }
  const rows = items.map((it) => {
    const kategori = String(it?.kategori || "").trim();
    const idJenis = Math.trunc(Number(it?.idJenis));
    const berat = Number(it?.berat);
    if (!kategori || !Number.isFinite(idJenis) || idJenis < 0) throw badReq("jenis saldo tidak valid");
    if (!Number.isFinite(berat) || berat <= 0) throw badReq("berat harus > 0");
    return { kategori, idJenis, berat };
  });

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername: String(ctx?.actorUsername || "").trim() || "system",
      requestId: String(ctx?.requestId || "").trim(),
    });

    const h = await new sql.Request(tx).input("no", sql.VarChar(50), no).query(`
      SELECT TOP 1 TglProduksi, IsComplete FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
      WHERE NoProduksi = @no;
    `);
    const header = h.recordset?.[0];
    if (!header) throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    if (header.IsComplete) throw conflict(`Produksi ${no} sudah dikunci.`);

    await assertNotLocked({
      date: toDateOnly(header.TglProduksi),
      runner: tx,
      action: `input saldo TenggelamProduksi ${no}`,
      useLock: true,
    });

    const overuse = [];
    for (const r of rows) {
      // kunci baris saldo jenis ini supaya dua produksi tidak memakai bersamaan
      const s = await new sql.Request(tx)
        .input("kat", sql.VarChar(20), r.kategori)
        .input("idJenis", sql.Int, r.idJenis).query(`
          SELECT COUNT(1) AS Cnt,
                 ISNULL(SUM(BeratSaldo), 0)
                 - (SELECT ISNULL(SUM(Berat), 0) FROM dbo.TenggelamProduksiInputSaldo
                    WHERE Kategori = @kat AND IdJenis = @idJenis) AS Sisa
          FROM dbo.WashingSaldo WITH (UPDLOCK, HOLDLOCK)
          WHERE Kategori = @kat AND IdJenis = @idJenis;
        `);
      const saldo = s.recordset?.[0];
      if (!saldo?.Cnt) throw notFound("Saldo jenis tersebut tidak ditemukan");

      const sisaSetelah = Number(saldo.Sisa) - r.berat;
      if (sisaSetelah < 0) {
        overuse.push({ idJenis: r.idJenis, sisaSebelum: Number(saldo.Sisa), sisaSetelah });
      }

      await new sql.Request(tx)
        .input("no", sql.VarChar(50), no)
        .input("kat", sql.VarChar(20), r.kategori)
        .input("idJenis", sql.Int, r.idJenis)
        .input("berat", sql.Decimal(18, 3), r.berat).query(`
          INSERT INTO dbo.TenggelamProduksiInputSaldo (NoProduksi, Kategori, IdJenis, Berat)
          VALUES (@no, @kat, @idJenis, @berat);
        `);
    }

    await tx.commit();
    return { inserted: rows.length, overuse };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

async function deleteInputSaldo(noProduksi, id, ctx) {
  const no = String(noProduksi || "").trim();
  const idNum = Math.trunc(Number(id));
  if (!no) throw badReq("noProduksi wajib diisi");
  if (!Number.isFinite(idNum) || idNum <= 0) throw badReq("id tidak valid");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername: String(ctx?.actorUsername || "").trim() || "system",
      requestId: String(ctx?.requestId || "").trim(),
    });

    const h = await new sql.Request(tx).input("no", sql.VarChar(50), no).query(`
      SELECT TOP 1 TglProduksi, IsComplete FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
      WHERE NoProduksi = @no;
    `);
    const header = h.recordset?.[0];
    if (!header) throw notFound(`NoProduksi tidak ditemukan: ${no}`);
    if (header.IsComplete) throw conflict(`Produksi ${no} sudah dikunci.`);

    await assertNotLocked({
      date: toDateOnly(header.TglProduksi),
      runner: tx,
      action: `hapus input saldo TenggelamProduksi ${no}`,
      useLock: true,
    });

    const del = await new sql.Request(tx)
      .input("no", sql.VarChar(50), no)
      .input("id", sql.Int, idNum).query(`
        DELETE FROM dbo.TenggelamProduksiInputSaldo WHERE Id = @id AND NoProduksi = @no;
      `);
    if (!del.rowsAffected?.[0]) throw notFound(`Pemakaian saldo ${idNum} tidak ditemukan`);

    await tx.commit();
    return { id: idNum, deleted: true };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

// =========================
//  OUTPUTS (label Washing yang terhubung ke produksi Tenggelam)
// =========================
async function fetchOutputs(noProduksi) {
  const pool = await poolPromise;
  const rs = await pool.request().input("no", sql.VarChar(50), noProduksi).query(`
    SELECT
      o.NoProduksi, o.NoWashing, h.IdJenisPlastik AS IdJenis, jp.Nama AS NamaJenis,
      ISNULL(h.HasBeenPrinted, 0) AS HasBeenPrinted,
      o.NoSak, d.Berat, d.DateUsage, d.IdLokasi
    FROM dbo.TenggelamProduksiOutput o WITH (NOLOCK)
    LEFT JOIN dbo.Washing_d d WITH (NOLOCK) ON d.NoWashing = o.NoWashing AND d.NoSak = o.NoSak
    LEFT JOIN dbo.Washing_h h WITH (NOLOCK) ON h.NoWashing = o.NoWashing
    LEFT JOIN dbo.MstWashing jp WITH (NOLOCK) ON jp.IdWashing = h.IdJenisPlastik
    WHERE o.NoProduksi = @no
    ORDER BY o.NoWashing DESC, d.NoSak;
  `);
  const byLabel = new Map();
  for (const row of rs.recordset || []) {
    if (!byLabel.has(row.NoWashing)) {
      byLabel.set(row.NoWashing, {
        NoProduksi: row.NoProduksi,
        NoWashing: row.NoWashing,
        IdJenis: row.IdJenis ?? null,
        NamaJenis: row.NamaJenis ?? null,
        HasBeenPrinted: row.HasBeenPrinted,
        DetailSak: [],
      });
    }
    if (row.NoSak != null) {
      byLabel.get(row.NoWashing).DetailSak.push({
        NoSak: row.NoSak,
        Berat: row.Berat ?? null,
        DateUsage: row.DateUsage ?? null,
        IdLokasi: row.IdLokasi ?? null,
      });
    }
  }
  return Array.from(byLabel.values());
}

function mapTenggelamQcRow(row) {
  return {
    id: Number(row.Id),
    noProduksi: String(row.NoProduksi || ""),
    idMesin: row.IdMesin == null ? null : Number(row.IdMesin),
    hourStart: row.HourStart ? String(row.HourStart).slice(0, 5) : null,
    keterangan: row.Keterangan ?? null,
    dateTimeCreate: row.DateTimeCreate ?? null,
  };
}

async function getTenggelamQcByNoProduksi(noProduksi) {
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
      FROM dbo.TenggelamProduksi_h WITH (NOLOCK)
      WHERE NoProduksi = @NoProduksi;
    `);

  const headerRow = headerRes.recordset?.[0];
  if (!headerRow) throw notFound(`Produksi ${no} tidak ditemukan`);

  const res = await new sql.Request(pool)
    .input("NoProduksi", sql.VarChar(50), no)
    .query(`
      SELECT Id, NoProduksi, IdMesin, HourStart, Keterangan, DateTimeCreate
      FROM dbo.TenggelamProduksiQc WITH (NOLOCK)
      WHERE NoProduksi = @NoProduksi
      ORDER BY DateTimeCreate ASC, Id ASC;
    `);

  const items = (res.recordset || []).map(mapTenggelamQcRow);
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

async function createTenggelamQc(noProduksi, idMesin, hourStart, keterangan) {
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
        SELECT TOP 1 NoProduksi FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK)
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
        INSERT INTO dbo.TenggelamProduksiQc (NoProduksi, IdMesin, HourStart, Keterangan, DateTimeCreate)
        OUTPUT INSERTED.Id, INSERTED.NoProduksi, INSERTED.IdMesin, INSERTED.HourStart, INSERTED.Keterangan, INSERTED.DateTimeCreate
        VALUES (@NoProduksi, @IdMesin, @HourStart, @Keterangan, GETDATE());
      `);
    await tx.commit();
    return mapTenggelamQcRow(insert.recordset[0]);
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

async function updateTenggelamQc(id, keterangan) {
  const idNum = Number(id);
  const text = String(keterangan || "").trim();
  if (!Number.isInteger(idNum) || idNum <= 0) throw badReq("id wajib integer positif");
  if (!text) throw badReq("keterangan downtime wajib diisi");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("Id", sql.Int, idNum)
    .input("Keterangan", sql.NVarChar(500), text)
    .query(`
      UPDATE dbo.TenggelamProduksiQc
      SET Keterangan = @Keterangan
      OUTPUT INSERTED.Id, INSERTED.NoProduksi, INSERTED.IdMesin, INSERTED.HourStart, INSERTED.Keterangan, INSERTED.DateTimeCreate
      WHERE Id = @Id;
    `);
  if (!res.recordset || res.recordset.length === 0) {
    throw notFound(`Catatan downtime id ${idNum} tidak ditemukan`);
  }
  return mapTenggelamQcRow(res.recordset[0]);
}

async function deleteTenggelamQc(id) {
  const idNum = Number(id);
  if (!Number.isInteger(idNum) || idNum <= 0) throw badReq("id wajib integer positif");

  const pool = await poolPromise;
  const res = await new sql.Request(pool)
    .input("Id", sql.Int, idNum)
    .query(`
      DELETE FROM dbo.TenggelamProduksiQc WHERE Id = @Id;
    `);
  if (!res.rowsAffected || res.rowsAffected[0] === 0) {
    throw notFound(`Catatan downtime id ${idNum} tidak ditemukan`);
  }
  return { id: idNum, deleted: true };
}


/**
 * Baris laporan Tenggelam, bentuknya sama dengan hasil SP laporan washing
 * (Tipe: "Input" = saldo yang dipakai, "Output" = label hasil).
 */
async function fetchLaporanRows(noProduksi) {
  const no = String(noProduksi || "").trim();
  if (!no) throw badReq("NoProduksi wajib diisi");

  const pool = await poolPromise;
  const res = await pool.request().input("no", sql.VarChar(50), no).query(`
    SELECT h.NoProduksi, ms.NamaMesin, h.TglProduksi, h.Shift, h.CreateBy,
           h.CheckBy1, h.CheckBy2, h.ApproveBy, h.JmlhAnggota, h.Hadir
    FROM dbo.TenggelamProduksi_h h
    LEFT JOIN dbo.MstMesin ms ON ms.IdMesin = h.IdMesin
    WHERE h.NoProduksi = @no;

    SELECT x.NamaJenis AS Jenis, SUM(u.Berat) AS Brt
    FROM dbo.TenggelamProduksiInputSaldo u
    OUTER APPLY (
      SELECT TOP 1 NamaJenis FROM dbo.WashingSaldo s
      WHERE s.Kategori = u.Kategori AND s.IdJenis = u.IdJenis
      ORDER BY s.IdSaldo DESC
    ) x
    WHERE u.NoProduksi = @no
    GROUP BY x.NamaJenis;

    SELECT o.NoWashing AS NoLabel, m.Nama AS Jenis, SUM(d.Berat) AS Brt
    FROM dbo.TenggelamProduksiOutput o
    JOIN dbo.Washing_d d ON d.NoWashing = o.NoWashing AND d.NoSak = o.NoSak
    LEFT JOIN dbo.Washing_h wh ON wh.NoWashing = o.NoWashing
    LEFT JOIN dbo.MstWashing m ON m.IdWashing = wh.IdJenisPlastik
    WHERE o.NoProduksi = @no
    GROUP BY o.NoWashing, m.Nama
    ORDER BY o.NoWashing;
  `);

  const header = res.recordsets?.[0]?.[0];
  if (!header) throw notFound(`Data produksi ${no} tidak ditemukan`);

  const rows = [
    ...(res.recordsets[1] || []).map((r) => ({ ...header, ...r, Tipe: "Input", NoLabel: "Saldo" })),
    ...(res.recordsets[2] || []).map((r) => ({ ...header, ...r, Tipe: "Output" })),
  ];
  // Belum ada input/output: tetap kirim satu baris supaya header laporan tercetak.
  return rows.length ? rows : [{ ...header, Tipe: "" }];
}

module.exports = {
  fetchLaporanRows,
  getAllProduksi,
  getProduksiByDate,
  createTenggelamProduksi,
  updateTenggelamProduksi,
  deleteTenggelamProduksi,
  completeTenggelamProduksi,
  uncompleteTenggelamProduksi,
  getSaldoTersedia,
  getSaldoDetail,
  getInputsSaldo,
  addInputSaldo,
  deleteInputSaldo,
  fetchOutputs,
  getTenggelamQcByNoProduksi,
  createTenggelamQc,
  updateTenggelamQc,
  deleteTenggelamQc,
};
