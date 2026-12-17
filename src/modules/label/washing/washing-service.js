// services/label-washing-service.js
const { sql, poolPromise } = require("../../../core/config/db");
const {
  getBlokLokasiFromKodeProduksi,
} = require("../../../core/shared/mesin-location-helper");

const {
  resolveEffectiveDateForCreate,
  toDateOnly,
  assertNotLocked,
  formatYMD,
} = require("../../../core/shared/tutup-transaksi-guard");

const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");
const { badReq, conflict } = require("../../../core/utils/http-error");
const {
  assertNotDiscontinued,
  assertLabelEditAllowed,
} = require("../../../core/utils/discontinue-guard");
const { normalizeDecimalField } = require("../../../core/utils/number-utils");

// Produksi yang sudah dikunci (IsComplete = 1) tidak boleh menambah/mengubah/menghapus output,
// supaya saldo yang sudah dihitung saat Kunci tidak berubah.
async function assertProduksiNotComplete(runner, noProduksi) {
  const r = await new sql.Request(runner)
    .input("no", sql.VarChar(50), noProduksi)
    .query(
      `SELECT TOP 1 IsComplete FROM dbo.WashingProduksi_h WITH (UPDLOCK, HOLDLOCK) WHERE NoProduksi = @no`,
    );
  if (r.recordset?.[0]?.IsComplete) {
    throw conflict(
      `Produksi ${noProduksi} sudah dikunci. Buka kunci dulu untuk mengubah output.`,
    );
  }
}

async function assertTenggelamNotComplete(runner, noProduksi) {
  const r = await new sql.Request(runner)
    .input("no", sql.VarChar(50), noProduksi)
    .query(
      `SELECT TOP 1 IsComplete FROM dbo.TenggelamProduksi_h WITH (UPDLOCK, HOLDLOCK) WHERE NoProduksi = @no`,
    );
  if (!r.recordset?.length) {
    const e = new Error(`Produksi Tenggelam ${noProduksi} tidak ditemukan`);
    e.statusCode = 404;
    throw e;
  }
  if (r.recordset[0].IsComplete) {
    throw conflict(
      `Produksi ${noProduksi} sudah dikunci. Buka kunci dulu untuk mengubah output.`,
    );
  }
}

// Cek lewat label: kalau label ini output dari produksi yang sudah dikunci, tolak.
async function assertLabelProduksiNotComplete(runner, noWashing) {
  const r = await new sql.Request(runner)
    .input("nw", sql.VarChar(50), noWashing)
    .query(`
      SELECT TOP 1 h.NoProduksi
      FROM dbo.WashingProduksiOutput o WITH (NOLOCK)
      JOIN dbo.WashingProduksi_h h WITH (UPDLOCK, HOLDLOCK) ON h.NoProduksi = o.NoProduksi
      WHERE o.NoWashing = @nw AND h.IsComplete = 1
      UNION ALL
      SELECT TOP 1 h.NoProduksi
      FROM dbo.TenggelamProduksiOutput o WITH (NOLOCK)
      JOIN dbo.TenggelamProduksi_h h WITH (UPDLOCK, HOLDLOCK) ON h.NoProduksi = o.NoProduksi
      WHERE o.NoWashing = @nw AND h.IsComplete = 1
    `);
  if (r.recordset?.length) {
    throw conflict(
      `Produksi ${r.recordset[0].NoProduksi} sudah dikunci. Buka kunci dulu untuk mengubah output.`,
    );
  }
}

// GET all header with pagination & search
exports.getAll = async ({ page, limit, search, includeUsed = false }) => {
  const pool = await poolPromise;
  const request = pool.request();

  const offset = (page - 1) * limit;
  const dateUsageFilter = includeUsed
    ? ""
    : "AND EXISTS (SELECT 1 FROM Washing_d d2 WHERE d2.NoWashing = h.NoWashing AND d2.DateUsage IS NULL)";

  const baseQuery = `
    SELECT 
      h.NoWashing,
      h.DateCreate,
      h.IdJenisPlastik,
      mw.Nama AS NamaJenisPlastik,
      h.IdWarehouse,
      w.NamaWarehouse,
      h.Blok,                    -- ✅ ambil langsung dari header
      h.IdLokasi,                -- ✅ ambil langsung dari header
      MAX(ml.KodeLokasi) AS KodeLokasi,
      CASE 
        WHEN h.IdStatus = 1 THEN 'PASS'
        WHEN h.IdStatus = 0 THEN 'HOLD'
        ELSE '' 
      END AS StatusText,
      h.Density,
      h.Density2,
      h.Density3,
      h.Moisture,
      h.Moisture2,
      h.Moisture3,
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM Washing_d d3
          WHERE d3.NoWashing = h.NoWashing
            AND d3.DateUsage IS NULL
        ) THEN CAST(0 AS bit)
        ELSE CAST(1 AS bit)
      END AS Used,
      MAX(ISNULL(CAST(h.HasBeenPrinted AS int), 0)) AS HasBeenPrinted,

      -- ambil NoProduksi & NamaMesin
      MAX(wpo.NoProduksi) AS NoProduksi,
      MAX(tpo.NoProduksi) AS NoProduksiTenggelam,
      COALESCE(MAX(m.NamaMesin), MAX(mt.NamaMesin)) AS NamaMesin,
      -- ambil NoBongkarSusun
      MAX(bso.NoBongkarSusun) AS NoBongkarSusun
    FROM Washing_h h
    LEFT JOIN dbo.MstLokasi ml ON ml.Blok = h.Blok AND ml.IdLokasi = h.IdLokasi
    INNER JOIN MstWashing mw ON mw.IdWashing = h.IdJenisPlastik
    INNER JOIN MstWarehouse w ON w.IdWarehouse = h.IdWarehouse
    LEFT JOIN Washing_d d ON h.NoWashing = d.NoWashing
    LEFT JOIN WashingProduksiOutput wpo ON wpo.NoWashing = h.NoWashing
    LEFT JOIN WashingProduksi_h wph ON wph.NoProduksi = wpo.NoProduksi
    LEFT JOIN MstMesin m ON m.IdMesin = wph.IdMesin
    LEFT JOIN BongkarSusunOutputWashing bso ON bso.NoWashing = h.NoWashing
    LEFT JOIN TenggelamProduksiOutput tpo ON tpo.NoWashing = h.NoWashing
    LEFT JOIN TenggelamProduksi_h tph ON tph.NoProduksi = tpo.NoProduksi
    LEFT JOIN MstMesin mt ON mt.IdMesin = tph.IdMesin
    WHERE 1=1
      ${search ? `AND (h.NoWashing LIKE @search OR mw.Nama LIKE @search OR w.NamaWarehouse LIKE @search)` : ""}
      ${dateUsageFilter}
    GROUP BY 
      h.NoWashing, h.DateCreate, h.IdJenisPlastik, mw.Nama, 
      h.IdWarehouse, w.NamaWarehouse, h.IdStatus, 
      h.Density, h.Density2, h.Density3, h.Moisture, h.Moisture2, h.Moisture3, h.Blok, h.IdLokasi
    ORDER BY h.NoWashing DESC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
  `;

  const countQuery = `
    SELECT COUNT(DISTINCT h.NoWashing) as total
    FROM Washing_h h
    INNER JOIN MstWashing mw ON mw.IdWashing = h.IdJenisPlastik
    INNER JOIN MstWarehouse w ON w.IdWarehouse = h.IdWarehouse
    WHERE 1=1
      ${search ? `AND (h.NoWashing LIKE @search OR mw.Nama LIKE @search OR w.NamaWarehouse LIKE @search)` : ""}
      ${dateUsageFilter}
  `;

  request.input("offset", sql.Int, offset).input("limit", sql.Int, limit);
  if (search) request.input("search", sql.VarChar, `%${search}%`);

  const [dataResult, countResult] = await Promise.all([
    request.query(baseQuery),
    request.query(countQuery),
  ]);

  const data = dataResult.recordset.map((item) => ({
    ...item,
  }));

  const total = countResult.recordset[0].total;

  return { data, total };
};

// GET label data by NoWashing (untuk generate PDF)
exports.getByNoWashing = async (NoWashing) => {
  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("NoWashing", sql.VarChar(50), NoWashing).query(`
      SELECT
        A.NoWashing                                       AS NoWashing_Pallet,
        A.DateCreate                                      AS DateCreate_Pallet,
        CASE
          WHEN H.NoProduksi IS NOT NULL
            THEN ISNULL(J.NamaMesin, '')
          WHEN D.NoProduksi IS NULL
            THEN ISNULL(G.NoBongkarSusun, '')
          ELSE ISNULL(F.NamaMesin, '')
        END                                               AS Mesin,
        B.Nama                                            AS JenisPlastik_Pallet,
        COUNT(C.NoSak)                                    AS JmllhSak_Pallet,
        SUM(C.Berat)                                      AS JmllhBerat_Pallet,
        A.CreateBy,
        ISNULL(E.Shift, I.Shift)                          AS Shift,
        A.HasBeenPrinted
      FROM Washing_h A
      INNER JOIN MstWashing                B ON B.IdWashing     = A.IdJenisPlastik
      INNER JOIN Washing_d                 C ON C.NoWashing      = A.NoWashing
      LEFT  JOIN WashingProduksiOutput     D ON D.NoWashing      = A.NoWashing
                                           AND D.NoSak           = C.NoSak
      LEFT  JOIN WashingProduksi_h         E ON E.NoProduksi     = D.NoProduksi
      LEFT  JOIN MstMesin                  F ON F.IdMesin        = E.IdMesin
      LEFT  JOIN BongkarSusunOutputWashing G ON G.NoWashing      = A.NoWashing
                                           AND G.NoSak           = C.NoSak
      LEFT  JOIN TenggelamProduksiOutput   H ON H.NoWashing      = A.NoWashing
                                           AND H.NoSak           = C.NoSak
      LEFT  JOIN TenggelamProduksi_h       I ON I.NoProduksi     = H.NoProduksi
      LEFT  JOIN MstMesin                  J ON J.IdMesin        = I.IdMesin
      WHERE A.NoWashing = @NoWashing
        AND C.DateUsage IS NULL
      GROUP BY
        A.NoWashing, A.DateCreate, B.Nama,
        D.NoProduksi, G.NoBongkarSusun, F.NamaMesin,
        H.NoProduksi, J.NamaMesin, I.Shift,
        A.CreateBy, E.Shift, A.HasBeenPrinted
    `);

  const rows = result.recordset;
  if (!rows || rows.length === 0) {
    const e = new Error(`NoWashing ${NoWashing} tidak ditemukan`);
    e.statusCode = 404;
    throw e;
  }

  const first = rows[0];
  return {
    NoWashing: first.NoWashing_Pallet,
    DateCreate: first.DateCreate_Pallet,
    Mesin: first.Mesin,
    JenisPlastik: first.JenisPlastik_Pallet,
    JumlahSak: first.JmllhSak_Pallet,
    TotalBerat: first.JmllhBerat_Pallet,
    CreateBy: first.CreateBy,
    Shift: first.Shift,
    HasBeenPrinted: first.HasBeenPrinted,
  };
};

// Data untuk PDF QC (GET /labels/washing/:nowashing/qc/pdf).
//
// Sengaja BACA DARI Washing_h langsung, bukan lewat getByNoWashing: fungsi itu
// memfilter `Washing_d.DateUsage IS NULL`, jadi hanya label yang belum dipakai
// saja. QC label yang sudah dipakai pun masih perlu bisa dicetak ulang di
// lapangan.
//
// Rata Density/Moisture mengikuti broker: tiga titik ukur dirata-rata. Kolom
// NULL dihitung sebagai 0 (ISNULL), sama seperti broker — supaya kalau hanya
// satu sampling yang diisi, hasilnya tetap terbaca.
exports.getQcPdfByNoWashing = async (NoWashing) => {
  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("NoWashing", sql.VarChar(50), NoWashing).query(`
      SELECT TOP 1
        h.NoWashing,
        h.DateCreate,
        COALESCE(mw.Nama, '-') AS JenisPlastik,
        CAST(
          (
            ISNULL(CAST(h.Density  AS decimal(18, 6)), 0) +
            ISNULL(CAST(h.Density2 AS decimal(18, 6)), 0) +
            ISNULL(CAST(h.Density3 AS decimal(18, 6)), 0)
          ) / 3.0
          AS decimal(10, 3)
        ) AS AvgDensity,
        CAST(
          (
            ISNULL(CAST(h.Moisture  AS decimal(18, 6)), 0) +
            ISNULL(CAST(h.Moisture2 AS decimal(18, 6)), 0) +
            ISNULL(CAST(h.Moisture3 AS decimal(18, 6)), 0)
          ) / 3.0
          AS decimal(10, 3)
        ) AS AvgMoisture,
        h.CreateBy,
        h.HasBeenPrinted
      FROM dbo.Washing_h h
      LEFT JOIN dbo.MstWashing mw ON mw.IdWashing = h.IdJenisPlastik
      WHERE h.NoWashing = @NoWashing
    `);

  const row = result.recordset?.[0] || null;
  if (!row) {
    const e = new Error(`NoWashing ${NoWashing} tidak ditemukan`);
    e.statusCode = 404;
    throw e;
  }

  return {
    NoWashing: row.NoWashing,
    DateCreate: row.DateCreate,
    JenisPlastik: row.JenisPlastik,
    AvgDensity: row.AvgDensity,
    AvgMoisture: row.AvgMoisture,
    CreateBy: row.CreateBy,
    HasBeenPrinted: row.HasBeenPrinted,
  };
};

// GET details by NoWashing
exports.getWashingDetailByNoWashing = async (nowashing) => {
  const pool = await poolPromise;
  const result = await pool.request().input("NoWashing", sql.VarChar, nowashing)
    .query(`
      SELECT *
      FROM Washing_d
      WHERE NoWashing = @NoWashing
      ORDER BY NoSak
    `);

  return result.recordset.map((item) => ({
    ...item,
  }));
};

exports.createWashingCascade = async (payload) => {
  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  const header = payload?.header || {};
  const details = Array.isArray(payload?.details) ? payload.details : [];

  const NoProduksi = payload?.NoProduksi?.toString().trim() || null;
  const NoBongkarSusun = payload?.NoBongkarSusun?.toString().trim() || null;
  const NoProduksiTenggelam =
    payload?.NoProduksiTenggelam?.toString().trim() || null;

  // ---- Validasi dasar
  if (!header.IdJenisPlastik) throw badReq("IdJenisPlastik wajib diisi");
  if (!header.IdWarehouse) throw badReq("IdWarehouse wajib diisi");
  if (!header.CreateBy) throw badReq("CreateBy wajib diisi"); // business field, controller harus overwrite dari token
  if (!Array.isArray(details) || details.length === 0)
    throw badReq("Details wajib berisi minimal 1 item");

  // Mutually exclusive check
  const hasProduksi = !!NoProduksi;
  const hasBongkar = !!NoBongkarSusun;
  if (hasProduksi && hasBongkar)
    throw badReq("NoProduksi dan NoBongkarSusun tidak boleh diisi bersamaan");
  const hasTenggelam = !!NoProduksiTenggelam;
  if (hasTenggelam && (hasProduksi || hasBongkar))
    throw badReq(
      "NoProduksiTenggelam tidak boleh diisi bersamaan dengan NoProduksi/NoBongkarSusun",
    );

  // =====================================================
  // [AUDIT] Pakai actorId dari controller (token)
  // =====================================================
  const actorIdNum = Number(payload?.actorId);
  const actorId =
    Number.isFinite(actorIdNum) && actorIdNum > 0 ? actorIdNum : null;

  const requestId = String(
    payload?.requestId ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  if (!actorId)
    throw badReq(
      "actorId kosong. Controller harus inject payload.actorId dari token.",
    );

  // =====================================================
  // [DETAILS] normalize + validate sekali (NO INSERT LOOP)
  // =====================================================
  const normalizedDetails = details.map((d) => {
    const noSak = Number(d?.NoSak);
    if (!Number.isFinite(noSak) || noSak <= 0) {
      throw badReq(`NoSak tidak valid: ${d?.NoSak}`);
    }

    const berat = d?.Berat == null ? 0 : Number(d.Berat);
    if (!Number.isFinite(berat) || berat < 0) {
      throw badReq(`Berat tidak valid pada NoSak ${noSak}: ${d?.Berat}`);
    }

    return { NoSak: Math.trunc(noSak), Berat: berat };
  });

  // optional tapi recommended: cegah NoSak duplikat dalam payload
  {
    const set = new Set();
    for (const x of normalizedDetails) {
      const k = String(x.NoSak);
      if (set.has(k)) throw badReq(`NoSak duplikat di payload: ${x.NoSak}`);
      set.add(k);
    }
  }

  const detailsJson = JSON.stringify(normalizedDetails);

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    // Barang discontinue tidak boleh dibuatkan label baru (bongkar-susun boleh)
    if (!NoBongkarSusun) {
      await assertNotDiscontinued(tx, "washing", header.IdJenisPlastik);
    }

    // =====================================================
    // [AUDIT CTX] Set actor_id + request_id untuk trigger audit
    // =====================================================
    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    if (hasProduksi) await assertProduksiNotComplete(tx, NoProduksi);
    if (hasTenggelam) await assertTenggelamNotComplete(tx, NoProduksiTenggelam);

    // ===============================
    // [A] TUTUP TRANSAKSI CHECK (CREATE)
    // ===============================
    const effectiveDateCreate = resolveEffectiveDateForCreate(
      header.DateCreate,
    ); // date-only
    await assertNotLocked({
      date: effectiveDateCreate,
      runner: tx,
      action: "create washing",
      useLock: true,
    });

    // ===============================
    // 0) Auto-isi Blok & IdLokasi dari sumber kode (produksi / bongkar susun)
    // ===============================
    const needBlok = header.Blok == null || String(header.Blok).trim() === "";
    const needLokasi = header.IdLokasi == null;

    if (needBlok || needLokasi) {
      const kodeRef = hasProduksi
        ? NoProduksi
        : hasBongkar
          ? NoBongkarSusun
          : null;

      let lokasi = null;
      if (kodeRef) {
        lokasi = await getBlokLokasiFromKodeProduksi({
          kode: kodeRef,
          runner: tx,
        });
      }

      if (lokasi) {
        if (needBlok) header.Blok = lokasi.Blok;
        if (needLokasi) header.IdLokasi = lokasi.IdLokasi;
      }
    }

    // ===============================
    // 1) Generate NoWashing (PAKAI generateNextCode)
    // ===============================
    const gen = async () =>
      generateNextCode(tx, {
        tableName: "Washing_h",
        columnName: "NoWashing",
        prefix: "B.",
        width: 10,
      });

    const generatedNo = await gen();

    // 2) Double-check belum dipakai (lock supaya konsisten)
    const exist = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), generatedNo)
      .query(
        `SELECT 1 FROM Washing_h WITH (UPDLOCK, HOLDLOCK) WHERE NoWashing = @NoWashing`,
      );

    if (exist.recordset.length > 0) {
      const retryNo = await gen();
      const exist2 = await new sql.Request(tx)
        .input("NoWashing", sql.VarChar(50), retryNo)
        .query(
          `SELECT 1 FROM Washing_h WITH (UPDLOCK, HOLDLOCK) WHERE NoWashing = @NoWashing`,
        );

      if (exist2.recordset.length > 0) {
        throw conflict("Gagal generate NoWashing unik, coba lagi.");
      }
      header.NoWashing = retryNo;
    } else {
      header.NoWashing = generatedNo;
    }

    // ===============================
    // 3) Insert header
    // ===============================
    const nowDateTime = new Date();

    const insertHeaderSql = `
      INSERT INTO Washing_h (
        NoWashing, IdJenisPlastik, IdWarehouse, DateCreate, IdStatus, CreateBy, DateTimeCreate,
        Density, Moisture, Density2, Density3, Moisture2, Moisture3, Blok, IdLokasi
      )
      VALUES (
        @NoWashing, @IdJenisPlastik, @IdWarehouse,
        @DateCreate,
        @IdStatus, @CreateBy, @DateTimeCreate,
        @Density, @Moisture, @Density2, @Density3, @Moisture2, @Moisture3, @Blok, @IdLokasi
      )
    `;

    await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), header.NoWashing)
      .input("IdJenisPlastik", sql.Int, header.IdJenisPlastik)
      .input("IdWarehouse", sql.Int, header.IdWarehouse)
      .input("DateCreate", sql.Date, effectiveDateCreate)
      .input("IdStatus", sql.Int, header.IdStatus ?? 1)
      .input("CreateBy", sql.VarChar(50), header.CreateBy) // overwritten by controller
      .input("DateTimeCreate", sql.DateTime, nowDateTime)
      .input("Density", sql.Decimal(10, 3), header.Density ?? null)
      .input("Moisture", sql.Decimal(10, 3), header.Moisture ?? null)
      .input("Density2", sql.Decimal(10, 3), header.Density2 ?? null)
      .input("Density3", sql.Decimal(10, 3), header.Density3 ?? null)
      .input("Moisture2", sql.Decimal(10, 3), header.Moisture2 ?? null)
      .input("Moisture3", sql.Decimal(10, 3), header.Moisture3 ?? null)
      .input("Blok", sql.VarChar(50), header.Blok ?? null)
      .input("IdLokasi", sql.Int, header.IdLokasi ?? null)
      .query(insertHeaderSql);

    // ===============================
    // 4) Insert details (BULK)
    // ===============================
    const insertDetailsBulkSql = `
      INSERT INTO Washing_d (NoWashing, NoSak, Berat, DateUsage)
      SELECT
        @NoWashing,
        j.NoSak,
        j.Berat,
        NULL
      FROM OPENJSON(@DetailsJson)
      WITH (
        NoSak int '$.NoSak',
        Berat decimal(18,3) '$.Berat'
      ) AS j;
    `;

    await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), header.NoWashing)
      .input("DetailsJson", sql.NVarChar(sql.MAX), detailsJson)
      .query(insertDetailsBulkSql);

    const detailCount = normalizedDetails.length;

    // ===============================
    // 5) Conditional output (BULK)
    // ===============================
    let outputTarget = null;
    let outputCount = 0;

    if (hasProduksi) {
      const insertWpoBulkSql = `
        INSERT INTO WashingProduksiOutput (NoProduksi, NoWashing, NoSak)
        SELECT
          @NoProduksi,
          @NoWashing,
          j.NoSak
        FROM OPENJSON(@DetailsJson)
        WITH (NoSak int '$.NoSak') AS j;
      `;

      await new sql.Request(tx)
        .input("NoProduksi", sql.VarChar(50), NoProduksi)
        .input("NoWashing", sql.VarChar(50), header.NoWashing)
        .input("DetailsJson", sql.NVarChar(sql.MAX), detailsJson)
        .query(insertWpoBulkSql);

      outputCount = detailCount;
      outputTarget = "WashingProduksiOutput";
    } else if (hasTenggelam) {
      await new sql.Request(tx)
        .input("NoProduksi", sql.VarChar(50), NoProduksiTenggelam)
        .input("NoWashing", sql.VarChar(50), header.NoWashing)
        .input("DetailsJson", sql.NVarChar(sql.MAX), detailsJson).query(`
          INSERT INTO dbo.TenggelamProduksiOutput (NoProduksi, NoWashing, NoSak)
          SELECT @NoProduksi, @NoWashing, j.NoSak
          FROM OPENJSON(@DetailsJson)
          WITH (NoSak int '$.NoSak') AS j;
        `);

      outputCount = detailCount;
      outputTarget = "TenggelamProduksiOutput";
    } else if (hasBongkar) {
      const insertBsoBulkSql = `
        INSERT INTO BongkarSusunOutputWashing (NoBongkarSusun, NoWashing, NoSak)
        SELECT
          @NoBongkarSusun,
          @NoWashing,
          j.NoSak
        FROM OPENJSON(@DetailsJson)
        WITH (NoSak int '$.NoSak') AS j;
      `;

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), NoBongkarSusun)
        .input("NoWashing", sql.VarChar(50), header.NoWashing)
        .input("DetailsJson", sql.NVarChar(sql.MAX), detailsJson)
        .query(insertBsoBulkSql);

      outputCount = detailCount;
      outputTarget = "BongkarSusunOutputWashing";
    }

    await tx.commit();

    return {
      header: {
        NoWashing: header.NoWashing,
        IdJenisPlastik: header.IdJenisPlastik,
        IdWarehouse: header.IdWarehouse,
        IdStatus: header.IdStatus ?? 1,
        CreateBy: header.CreateBy,
        DateCreate: formatYMD(effectiveDateCreate),
        DateTimeCreate: nowDateTime,
        Density: header.Density ?? null,
        Moisture: header.Moisture ?? null,
        Density2: header.Density2 ?? null,
        Density3: header.Density3 ?? null,
        Moisture2: header.Moisture2 ?? null,
        Moisture3: header.Moisture3 ?? null,
        Blok: header.Blok ?? null,
        IdLokasi: header.IdLokasi ?? null,
      },
      counts: {
        detailsInserted: detailCount,
        outputInserted: outputCount,
      },
      outputTarget,
      audit: { actorId, requestId }, // ✅ sekarang id
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
};

exports.updateWashingCascade = async (payload) => {
  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  const NoWashing = payload?.NoWashing?.toString().trim();
  if (!NoWashing) throw badReq("NoWashing (path) wajib diisi");

  const header = payload?.header || {};
  const details = Array.isArray(payload?.details) ? payload.details : null; // null => tidak sentuh details

  const NoProduksi = payload?.NoProduksi?.toString().trim() || null;
  const NoProduksiTenggelam =
    payload?.NoProduksiTenggelam?.toString().trim() || null;

  const hasProduksi = !!NoProduksi;
  const hasTenggelam = !!NoProduksiTenggelam;

  // =====================================================
  // [AUDIT] actorId + requestId (ID only)
  // =====================================================
  const actorIdNum = Number(payload?.actorId);
  const actorId =
    Number.isFinite(actorIdNum) && actorIdNum > 0 ? actorIdNum : null;

  const requestId = String(
    payload?.requestId ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  if (!actorId)
    throw badReq(
      "actorId kosong. Controller harus inject payload.actorId dari token.",
    );

  // =====================================================
  // [DETAILS] normalize + validate untuk bulk insert (kalau details dikirim)
  // - IdLokasi boleh "-" / "" / null => dianggap kosong => fallback header.IdLokasi / null
  // =====================================================
  let normalizedDetails = null;
  let detailsJson = null;

  if (details) {
    normalizedDetails = details.map((d) => {
      const noSak = Number(d?.NoSak);
      if (!Number.isFinite(noSak) || noSak <= 0) {
        throw badReq(`NoSak tidak valid: ${d?.NoSak}`);
      }

      const berat = d?.Berat == null ? 0 : Number(d.Berat);
      if (!Number.isFinite(berat) || berat < 0) {
        throw badReq(`Berat tidak valid pada NoSak ${noSak}: ${d?.Berat}`);
      }

      const rawLok = d?.IdLokasi;
      let idLokasi = null;

      if (rawLok === undefined || rawLok === null) {
        idLokasi = header.IdLokasi ?? null;
      } else {
        const s = String(rawLok).trim();
        if (s === "" || s === "-") {
          idLokasi = header.IdLokasi ?? null;
        } else {
          const n = Number(s);
          if (!Number.isFinite(n)) {
            throw badReq(
              `IdLokasi tidak valid pada NoSak ${Math.trunc(noSak)}: ${rawLok}`,
            );
          }
          idLokasi = Math.trunc(n);
        }
      }

      if (idLokasi !== null && !Number.isFinite(Number(idLokasi))) {
        throw badReq(
          `IdLokasi tidak valid pada NoSak ${Math.trunc(noSak)}: ${rawLok}`,
        );
      }

      return {
        NoSak: Math.trunc(noSak),
        Berat: berat,
        IdLokasi: idLokasi === null ? null : Math.trunc(Number(idLokasi)),
      };
    });

    // optional: cegah NoSak duplikat
    const set = new Set();
    for (const x of normalizedDetails) {
      const k = String(x.NoSak);
      if (set.has(k)) throw badReq(`NoSak duplikat di payload: ${x.NoSak}`);
      set.add(k);
    }

    detailsJson = JSON.stringify(normalizedDetails);
  }

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    // =====================================================
    // [AUDIT CTX] Set actor_id + request_id untuk trigger audit
    // =====================================================
    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    // 0) Pastikan header exist + ambil DateCreate existing (LOCK)
    const exist = await new sql.Request(tx).input(
      "NoWashing",
      sql.VarChar(50),
      NoWashing,
    ).query(`
        SELECT TOP 1 NoWashing, DateCreate
        FROM dbo.Washing_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoWashing = @NoWashing
      `);

    if (exist.recordset.length === 0) {
      const e = new Error(`NoWashing ${NoWashing} tidak ditemukan`);
      e.statusCode = 404;
      throw e;
    }

    // Cek apakah NoWashing berasal dari BongkarSusun — jika ya, tolak edit
    const bsiCheck = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(
        `SELECT TOP 1 1 FROM dbo.BongkarSusunOutputWashing WHERE NoWashing = @NoWashing`,
      );

    if (bsiCheck.recordset.length > 0) {
      throw conflict(
        "Data tidak dapat diubah: label ini berasal dari Bongkar Susun.",
      );
    }

    const existingDateCreate = exist.recordset[0]?.DateCreate;
    const existingDateOnly = toDateOnly(existingDateCreate);

    if (hasProduksi) await assertProduksiNotComplete(tx, NoProduksi);
    if (hasTenggelam) await assertTenggelamNotComplete(tx, NoProduksiTenggelam);
    await assertLabelProduksiNotComplete(tx, NoWashing);

    // ===============================
    // [A] TUTUP TRANSAKSI CHECK (UPDATE)
    // ===============================
    await assertNotLocked({
      date: existingDateOnly,
      runner: tx,
      action: `update washing ${NoWashing}`,
      useLock: true,
    });

    // Jika client kirim DateCreate baru, cek juga
    let newDateOnly = null;
    if (header.DateCreate !== undefined) {
      if (header.DateCreate === null)
        throw badReq("DateCreate tidak boleh null pada UPDATE.");
      newDateOnly = toDateOnly(header.DateCreate);
      if (!newDateOnly) throw badReq("DateCreate tidak valid.");

      await assertNotLocked({
        date: newDateOnly,
        runner: tx,
        action: `update washing ${NoWashing} (change DateCreate)`,
        useLock: true,
      });
    }

    // 1) Update header (partial/dynamic)
    await assertLabelEditAllowed(tx, "washing", {
      headerTable: "Washing_h",
      keyCol: "NoWashing",
      key: NoWashing,
      itemCol: "IdJenisPlastik",
      newItemId: header.IdJenisPlastik,
      qty: {
        table: "Washing_d",
        column: "Berat",
        filter: "DateUsage IS NULL",
        newCount: normalizedDetails?.length,
        newTotal: normalizedDetails?.reduce((a, d) => a + (Number(d.Berat) || 0), 0),
      },
    });

    const setParts = [];
    const reqHeader = new sql.Request(tx).input(
      "NoWashing",
      sql.VarChar(50),
      NoWashing,
    );

    const { createSetIf } = require("../../../core/utils/update-diff-helper");
    const setIf = createSetIf(reqHeader, setParts);

    // use shared normalizeDecimalField from utils

    setIf("IdJenisPlastik", "IdJenisPlastik", sql.Int, header.IdJenisPlastik);
    setIf("IdWarehouse", "IdWarehouse", sql.Int, header.IdWarehouse);

    if (header.DateCreate !== undefined) {
      setIf("DateCreate", "DateCreate", sql.Date, newDateOnly);
    }

    setIf("IdStatus", "IdStatus", sql.Int, header.IdStatus);
    setIf(
      "Density",
      "Density",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Density, "Density"),
    );
    setIf(
      "Moisture",
      "Moisture",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Moisture, "Moisture"),
    );
    setIf(
      "Density2",
      "Density2",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Density2, "Density2"),
    );
    setIf(
      "Density3",
      "Density3",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Density3, "Density3"),
    );
    setIf(
      "Moisture2",
      "Moisture2",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Moisture2, "Moisture2"),
    );
    setIf(
      "Moisture3",
      "Moisture3",
      sql.Decimal(10, 3),
      normalizeDecimalField(header.Moisture3, "Moisture3"),
    );
    // setIf('Blok', 'Blok', sql.VarChar(50), header.Blok ?? null);
    // setIf('IdLokasi', 'IdLokasi', sql.Int, header.IdLokasi ?? null);

    if (setParts.length > 0) {
      await reqHeader.query(`
        UPDATE dbo.Washing_h
        SET ${setParts.join(", ")}
        WHERE NoWashing = @NoWashing
      `);
    }

    // =====================================================
    // [IMPORTANT FIX] Jika details akan diganti, output yang bergantung HARUS dihapus dulu
    // =====================================================
    if (details) {
      await new sql.Request(tx)
        .input("NoWashing", sql.VarChar(50), NoWashing)
        .query(
          `DELETE FROM dbo.WashingProduksiOutput WHERE NoWashing = @NoWashing;
           DELETE FROM dbo.TenggelamProduksiOutput WHERE NoWashing = @NoWashing;`,
        );
    }

    // 2) Replace details (DateUsage IS NULL) — BULK (kalau dikirim)
    let detailAffected = 0;

    if (details) {
      await new sql.Request(tx).input("NoWashing", sql.VarChar(50), NoWashing)
        .query(`
          DELETE FROM dbo.Washing_d
          WHERE NoWashing = @NoWashing AND DateUsage IS NULL
        `);

      const insertDetailsBulkSql = `
        INSERT INTO dbo.Washing_d (NoWashing, NoSak, Berat, DateUsage, IdLokasi)
        SELECT
          @NoWashing,
          j.NoSak,
          j.Berat,
          NULL,
          j.IdLokasi
        FROM OPENJSON(@DetailsJson)
        WITH (
          NoSak int '$.NoSak',
          Berat decimal(18,3) '$.Berat',
          IdLokasi int '$.IdLokasi'
        ) AS j;
      `;

      await new sql.Request(tx)
        .input("NoWashing", sql.VarChar(50), NoWashing)
        .input("DetailsJson", sql.NVarChar(sql.MAX), detailsJson)
        .query(insertDetailsBulkSql);

      detailAffected = normalizedDetails.length;
    }

    // 3) Conditional outputs (bulk juga)
    let outputTarget = null;
    let outputCount = 0;

    const sentAnyOutputField =
      Object.prototype.hasOwnProperty.call(payload, "NoProduksi") ||
      Object.prototype.hasOwnProperty.call(payload, "NoProduksiTenggelam");

    if (sentAnyOutputField) {
      // reset outputs (idempotent)
      await new sql.Request(tx)
        .input("NoWashing", sql.VarChar(50), NoWashing)
        .query(
          `DELETE FROM dbo.WashingProduksiOutput WHERE NoWashing = @NoWashing;
           DELETE FROM dbo.TenggelamProduksiOutput WHERE NoWashing = @NoWashing;`,
        );

      // Ambil NoSak sumber:
      let noSakJson = null;

      if (details) {
        noSakJson = JSON.stringify(
          normalizedDetails.map((x) => ({ NoSak: x.NoSak })),
        );
      } else {
        const dets = await new sql.Request(tx).input(
          "NoWashing",
          sql.VarChar(50),
          NoWashing,
        ).query(`
            SELECT NoSak
            FROM dbo.Washing_d
            WHERE NoWashing = @NoWashing AND DateUsage IS NULL
            ORDER BY NoSak
          `);

        noSakJson = JSON.stringify(
          dets.recordset.map((r) => ({ NoSak: r.NoSak })),
        );
      }

      const parsed = JSON.parse(noSakJson);
      const noSakCount = Array.isArray(parsed) ? parsed.length : 0;

      if (hasProduksi) {
        const insertWpoBulkSql = `
          INSERT INTO dbo.WashingProduksiOutput (NoProduksi, NoWashing, NoSak)
          SELECT
            @NoProduksi,
            @NoWashing,
            j.NoSak
          FROM OPENJSON(@NoSakJson)
          WITH (NoSak int '$.NoSak') AS j;
        `;

        await new sql.Request(tx)
          .input("NoProduksi", sql.VarChar(50), NoProduksi)
          .input("NoWashing", sql.VarChar(50), NoWashing)
          .input("NoSakJson", sql.NVarChar(sql.MAX), noSakJson)
          .query(insertWpoBulkSql);

        outputCount = noSakCount;
        outputTarget = "WashingProduksiOutput";
      } else if (hasTenggelam) {
        await new sql.Request(tx)
          .input("NoProduksi", sql.VarChar(50), NoProduksiTenggelam)
          .input("NoWashing", sql.VarChar(50), NoWashing)
          .input("NoSakJson", sql.NVarChar(sql.MAX), noSakJson).query(`
            INSERT INTO dbo.TenggelamProduksiOutput (NoProduksi, NoWashing, NoSak)
            SELECT @NoProduksi, @NoWashing, j.NoSak
            FROM OPENJSON(@NoSakJson)
            WITH (NoSak int '$.NoSak') AS j;
          `);

        outputCount = noSakCount;
        outputTarget = "TenggelamProduksiOutput";
      }
    }

    await tx.commit();

    return {
      header: {
        NoWashing,
        ...header,
        existingDateCreate: formatYMD(existingDateOnly),
        ...(newDateOnly ? { newDateCreate: formatYMD(newDateOnly) } : {}),
      },
      counts: {
        detailsAffected: detailAffected,
        outputInserted: outputCount,
      },
      outputTarget,
      audit: { actorId, requestId }, // ✅ ID only
      note: details
        ? "Details (yang DateUsage IS NULL) diganti sesuai payload (bulk). Output dependent direset dulu untuk menghindari FK."
        : "Details tidak diubah.",
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
};

exports.deleteWashingCascade = async (payload) => {
  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  // payload bisa string (legacy) atau object
  const NoWashing =
    typeof payload === "string"
      ? String(payload || "").trim()
      : String(payload?.NoWashing || payload?.nowashing || "").trim();

  if (!NoWashing) throw badReq("NoWashing wajib diisi");

  // =====================================================
  // [AUDIT] actorId + requestId (ID only)
  // =====================================================
  // ✅ rekomendasi: wajib object supaya audit jelas
  const actorIdNum =
    typeof payload === "object" ? Number(payload?.actorId) : NaN;
  const actorId =
    Number.isFinite(actorIdNum) && actorIdNum > 0 ? actorIdNum : null;

  const requestId =
    typeof payload === "object"
      ? String(
          payload?.requestId ||
            `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        )
      : String(`${Date.now()}-${Math.random().toString(16).slice(2)}`);

  // 🔒 delete sebaiknya wajib actorId (kalau tidak, audit bisa jatuh ke SUSER_SNAME())
  if (!actorId)
    throw badReq(
      "actorId kosong. Controller harus inject payload.actorId dari token.",
    );

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    // =====================================================
    // [AUDIT CTX] Set actor_id + request_id untuk trigger audit
    // =====================================================
    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    // 0) pastikan exist + lock + ambil DateCreate existing
    const headRes = await new sql.Request(tx).input(
      "NoWashing",
      sql.VarChar(50),
      NoWashing,
    ).query(`
        SELECT TOP 1 NoWashing, DateCreate
        FROM dbo.Washing_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoWashing = @NoWashing
      `);

    if (headRes.recordset.length === 0) {
      const e = new Error(`NoWashing ${NoWashing} tidak ditemukan`);
      e.statusCode = 404;
      throw e;
    }

    const existingDateCreate = headRes.recordset[0]?.DateCreate;
    const existingDateOnly = toDateOnly(existingDateCreate);

    await assertLabelProduksiNotComplete(tx, NoWashing);

    // ===============================
    // [A] TUTUP TRANSAKSI CHECK (DELETE)
    // ===============================
    await assertNotLocked({
      date: existingDateOnly,
      runner: tx,
      action: `delete washing ${NoWashing}`,
      useLock: true,
    });

    // 1) cek apakah ada detail terpakai
    const used = await new sql.Request(tx).input(
      "NoWashing",
      sql.VarChar(50),
      NoWashing,
    ).query(`
        SELECT TOP 1 1
        FROM dbo.Washing_d WITH (UPDLOCK, HOLDLOCK)
        WHERE NoWashing = @NoWashing AND DateUsage IS NOT NULL
      `);

    if (used.recordset.length > 0) {
      throw conflict(
        "Label washing ini sudah digunakan pada proses produksi, jadi tidak bisa dihapus.",
      );
    }

    // 2) hapus output dulu (hindari FK)
    const delWpo = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(
        `DELETE FROM dbo.WashingProduksiOutput WHERE NoWashing = @NoWashing`,
      );

    await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(
        `DELETE FROM dbo.TenggelamProduksiOutput WHERE NoWashing = @NoWashing`,
      );

    const delBso = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(
        `DELETE FROM dbo.BongkarSusunOutputWashing WHERE NoWashing = @NoWashing`,
      );

    // 3) hapus semua details (yg belum terpakai)
    const delDet = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(
        `DELETE FROM dbo.Washing_d WHERE NoWashing = @NoWashing AND DateUsage IS NULL`,
      );

    // 4) hapus header
    const delHead = await new sql.Request(tx)
      .input("NoWashing", sql.VarChar(50), NoWashing)
      .query(`DELETE FROM dbo.Washing_h WHERE NoWashing = @NoWashing`);

    await tx.commit();

    return {
      NoWashing,
      docDateCreate: formatYMD(existingDateOnly),
      deleted: {
        header: delHead.rowsAffected?.[0] ?? 0,
        details: delDet.rowsAffected?.[0] ?? 0,
        outputs: {
          WashingProduksiOutput: delWpo.rowsAffected?.[0] ?? 0,
          BongkarSusunOutputWashing: delBso.rowsAffected?.[0] ?? 0,
        },
      },
      audit: { actorId, requestId }, // ✅ ID only
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}

    // mapping FK error jika ada constraint lain di DB -> pesan ramah user
    if (e.number === 547) {
      e.statusCode = 409;
      const raw = String(e.message || "");
      if (/stockopp?name/i.test(raw)) {
        e.message =
          "Label washing ini sudah tercatat pada Stock Opname, jadi tidak bisa dihapus.";
      } else {
        e.message =
          "Label washing ini masih terhubung dengan data lain, jadi tidak bisa dihapus.";
      }
    }
    throw e;
  }
};

exports.incrementHasBeenPrinted = async (payload) => {
  const NoWashing = String(payload?.NoWashing || "").trim();
  if (!NoWashing) throw badReq("NoWashing wajib diisi");

  const actorIdNum = Number(payload?.actorId);
  const actorId =
    Number.isFinite(actorIdNum) && actorIdNum > 0 ? actorIdNum : null;
  if (!actorId) {
    throw badReq(
      "actorId kosong. Controller harus inject payload.actorId dari token.",
    );
  }

  const requestId = String(
    payload?.requestId ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    const rs = await new sql.Request(tx).input(
      "NoWashing",
      sql.VarChar(50),
      NoWashing,
    ).query(`
        DECLARE @out TABLE (
          NoWashing varchar(50),
          HasBeenPrinted int
        );

        UPDATE dbo.Washing_h
        SET HasBeenPrinted = ISNULL(HasBeenPrinted, 0) + 1
        OUTPUT
          INSERTED.NoWashing,
          INSERTED.HasBeenPrinted
        INTO @out
        WHERE NoWashing = @NoWashing;

        SELECT NoWashing, HasBeenPrinted
        FROM @out;
      `);

    const row = rs.recordset?.[0] || null;
    if (!row) {
      const e = new Error(`NoWashing ${NoWashing} tidak ditemukan`);
      e.statusCode = 404;
      throw e;
    }

    await tx.commit();

    return {
      NoWashing: row.NoWashing,
      HasBeenPrinted: row.HasBeenPrinted,
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
};
