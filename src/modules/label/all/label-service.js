const { sql, poolPromise } = require("../../../core/config/db");
const { formatDate } = require("../../../core/utils/date-helper");
const {
  applyAuditContext,
} = require("../../../core/utils/db-audit-context");

const KATEGORI_LABELS = {
  bahanbaku: "Bahan Baku",
  washing: "Washing",
  broker: "Broker",
  crusher: "Crusher",
  bonggolan: "Bonggolan",
  gilingan: "Gilingan",
  mixer: "Mixer",
  furniturewip: "Furniture WIP",
  barangjadi: "Barang Jadi",
  reject: "Reject",
};

// CTE semua kategori + Qty & Berat (partial-aware sesuai spesifikasi).
// Diekstrak jadi fungsi supaya bisa dipakai ulang oleh getLabelSummaryByCode
// tanpa duplikasi ~300 baris SQL.
function _buildLabelsCTE() {
  return `
;WITH
A AS ( -- Bahan Baku (partial-aware)
  SELECT
    LabelCode = CAST(p.NoBahanBaku AS NVARCHAR(50)) + '-' + CAST(p.NoPallet AS NVARCHAR(10)),
    DateCreate = h.DateCreate,
    NamaJenis  = jp.Jenis,
    KodeKategori = N'bahanbaku',
    Kategori   = N'Bahan Baku',
    Uom        = N'sak',
    Blok       = p.Blok,
    IdLokasi   = p.IdLokasi,
    Qty        = ISNULL(bbAgg.TotalPcs, 0),
    Berat      = ISNULL(bbAgg.TotalBerat, 0)
  FROM dbo.BahanBakuPallet_h p
  JOIN dbo.BahanBaku_h h ON h.NoBahanBaku = p.NoBahanBaku
  LEFT JOIN dbo.MstJenisPlastik jp ON jp.IdJenisPlastik = p.IdJenisPlastik
  LEFT JOIN (
      SELECT 
          d.NoBahanBaku,
          d.NoPallet,
          COUNT(*) AS TotalPcs,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Berat,0) - ISNULL(p.TotalPartial,0)
                  ELSE ISNULL(d.Berat,0)
              END
          ) AS TotalBerat
      FROM dbo.BahanBaku_d d
      LEFT JOIN (
          SELECT NoBahanBaku, NoPallet, NoSak, SUM(ISNULL(Berat,0)) AS TotalPartial
          FROM dbo.BahanBakuPartial
          GROUP BY NoBahanBaku, NoPallet, NoSak
      ) p ON d.NoBahanBaku = p.NoBahanBaku AND d.NoPallet = p.NoPallet AND d.NoSak = p.NoSak
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoBahanBaku, d.NoPallet
  ) bbAgg ON bbAgg.NoBahanBaku = p.NoBahanBaku AND bbAgg.NoPallet = p.NoPallet
  WHERE EXISTS (
    SELECT 1 FROM dbo.BahanBaku_d d
    WHERE d.NoBahanBaku = p.NoBahanBaku AND d.NoPallet = p.NoPallet AND d.DateUsage IS NULL
  )
),
B AS ( -- Washing (no partial)
  SELECT
    LabelCode = wh.NoWashing,
    DateCreate = wh.DateCreate,
    NamaJenis  = jp.Jenis,
    KodeKategori = N'washing',
    Kategori   = N'Washing',
    Uom        = N'sak',
    Blok       = wh.Blok,
    IdLokasi   = wh.IdLokasi,
    Qty        = ISNULL(wAgg.TotalPcs,0),
    Berat      = ISNULL(wAgg.TotalBerat,0)
  FROM dbo.Washing_h wh
  LEFT JOIN dbo.MstJenisPlastik jp ON jp.IdJenisPlastik = wh.IdJenisPlastik
  LEFT JOIN (
      SELECT wd.NoWashing, COUNT(*) AS TotalPcs, SUM(ISNULL(wd.Berat,0)) AS TotalBerat
      FROM dbo.Washing_d wd
      WHERE wd.DateUsage IS NULL
      GROUP BY wd.NoWashing
  ) wAgg ON wAgg.NoWashing = wh.NoWashing
  WHERE EXISTS (
    SELECT 1 FROM dbo.Washing_d wd
    WHERE wd.NoWashing = wh.NoWashing AND wd.DateUsage IS NULL
  )
),
D AS ( -- Broker (partial-aware)
  SELECT
    LabelCode = bh.NoBroker,
    DateCreate = bh.DateCreate,
    NamaJenis  = jp.Jenis,
    KodeKategori = N'broker',
    Kategori   = N'Broker',
    Uom        = N'sak',
    Blok       = bh.Blok,
    IdLokasi   = bh.IdLokasi,
    Qty        = ISNULL(bAgg.TotalPcs,0),
    Berat      = ISNULL(bAgg.TotalBerat,0)
  FROM dbo.Broker_h bh
  LEFT JOIN dbo.MstJenisPlastik jp ON jp.IdJenisPlastik = bh.IdJenisPlastik
  LEFT JOIN (
      SELECT 
          d.NoBroker,
          COUNT(*) AS TotalPcs,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Berat,0) - ISNULL(p.TotalPartial,0)
                  ELSE ISNULL(d.Berat,0)
              END
          ) AS TotalBerat
      FROM dbo.Broker_d d
      LEFT JOIN (
          SELECT NoBroker, NoSak, SUM(Berat) AS TotalPartial
          FROM dbo.BrokerPartial
          GROUP BY NoBroker, NoSak
      ) p ON d.NoBroker = p.NoBroker AND d.NoSak = p.NoSak
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoBroker
  ) bAgg ON bAgg.NoBroker = bh.NoBroker
  WHERE EXISTS (
    SELECT 1 FROM dbo.Broker_d bd
    WHERE bd.NoBroker = bh.NoBroker AND bd.DateUsage IS NULL
  )
),
F AS ( -- Crusher (header only)
  SELECT
    LabelCode = c.NoCrusher,
    DateCreate = c.DateCreate,
    NamaJenis  = mc.NamaCrusher,
    KodeKategori = N'crusher',
    Kategori   = N'Crusher',
    Uom        = N'kg',
    Blok       = c.Blok,
    IdLokasi   = c.IdLokasi,
    Qty        = NULL,
    Berat      = ISNULL(c.Berat,0)
  FROM dbo.Crusher c
  LEFT JOIN dbo.MstCrusher mc ON mc.IdCrusher = c.IdCrusher
  WHERE c.DateUsage IS NULL
),
M AS ( -- Bonggolan (header only)
  SELECT
    LabelCode = b.NoBonggolan,
    DateCreate = b.DateCreate,
    NamaJenis  = mb.NamaBonggolan,
    KodeKategori = N'bonggolan',
    Kategori   = N'Bonggolan',
    Uom        = N'kg',
    Blok       = b.Blok,
    IdLokasi   = b.IdLokasi,
    Qty        = NULL,
    Berat      = ISNULL(b.Berat,0)
  FROM dbo.Bonggolan b
  LEFT JOIN dbo.MstBonggolan mb ON mb.IdBonggolan = b.IdBonggolan
  WHERE b.DateUsage IS NULL
),
V AS ( -- Gilingan (partial-aware, agregat dari tabel Gilingan + GilinganPartial)
  SELECT
    LabelCode  = g.NoGilingan,
    DateCreate = g.DateCreate,
    NamaJenis  = mg.NamaGilingan,
    KodeKategori = N'gilingan',
    Kategori   = N'Gilingan',
    Uom        = N'kg',
    Blok       = g.Blok,
    IdLokasi   = g.IdLokasi,
    Qty        = ISNULL(vAgg.TotalPcs,0),
    Berat      = ISNULL(vAgg.TotalBerat,0)
  FROM dbo.Gilingan g
  LEFT JOIN dbo.MstGilingan mg ON mg.IdGilingan = g.IdGilingan
  LEFT JOIN (
      SELECT 
          d.NoGilingan,
          COUNT(*) AS TotalPcs,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Berat,0) - ISNULL(p.TotalPartial,0)
                  ELSE ISNULL(d.Berat,0)
              END
          ) AS TotalBerat
      FROM dbo.Gilingan d
      LEFT JOIN (
          SELECT NoGilingan, SUM(Berat) AS TotalPartial
          FROM dbo.GilinganPartial
          GROUP BY NoGilingan
      ) p ON d.NoGilingan = p.NoGilingan
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoGilingan
  ) vAgg ON vAgg.NoGilingan = g.NoGilingan
  WHERE g.DateUsage IS NULL
),
H AS ( -- Mixer (partial-aware)
  SELECT
    LabelCode = mh.NoMixer,
    DateCreate = mh.DateCreate,
    NamaJenis  = mm.Jenis,
    KodeKategori = N'mixer',
    Kategori   = N'Mixer',
    Uom        = N'sak',
    Blok       = mh.Blok,
    IdLokasi   = mh.IdLokasi, 
    Qty        = ISNULL(hAgg.TotalPcs,0),
    Berat      = ISNULL(hAgg.TotalBerat,0)
  FROM dbo.Mixer_h mh
  LEFT JOIN dbo.MstMixer mm ON mm.IdMixer = mh.IdMixer
  LEFT JOIN (
      SELECT 
          d.NoMixer,
          COUNT(*) AS TotalPcs,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Berat,0) - ISNULL(p.TotalPartial,0)
                  ELSE ISNULL(d.Berat,0)
              END
          ) AS TotalBerat
      FROM dbo.Mixer_d d
      LEFT JOIN (
          SELECT NoMixer, NoSak, SUM(Berat) AS TotalPartial
          FROM dbo.MixerPartial
          GROUP BY NoMixer, NoSak
      ) p ON d.NoMixer = p.NoMixer AND d.NoSak = p.NoSak
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoMixer
  ) hAgg ON hAgg.NoMixer = mh.NoMixer
  WHERE EXISTS (
    SELECT 1 FROM dbo.Mixer_d md
    WHERE md.NoMixer = mh.NoMixer AND md.DateUsage IS NULL
  )
),
BB AS ( -- FurnitureWIP (partial-aware Pcs)
  SELECT
    LabelCode = fw.NoFurnitureWIP,
    DateCreate = fw.DateCreate,
    NamaJenis  = mcw.Nama,
    KodeKategori = N'furniturewip',
    Kategori   = N'Furniture WIP',
    Uom        = N'pcs',
    Blok       = fw.Blok,
    IdLokasi   = fw.IdLokasi,
    Qty        = ISNULL(bbAgg.TotalPcs,0),
    Berat      = NULL
  FROM dbo.FurnitureWIP fw
  LEFT JOIN dbo.MstCabinetWIP mcw ON mcw.IdCabinetWIP = fw.IdFurnitureWIP
  LEFT JOIN (
      SELECT 
          d.NoFurnitureWIP,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Pcs,0) - ISNULL(p.TotalPartialPcs,0)
                  ELSE ISNULL(d.Pcs,0)
              END
          ) AS TotalPcs,
          SUM(ISNULL(d.Berat,0)) AS TotalBerat
      FROM dbo.FurnitureWIP d
      LEFT JOIN (
          SELECT NoFurnitureWIP, SUM(Pcs) AS TotalPartialPcs
          FROM dbo.FurnitureWIPPartial
          GROUP BY NoFurnitureWIP
      ) p ON d.NoFurnitureWIP = p.NoFurnitureWIP
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoFurnitureWIP
  ) bbAgg ON bbAgg.NoFurnitureWIP = fw.NoFurnitureWIP
  WHERE fw.DateUsage IS NULL
),
BA AS ( -- BarangJadi (partial-aware Pcs)
  SELECT
    LabelCode = bj.NoBJ,
    DateCreate = bj.DateCreate,
    NamaJenis  = mbj.NamaBJ,
    KodeKategori = N'barangjadi',
    Kategori   = N'Barang Jadi',
    Uom        = N'pcs',
    Blok       = bj.Blok,
    IdLokasi   = bj.IdLokasi,
    Qty        = ISNULL(baAgg.TotalPcs,0),
    Berat      = NULL
  FROM dbo.BarangJadi bj
  LEFT JOIN dbo.MstBarangJadi mbj ON mbj.IdBJ = bj.IdBJ
  LEFT JOIN (
      SELECT 
          d.NoBJ,
          SUM(
              CASE 
                  WHEN d.IsPartial = 1 
                      THEN ISNULL(d.Pcs,0) - ISNULL(p.TotalPartialPcs,0)
                  ELSE ISNULL(d.Pcs,0)
              END
          ) AS TotalPcs,
          SUM(ISNULL(d.Berat,0)) AS TotalBerat
      FROM dbo.BarangJadi d
      LEFT JOIN (
          SELECT NoBJ, SUM(Pcs) AS TotalPartialPcs
          FROM dbo.BarangJadiPartial
          GROUP BY NoBJ
      ) p ON d.NoBJ = p.NoBJ
      WHERE d.DateUsage IS NULL
      GROUP BY d.NoBJ
  ) baAgg ON baAgg.NoBJ = bj.NoBJ
  WHERE bj.DateUsage IS NULL
),
BF AS ( -- Reject (header only)
  SELECT
    LabelCode  = r.NoReject,
    DateCreate = r.DateCreate,
    NamaJenis  = mr.NamaReject,
    KodeKategori = N'reject',
    Kategori   = N'Reject',
    Uom        = N'kg',
    Blok       = r.Blok,
    IdLokasi   = r.IdLokasi,
    Qty        = NULL,
    Berat      = ISNULL(r.Berat,0)
  FROM dbo.RejectV2 r
  LEFT JOIN dbo.MstReject mr ON mr.IdReject = r.IdReject
  WHERE r.DateUsage IS NULL
)
`;
}

// union semua kategori (dipakai bareng _buildLabelsCTE())
const _ALL_LABELS_UNION = `
  SELECT * FROM A
  UNION ALL SELECT * FROM B
  UNION ALL SELECT * FROM D
  UNION ALL SELECT * FROM F
  UNION ALL SELECT * FROM M
  UNION ALL SELECT * FROM V
  UNION ALL SELECT * FROM H
  UNION ALL SELECT * FROM BB
  UNION ALL SELECT * FROM BA
  UNION ALL SELECT * FROM BF
`;

/**
 * Ambil ringkasan 1 label (jenis, kategori, uom, qty/berat, blok, idLokasi)
 * lewat CTE generik yang sama dipakai getAllLabels. Return null kalau label
 * tidak ditemukan/tidak available (DateUsage sudah terisi).
 */
async function getLabelSummaryByCode(labelCode) {
  const code = String(labelCode || "").trim();
  if (!code) return null;

  const pool = await poolPromise;
  const query = `
${_buildLabelsCTE()}
SELECT TOP 1 LabelCode, NamaJenis, KodeKategori, Kategori, Uom, Blok, IdLokasi,
       ISNULL(Qty,0)   AS Qty,
       ISNULL(Berat,0) AS Berat
FROM (${_ALL_LABELS_UNION}) AS X
WHERE LabelCode = @LabelCode
`;

  const res = await pool
    .request()
    .input("LabelCode", sql.NVarChar(50), code)
    .query(query);

  return res.recordset[0] || null;
}

async function getAllLabels(
  page = 1,
  limit = 50,
  kategori = null,
  idlokasi = null,
  blok = null,
) {
  const pool = await poolPromise;
  const offset = (page - 1) * limit;

  const cte = _buildLabelsCTE();
  let filterUnion = _ALL_LABELS_UNION;
  if (kategori) {
    switch ((kategori || "").toLowerCase()) {
      case "bahanbaku":
        filterUnion = "SELECT * FROM A";
        break;
      case "washing":
        filterUnion = "SELECT * FROM B";
        break;
      case "broker":
        filterUnion = "SELECT * FROM D";
        break;
      case "crusher":
        filterUnion = "SELECT * FROM F";
        break;
      case "bonggolan":
        filterUnion = "SELECT * FROM M";
        break;
      case "gilingan":
        filterUnion = "SELECT * FROM V";
        break;
      case "mixer":
        filterUnion = "SELECT * FROM H";
        break;
      case "furniturewip":
        filterUnion = "SELECT * FROM BB";
        break;
      case "barangjadi":
        filterUnion = "SELECT * FROM BA";
        break;
      case "reject":
        filterUnion = "SELECT * FROM BF";
        break;
    }
  }

  // filter lokasi (pakai parameter agar aman)
  let lokasiWhere = "";
  if (idlokasi && blok) {
    lokasiWhere = "WHERE IdLokasi = @IdLokasi AND Blok = @Blok";
  } else if (idlokasi) {
    lokasiWhere = "WHERE IdLokasi = @IdLokasi";
  } else if (blok) {
    lokasiWhere = "WHERE Blok = @Blok";
  }

  // DATA (paged)
  const dataQuery = `
${cte}
SELECT LabelCode, DateCreate, NamaJenis, KodeKategori, Kategori, Uom, Blok, IdLokasi,
       ISNULL(Qty,0)   AS Qty,
       ISNULL(Berat,0) AS Berat
FROM (${filterUnion}) AS X
${lokasiWhere}
ORDER BY DateCreate DESC, LabelCode DESC
OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY;
`;

  // COUNT total baris (untuk pagination)
  const countQuery = `
${cte}
SELECT COUNT(*) AS TotalCount
FROM (${filterUnion}) AS AllData
${lokasiWhere};
`;

  // SUM totalQty & totalBerat (keseluruhan hasil filter, bukan per halaman)
  const sumQuery = `
${cte}
SELECT 
  SUM(ISNULL(Qty,0))   AS TotalQty,
  SUM(ISNULL(Berat,0)) AS TotalBerat
FROM (${filterUnion}) AS AllData
${lokasiWhere};
`;

  const dataReq = pool.request();
  const countReq = pool.request();
  const sumReq = pool.request();
  if (idlokasi) {
    dataReq.input("IdLokasi", sql.NVarChar, idlokasi);
    countReq.input("IdLokasi", sql.NVarChar, idlokasi);
    sumReq.input("IdLokasi", sql.NVarChar, idlokasi);
  }

  if (blok) {
    dataReq.input("Blok", sql.NVarChar(3), blok);
    countReq.input("Blok", sql.NVarChar(3), blok);
    sumReq.input("Blok", sql.NVarChar(3), blok);
  }

  const [dataResult, countResult, sumResult] = await Promise.all([
    dataReq.query(dataQuery),
    countReq.query(countQuery),
    sumReq.query(sumQuery),
  ]);

  const data = dataResult.recordset.map((r) => {
    const item = {
      ...r,
      ...(r.DateCreate && { DateCreate: formatDate(r.DateCreate) }),
    };

    if (
      ["furniturewip", "barangjadi"].includes(
        (r.KodeKategori || "").toLowerCase(),
      )
    ) {
      delete item.Berat;
    }

    return item;
  });

  const total = countResult.recordset[0]?.TotalCount || 0;
  const totalQty = sumResult.recordset[0]?.TotalQty || 0;
  const totalBerat = sumResult.recordset[0]?.TotalBerat || 0;

  const kategoriKey = (kategori || "").toLowerCase();
  const kategoriLabel = kategori
    ? KATEGORI_LABELS[kategoriKey] || kategori
    : "semua";

  return {
    // ✅ metadata baru (lebih ramah UI)
    success: true,
    message: `Data label${kategori ? ` (${kategori})` : ""} berhasil diambil`,
    kodeKategori: kategori || "semua",
    kategori: kategoriLabel,
    blok: blok || "semua",
    idlokasi: idlokasi || "semua",
    totalData: total, // alias dari total
    currentPage: page, // alias dari page
    totalPages: Math.ceil(total / limit),
    perPage: limit, // alias dari limit

    // ✅ agregat baru
    totalQty,
    totalBerat,

    // ✅ payload data
    data,

    // ✅ field legacy (biar backward-compatible)
    total, // = totalData
    page, // = currentPage
    limit, // = perPage
  };
}

// =====================
// Helper: mapping kolom nomor label per prefix
// =====================
function getLabelColumn(prefix) {
  switch (prefix) {
    case "A": // handled khusus (gabungan NoBahanBaku-NoPallet)
    case "AB":
      return null;
    case "B":
      return "NoWashing";
    case "D":
      return "NoBroker";
    case "F":
      return "NoCrusher";
    case "M":
      return "NoBonggolan";
    case "V":
      return "NoGilingan";
    case "H":
      return "NoMixer";
    case "BB":
      return "NoFurnitureWIP";
    case "BA":
      return "NoBJ";
    case "BF":
      return "NoReject";
    // Barang Dagang & Bahan Pendukung: header-only satu baris = satu label.
    case "BD":
      return "NoBarangDagang";
    case "BP":
      return "NoBahanPendukung";
    default:
      return "NoLabel";
  }
}

// =====================
// Helper: query cek ketersediaan (DateUsage)
// return SQL yang mengembalikan: Blok, IdLokasi, Available (bit)
// =====================
function getAvailabilityCheckSQL(prefix, tableName) {
  switch (prefix) {
    // DETAIL-BASED: valid bila MASIH ADA detail DateUsage IS NULL
    case "A": // BahanBakuPallet_h + BahanBaku_d
    case "AB":
      return `
        SELECT TOP 1
          p.Blok, p.IdLokasi, p.IdWarehouse,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM dbo.BahanBaku_d d
              WHERE d.NoBahanBaku = p.NoBahanBaku
                AND d.NoPallet = p.NoPallet
                AND d.DateUsage IS NULL
            ) THEN CAST(1 AS bit) ELSE CAST(0 AS bit)
          END AS Available
        FROM dbo.BahanBakuPallet_h p
        WHERE (CAST(p.NoBahanBaku AS NVARCHAR(50)) + '-' + CAST(p.NoPallet AS NVARCHAR(10))) = @LabelCode
      `;
    case "B": // Washing_h + Washing_d
      return `
        SELECT TOP 1
          h.Blok, h.IdLokasi, h.IdWarehouse,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM dbo.Washing_d d
              WHERE d.NoWashing = h.NoWashing
                AND d.DateUsage IS NULL
            ) THEN CAST(1 AS bit) ELSE CAST(0 AS bit)
          END AS Available
        FROM dbo.Washing_h h
        WHERE h.NoWashing = @LabelCode
      `;
    case "D": // Broker_h + Broker_d
      return `
        SELECT TOP 1
          h.Blok, h.IdLokasi, h.IdWarehouse,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM dbo.Broker_d d
              WHERE d.NoBroker = h.NoBroker
                AND d.DateUsage IS NULL
            ) THEN CAST(1 AS bit) ELSE CAST(0 AS bit)
          END AS Available
        FROM dbo.Broker_h h
        WHERE h.NoBroker = @LabelCode
      `;
    case "H": // Mixer_h + Mixer_d
      return `
        SELECT TOP 1
          h.Blok, h.IdLokasi, h.IdWarehouse,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM dbo.Mixer_d d
              WHERE d.NoMixer = h.NoMixer
                AND d.DateUsage IS NULL
            ) THEN CAST(1 AS bit) ELSE CAST(0 AS bit)
          END AS Available
        FROM dbo.Mixer_h h
        WHERE h.NoMixer = @LabelCode
      `;

    // HEADER-ONLY: valid bila header.DateUsage IS NULL
    case "F": // Crusher
      return `
        SELECT TOP 1
          c.Blok, c.IdLokasi, c.IdWarehouse,
          CASE WHEN c.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.Crusher c
        WHERE c.NoCrusher = @LabelCode
      `;
    case "M": // Bonggolan
      return `
        SELECT TOP 1
          b.Blok, b.IdLokasi, b.IdWarehouse,
          CASE WHEN b.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.Bonggolan b
        WHERE b.NoBonggolan = @LabelCode
      `;
    case "V": // Gilingan (dipakai sebagai header di implementasi kamu)
      return `
        SELECT TOP 1
          g.Blok, g.IdLokasi, g.IdWarehouse,
          CASE WHEN g.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.Gilingan g
        WHERE g.NoGilingan = @LabelCode
      `;
    case "BB": // FurnitureWIP (header)
      return `
        SELECT TOP 1
          fw.Blok, fw.IdLokasi, fw.IdWarehouse,
          CASE WHEN fw.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.FurnitureWIP fw
        WHERE fw.NoFurnitureWIP = @LabelCode
      `;
    case "BA": // BarangJadi (header)
      return `
        SELECT TOP 1
          bj.Blok, bj.IdLokasi, bj.IdWarehouse,
          CASE WHEN bj.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.BarangJadi bj
        WHERE bj.NoBJ = @LabelCode
      `;
    case "BF": // RejectV2 (header)
      return `
        SELECT TOP 1
          r.Blok, r.IdLokasi, r.IdWarehouse,
          CASE WHEN r.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.RejectV2 r
        WHERE r.NoReject = @LabelCode
      `;
    // BarangDagang & BahanPendukung tidak punya kolom IdWarehouse (keduanya
    // tidak melacak gudang), jadi IdWarehouse di-cast NULL. Nilai sebenarnya
    // tetap dibaca dari MstBlok di updateLabelLocation().
    case "BD": // BarangDagang (header)
      return `
        SELECT TOP 1
          b.Blok, b.IdLokasi, CAST(NULL AS int) AS IdWarehouse,
          CASE WHEN b.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.BarangDagang b
        WHERE b.NoBarangDagang = @LabelCode
      `;
    case "BP": // BahanPendukung (header)
      return `
        SELECT TOP 1
          b.Blok, b.IdLokasi, CAST(NULL AS int) AS IdWarehouse,
          CASE WHEN b.DateUsage IS NULL AND ISNULL(b.Qty, 0) > 0
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM dbo.BahanPendukung b
        WHERE b.NoBahanPendukung = @LabelCode
      `;
    default:
      // fallback generic (anggap header-only punya kolom DateUsage & labelCol)
      const labelCol = getLabelColumn(prefix) || "NoLabel";
      return `
        SELECT TOP 1
          h.Blok, h.IdLokasi, h.IdWarehouse,
          CASE WHEN h.DateUsage IS NULL
               THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS Available
        FROM ${tableName} h
        WHERE ${labelCol} = @LabelCode
      `;
  }
}

// =====================
// Helper: cek apakah label sedang IN_TRANSIT di Goods Transfer, yaitu ada scan
// di dbo.GoodsTransferItemScan_d dengan IsReceived = 0 (sudah discan pengirim,
// belum diterima penerima).
// (dipakai untuk mengunci label agar tidak bisa di-mapping/dipakai produksi lain)
// =====================
async function isLabelInTransit(labelCode, runner) {
  const pool = runner || (await poolPromise);
  const res = await pool
    .request()
    .input("LabelCode", sql.VarChar(50), labelCode).query(`
      SELECT TOP 1 1 AS Found
      FROM dbo.GoodsTransferItemScan_d
      WHERE LabelCode = @LabelCode AND IsReceived = 0
    `);
  return res.recordset.length > 0;
}

// =====================
// UPDATE lokasi + validasi ketersediaan (DateUsage)
// =====================
// TODO: aktifkan kembali precondition kategori/jenis (MstLokasiJenis) setelah data master siap.
const ENABLE_KATEGORI_JENIS_PRECONDITION = false;

// Mapping prefix label -> nama tabel header (dipakai update lokasi & riwayat lokasi)
function resolveLabelTable(prefix) {
  switch (prefix) {
    case "A":
    case "AB":
      return "dbo.BahanBakuPallet_h";
    case "B":
      return "dbo.Washing_h";
    case "D":
      return "dbo.Broker_h";
    case "F":
      return "dbo.Crusher";
    case "M":
      return "dbo.Bonggolan";
    case "V":
      return "dbo.Gilingan";
    case "H":
      return "dbo.Mixer_h";
    case "BB":
      return "dbo.FurnitureWIP";
    case "BA":
      return "dbo.BarangJadi";
    case "BF":
      return "dbo.RejectV2";
    case "BD":
      return "dbo.BarangDagang";
    case "BP":
      return "dbo.BahanPendukung";
    default:
      return null;
  }
}

async function updateLabelLocation(
  labelCode,
  idLokasi,
  blok,
  idUsername,
  actorUsername = null,
  requestId = null,
) {
  const pool = await poolPromise;

  // helper
  const toIntOrNull = (v) =>
    v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v);
  const normBlok = (v) => (v ?? "").toString().trim().toUpperCase();

  // Validasi minimal
  const idLokasiInt = toIntOrNull(idLokasi);
  if (idLokasiInt === null) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      message: "idLokasi wajib angka (INT)",
    };
  }
  const blokNorm = normBlok(blok);
  if (!blokNorm) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      message: "blok wajib diisi",
    };
  }

  // Normalisasi prefix
  const parts = String(labelCode).split(".");
  const prefix = (parts[0] || "").toUpperCase();

  // Mapping tabel berdasarkan prefix
  const tableName = resolveLabelTable(prefix);
  if (!tableName) {
    return {
      success: false,
      code: "UNKNOWN_PREFIX",
      message: `Prefix ${prefix} tidak dikenali untuk nomor label ${labelCode}`,
    };
  }

  const labelCol =
    prefix === "A" || prefix === "AB"
      ? "(CAST(NoBahanBaku AS NVARCHAR(50)) + '-' + CAST(NoPallet AS NVARCHAR(10)))"
      : getLabelColumn(prefix); // pastikan helper ini ada

  // ========= 1) CEK: label ada + status Available (berdasarkan DateUsage) =========
  const availabilitySQL = getAvailabilityCheckSQL(prefix, tableName); // pastikan helper ini ada

  const availRes = await pool
    .request()
    .input("LabelCode", sql.NVarChar(50), labelCode)
    .query(availabilitySQL);

  if (availRes.recordset.length === 0) {
    return {
      success: false,
      code: "NOT_FOUND",
      message: `Nomor label ${labelCode} tidak ditemukan di tabel ${tableName}`,
    };
  }

  const beforeBlok = availRes.recordset[0].Blok ?? null;
  const beforeIdLokasi = toIntOrNull(availRes.recordset[0].IdLokasi);
  const available = !!availRes.recordset[0].Available;

  // IdWarehouse dihitung dari MstBlok (relasi Blok->Warehouse yang sebenarnya),
  // bukan dari kolom IdWarehouse pada tabel label yang bisa basi/tidak sinkron.
  const beforeWarehouseRes = await pool
    .request()
    .input("Blok", sql.VarChar(100), normBlok(beforeBlok)).query(`
      SELECT TOP 1 IdWarehouse FROM dbo.MstBlok WHERE Blok = @Blok
    `);
  const beforeIdWarehouse = toIntOrNull(
    beforeWarehouseRes.recordset[0]?.IdWarehouse,
  );

  if (!available) {
    return {
      success: false,
      code: "ALREADY_USED",
      message: `Label ${labelCode} sudah terpakai!`,
    };
  }

  // ========= 1.1) GUARD: label sedang dalam proses Goods Transfer =========
  if (await isLabelInTransit(labelCode, pool)) {
    return {
      success: false,
      code: "LABEL_IN_TRANSIT",
      message: `Label ${labelCode} sedang dalam proses Goods Transfer, tidak bisa di-mapping`,
    };
  }

  // ========= 1.2) GUARD: tujuan tidak boleh lintas warehouse (harus lewat Goods Transfer) =========
  const targetWarehouseRes = await pool
    .request()
    .input("Blok", sql.VarChar(100), blokNorm).query(`
      SELECT TOP 1 IdWarehouse FROM dbo.MstBlok WHERE Blok = @Blok
    `);
  const targetIdWarehouse = toIntOrNull(
    targetWarehouseRes.recordset[0]?.IdWarehouse,
  );

  if (
    targetIdWarehouse !== null &&
    beforeIdWarehouse !== null &&
    targetIdWarehouse !== beforeIdWarehouse
  ) {
    // Lintas warehouse. Dikecualikan dari kewajiban Goods Transfer HANYA bila
    // kedua warehouse berada di "site" (grup) yang sama:
    // dbo.MstWarehouse.IdWarehouseGroup keduanya NON-NULL dan SAMA.
    const groupRes = await pool
      .request()
      .input("WhBefore", sql.Int, beforeIdWarehouse)
      .input("WhTarget", sql.Int, targetIdWarehouse).query(`
        SELECT IdWarehouse, IdWarehouseGroup
        FROM dbo.MstWarehouse
        WHERE IdWarehouse IN (@WhBefore, @WhTarget)
      `);

    const groupByWarehouse = new Map(
      (groupRes.recordset || []).map((r) => [
        Number(r.IdWarehouse),
        toIntOrNull(r.IdWarehouseGroup),
      ]),
    );
    const beforeGroup = groupByWarehouse.get(beforeIdWarehouse) ?? null;
    const targetGroup = groupByWarehouse.get(targetIdWarehouse) ?? null;

    const sameSite =
      beforeGroup !== null &&
      targetGroup !== null &&
      beforeGroup === targetGroup;

    if (!sameSite) {
      return {
        success: false,
        code: "CROSS_WAREHOUSE_NOT_ALLOWED",
        message: `Pindah lintas warehouse harus melalui Goods Transfer`,
      };
    }
    // sameSite === true -> lanjut sebagai mapping move biasa (tanpa Goods Transfer)
  }

  // ========= 1.5) GUARD: jika tidak ada perubahan, hentikan di sini =========
  const sameBlok = normBlok(beforeBlok) === blokNorm;
  const sameLokasi =
    Number(beforeIdLokasi ?? null) === Number(idLokasiInt ?? null);

  if (sameBlok && sameLokasi) {
    return {
      success: true,
      code: "NO_CHANGE",
      message: `Label ini telah di ${blokNorm}${idLokasiInt}`,
      updated: {
        labelCode,
        beforeBlok,
        beforeIdLokasi,
        afterBlok: blokNorm,
        afterIdLokasi: idLokasiInt,
        idUsername,
      },
    };
  }

  if (ENABLE_KATEGORI_JENIS_PRECONDITION) {
    // ========= 1.6) PRECONDITION: kategori/jenis label harus terdaftar di MstLokasiJenis lokasi tujuan =========
    const isSafeSqlIdentifier = (v) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(v || "").trim());

    const kategoriPrefix = prefix === "AB" ? "A" : prefix;
    const kategoriRes = await pool
      .request()
      .input("Prefix", sql.VarChar(20), kategoriPrefix).query(`
      SELECT TOP 1 IdKategori, NamaKolomIdJenisDiLabel
      FROM dbo.MstKategori WITH (NOLOCK)
      WHERE REPLACE(UPPER(PrefixLabel), '.', '') = UPPER(@Prefix)
        AND ISNULL(Enable, 1) = 1;
    `);

    const kategori = kategoriRes.recordset?.[0] || null;
    const jenisCol = kategori
      ? String(kategori.NamaKolomIdJenisDiLabel || "").trim()
      : "";
    if (!kategori || !isSafeSqlIdentifier(jenisCol)) {
      return {
        success: false,
        code: "CONFIG_ERROR",
        message: `Kategori untuk label ${labelCode} tidak ditemukan/terkonfigurasi di MstKategori`,
      };
    }

    const jenisRes = await pool
      .request()
      .input("LabelCode", sql.NVarChar(50), labelCode).query(`
      SELECT TOP 1 ${jenisCol} AS IdJenis
      FROM ${tableName}
      WHERE ${labelCol} = @LabelCode;
    `);

    const idJenisLabel = toIntOrNull(jenisRes.recordset?.[0]?.IdJenis);
    if (idJenisLabel === null) {
      return {
        success: false,
        code: "CONFIG_ERROR",
        message: `Jenis label ${labelCode} tidak dapat ditentukan`,
      };
    }

    const lokasiJenisRes = await pool
      .request()
      .input("Blok", sql.VarChar(100), blokNorm)
      .input("IdLokasi", sql.Int, idLokasiInt)
      .input("IdKategori", sql.Int, kategori.IdKategori)
      .input("IdJenis", sql.Int, idJenisLabel).query(`
      SELECT TOP 1 1 AS Found
      FROM dbo.MstLokasiJenis
      WHERE Blok = @Blok AND IdLokasi = @IdLokasi
        AND IdKategori = @IdKategori AND IdJenis = @IdJenis;
    `);

    if (!lokasiJenisRes.recordset.length) {
      return {
        success: false,
        code: "LOKASI_NOT_ALLOWED",
        message: `Lokasi ${blokNorm}${idLokasiInt} tidak diizinkan untuk kategori/jenis label ${labelCode}`,
      };
    }
  }

  // ========= 2) UPDATE lokasi (IdLokasi INT selalu) =========
  const updateQuery = `
    UPDATE ${tableName}
    SET 
      IdLokasi = @IdLokasi,
      Blok     = @Blok
    WHERE ${labelCol} = @LabelCode
  `;

  // Set audit context (actor + requestId) pada connection yang sama supaya
  // trigger dbo.AuditTrail mencatat siapa yang memindahkan label.
  // Tanpa ini, trigger jatuh ke SESSION_CONTEXT sisa connection pool atau
  // SUSER_SNAME() sehingga Actor pada riwayat perpindahan lokasi bisa 'sa'
  // atau user lain.
  const updateReq = pool
    .request()
    .input("LabelCode", sql.NVarChar(50), labelCode)
    .input("IdLokasi", sql.Int, idLokasiInt)
    .input("Blok", sql.VarChar(10), blokNorm); // naikkan ke 10 jika blok >3 char

  const actorIdNum = Number(idUsername);
  if (Number.isFinite(actorIdNum) && actorIdNum > 0) {
    try {
      await applyAuditContext(updateReq, {
        actorId: Math.trunc(actorIdNum),
        actorUsername: actorUsername || null,
        requestId: requestId || undefined,
      });
    } catch (err) {
      // Audit context bersifat best-effort: jangan menggagalkan update lokasi.
      console.error("Gagal set audit context update lokasi:", err.message);
    }
  }

  const updateRes = await updateReq.query(updateQuery);


  if ((updateRes.rowsAffected?.[0] || 0) === 0) {
    return {
      success: false,
      code: "UPDATE_FAILED",
      message: `Gagal update lokasi label ${labelCode}`,
    };
  }

  // KodeLokasi tujuan untuk pesan sukses (display-only); best-effort,
  // kegagalan lookup jatuh ke gabungan Blok+IdLokasi seperti sebelumnya.
  let kodeLokasi = null;
  try {
    const kodeRes = await pool
      .request()
      .input("lokBlok", sql.VarChar, blokNorm)
      .input("lokId", sql.Int, idLokasiInt).query(`
        SELECT TOP 1 KodeLokasi FROM dbo.MstLokasi
        WHERE Blok = @lokBlok AND IdLokasi = @lokId
      `);
    kodeLokasi = kodeRes?.recordset?.[0]?.KodeLokasi ?? null;
  } catch (_) {
    kodeLokasi = null;
  }
  const tujuanDisplay =
    kodeLokasi && String(kodeLokasi).trim()
      ? String(kodeLokasi).trim()
      : `${blokNorm}${idLokasiInt}`;

  return {
    success: true,
    message: `Lokasi label ${labelCode} berhasil diupdate ke ${tujuanDisplay}`,
    updated: {
      labelCode,
      beforeBlok,
      beforeIdLokasi,
      afterBlok: blokNorm,
      afterIdLokasi: idLokasiInt,
      kodeLokasi,
      afterKodeLokasi: kodeLokasi,
      idUsername,
    },
  };
}

// =====================
// Riwayat perpindahan Blok/IdLokasi suatu label (dari dbo.AuditTrail)
// =====================
async function getLabelLocationHistory(labelCode) {
  const pool = await poolPromise;

  const parts = String(labelCode).split(".");
  const prefix = (parts[0] || "").toUpperCase();

  const tableName = resolveLabelTable(prefix);
  if (!tableName) {
    return {
      success: false,
      code: "UNKNOWN_PREFIX",
      message: `Prefix ${prefix} tidak dikenali untuk nomor label ${labelCode}`,
    };
  }

  if (prefix === "A" || prefix === "AB") {
    return {
      success: false,
      code: "NOT_SUPPORTED",
      message: `Riwayat perpindahan lokasi untuk label bahan-baku (${labelCode}) belum didukung karena tabel BahanBakuPallet_h belum memiliki trigger audit`,
    };
  }

  const pkField = getLabelColumn(prefix);
  const auditTableName = tableName.replace(/^dbo\./i, "");

  const result = await pool
    .request()
    .input("TableName", sql.NVarChar(128), auditTableName)
    .input("LabelCode", sql.NVarChar(50), labelCode).query(`
      SELECT
        a.AuditId,
        a.EventTime,
        a.Actor,
        u.Username AS ActorUsername,
        a.RequestId,
        JSON_VALUE(a.OldData, '$.Blok') AS BeforeBlok,
        TRY_CONVERT(int, JSON_VALUE(a.OldData, '$.IdLokasi')) AS BeforeIdLokasi,
        JSON_VALUE(a.NewData, '$.Blok') AS AfterBlok,
        TRY_CONVERT(int, JSON_VALUE(a.NewData, '$.IdLokasi')) AS AfterIdLokasi,
        bl.KodeLokasi AS BeforeKodeLokasi,
        al.KodeLokasi AS AfterKodeLokasi,
        --_key Blok tidak ada_ = nilai Blok TIDAK dilaporkan pada event tsb.
        -- (SQL Server: FOR JSON PATH tanpa INCLUDE_NULL_VALUES menghapus key null)
        -- Ini yang membuat entry QC lama tampak "blok dihapus" padahal tidak.
        CASE WHEN JSON_PATH_EXISTS(a.OldData, '$.Blok') = 1 THEN 1 ELSE 0 END AS BeforeHasBlok,
        CASE WHEN JSON_PATH_EXISTS(a.NewData, '$.Blok') = 1 THEN 1 ELSE 0 END AS AfterHasBlok
      FROM dbo.AuditTrail a
      LEFT JOIN dbo.MstUsername u ON u.IdUsername = TRY_CONVERT(int, a.Actor)
      LEFT JOIN dbo.MstLokasi bl
        ON bl.Blok = JSON_VALUE(a.OldData, '$.Blok')
        AND bl.IdLokasi = TRY_CONVERT(int, JSON_VALUE(a.OldData, '$.IdLokasi'))
      LEFT JOIN dbo.MstLokasi al
        ON al.Blok = JSON_VALUE(a.NewData, '$.Blok')
        AND al.IdLokasi = TRY_CONVERT(int, JSON_VALUE(a.NewData, '$.IdLokasi'))
      WHERE a.TableName = @TableName
        AND a.Action = 'UPDATE'
        AND JSON_VALUE(a.PK, '$.${pkField}') = @LabelCode
      ORDER BY a.EventTime ASC, a.AuditId ASC
    `);

  // Carry-forward: kalau key "Blok" tidak ada di JSON (Blok = NULL saat event
  // itu tercatat), nilai Blok dianggap "tidak dilaporkan" → memakai nilai
  // Blok terakhir yang diketahui, bukan dianggap blok dihapus.
  // Efeknya: entry hasil bug update-QC (yang mengosongkan Blok) tidak lagi
  // muncul sebagai perpindahan lokasi palsu.
  let lastBlok = null;
  const history = [];
  for (const r of result.recordset || []) {
    const beforeBlok = r.BeforeHasBlok ? (r.BeforeBlok ?? null) : lastBlok;
    // key tidak ada → Blok tidak berubah pada event ini
    const afterBlok = r.AfterHasBlok ? (r.AfterBlok ?? null) : beforeBlok;
    lastBlok = afterBlok;

    const beforeIdLokasi = r.BeforeIdLokasi ?? null;
    const afterIdLokasi = r.AfterIdLokasi ?? null;

    // Skip event yang tidak benar-benar memindahkan label.
    if (beforeBlok === afterBlok && beforeIdLokasi === afterIdLokasi) {
      continue;
    }

    history.push({
      eventTime: r.EventTime,
      actorId: r.Actor,
      // Actor non-numerik (mis. fallback SQL login 'sa' saat audit context
      // tidak ter-set) tidak punya baris di MstUsername -> pakai Actor
      // apa adanya supaya perpindahan tetap terlihat pelakunya di UI.
      actorUsername: r.ActorUsername || r.Actor || null,
      requestId: r.RequestId,
      beforeBlok,
      beforeIdLokasi,
      beforeKodeLokasi: r.BeforeKodeLokasi ?? null,
      afterBlok,
      afterIdLokasi,
      afterKodeLokasi: r.AfterKodeLokasi ?? null,
    });
  }

  return {
    success: true,
    message: history.length
      ? `Riwayat perpindahan lokasi label ${labelCode} berhasil diambil`
      : `Belum ada riwayat perpindahan lokasi untuk label ${labelCode}`,
    labelCode,
    history,
  };
}

async function getAllLabelsV2(
  page = 1,
  limit = 50,
  kategori = null,
  idlokasi = null,
  blok = null,
) {
  const pool = await poolPromise;
  const offset = (page - 1) * limit;

  const katResult = await pool.request().query(`
    SELECT k.KodeKategori, k.NamaKategori, k.PrefixLabel,
           k.NamaTableJenis, k.NamaKolomIdJenis, k.NamaKolomNamaJenis,
           k.NamaTableLabel, k.NamaKolomNoLabel, k.NamaKolomIdJenisDiLabel,
           u.NamaUOM
    FROM [dbo].[MstKategori] k
    LEFT JOIN [dbo].[MstUOM] u ON u.IdUOM = k.IdUOM
    WHERE ISNULL(k.Enable, 1) = 1
  `);
  const kategoriList = katResult.recordset || [];

  const isSafe = (v) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(v || "").trim());

  function escapeId(v) {
    const s = String(v || "").trim();
    return isSafe(s) ? s : null;
  }

  const allSubqueries = [];

  for (const kat of kategoriList) {
    if (kategori && kat.KodeKategori !== kategori) continue;

    const tbl = escapeId(kat.NamaTableLabel);
    const colNo = escapeId(kat.NamaKolomNoLabel);
    const prefix = (kat.PrefixLabel || "").replace(".", "").trim();
    if (!tbl || !colNo) continue;

    const kode = kat.KodeKategori;
    const q = (s) => String(s ?? "").replace(/'/g, "''");

    const jenisTbl = escapeId(kat.NamaTableJenis);
    const jenisIdCol = escapeId(kat.NamaKolomIdJenis);
    const jenisNameCol = escapeId(kat.NamaKolomNamaJenis);
    const jenisIdDiLabel = escapeId(kat.NamaKolomIdJenisDiLabel);
    const hasJenis = Boolean(
      jenisTbl && jenisIdCol && jenisNameCol && jenisIdDiLabel,
    );

    function jenisJoin(alias) {
      if (!hasJenis)
        return { join: "", select: ", NULL AS IdJenis, NULL AS NamaJenis" };
      return {
        join: ` LEFT JOIN [dbo].[${jenisTbl}] j ON j.${jenisIdCol} = ${alias}.${jenisIdDiLabel}`,
        select: `, ${alias}.${jenisIdDiLabel} AS IdJenis, j.${jenisNameCol} AS NamaJenis`,
      };
    }

    let sub;

    if (["bahanbaku", "bahanbakupakai"].includes(kode)) {
      const j = jenisJoin("p");
      sub = `
        SELECT
          CAST(p.${colNo} AS NVARCHAR(50)) + '-' + CAST(p.NoPallet AS NVARCHAR(10)) AS LabelCode,
          h.DateCreate, p.Blok AS Blok, p.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          ISNULL(bbAgg.TotalPcs, 0) AS Qty,
          ISNULL(bbAgg.TotalBerat, 0) AS Berat${j.select}
        FROM [dbo].[${tbl}] p
        JOIN [dbo].[BahanBaku_h] h ON h.NoBahanBaku = p.NoBahanBaku
        LEFT JOIN (
          SELECT
              d.NoBahanBaku, d.NoPallet,
              COUNT(*) AS TotalPcs,
              SUM(
                CASE WHEN d.IsPartial = 1
                  THEN CASE WHEN ISNULL(d.Berat,0)-ISNULL(bp.TotalPartial,0) < 0 THEN 0
                       ELSE ISNULL(d.Berat,0)-ISNULL(bp.TotalPartial,0) END
                  ELSE ISNULL(d.Berat,0)
                END
              ) AS TotalBerat
          FROM [dbo].[BahanBaku_d] d
          LEFT JOIN (
            SELECT NoBahanBaku, NoPallet, NoSak, SUM(ISNULL(Berat,0)) AS TotalPartial
            FROM [dbo].[BahanBakuPartial]
            GROUP BY NoBahanBaku, NoPallet, NoSak
          ) bp ON bp.NoBahanBaku = d.NoBahanBaku AND bp.NoPallet = d.NoPallet AND bp.NoSak = d.NoSak
          WHERE d.DateUsage IS NULL
          GROUP BY d.NoBahanBaku, d.NoPallet
        ) bbAgg ON bbAgg.NoBahanBaku = p.NoBahanBaku AND bbAgg.NoPallet = p.NoPallet${j.join}
        WHERE EXISTS (SELECT 1 FROM [dbo].[BahanBaku_d] d WHERE d.NoBahanBaku = p.NoBahanBaku AND d.NoPallet = p.NoPallet AND d.DateUsage IS NULL)`;
    } else if (["washing", "broker", "mixer"].includes(kode)) {
      const detailTbl = tbl.replace(/_h$/, "_d");
      const detailTblSafe = escapeId(detailTbl);
      if (!detailTblSafe) continue;
      const j = jenisJoin("h");
      // Broker & Mixer punya tabel partial (sak pecahan); Washing tidak.
      const hasPartialTable = ["broker", "mixer"].includes(kode);
      const partialTbl = escapeId(tbl.replace(/_h$/, "") + "Partial");
      const beratExpr =
        hasPartialTable && partialTbl
          ? `SUM(
               CASE WHEN d.IsPartial = 1
                 THEN CASE WHEN ISNULL(d.Berat,0)-ISNULL(pp.TotalPartial,0) < 0 THEN 0
                      ELSE ISNULL(d.Berat,0)-ISNULL(pp.TotalPartial,0) END
                 ELSE ISNULL(d.Berat,0)
               END
             )`
          : `SUM(ISNULL(d.Berat, 0))`;
      const partialJoin =
        hasPartialTable && partialTbl
          ? `LEFT JOIN (
               SELECT ${colNo}, NoSak, SUM(ISNULL(Berat,0)) AS TotalPartial
               FROM [dbo].[${partialTbl}]
               GROUP BY ${colNo}, NoSak
             ) pp ON pp.${colNo} = d.${colNo} AND pp.NoSak = d.NoSak`
          : "";
      sub = `
        SELECT
          h.${colNo} AS LabelCode,
          h.DateCreate, h.Blok AS Blok, h.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          ISNULL(agg.TotalPcs, 0) AS Qty,
          ISNULL(agg.TotalBerat, 0) AS Berat${j.select}
        FROM [dbo].[${tbl}] h
        LEFT JOIN (
          SELECT d.${colNo}, COUNT(*) AS TotalPcs, ${beratExpr} AS TotalBerat
          FROM [dbo].[${detailTblSafe}] d
          ${partialJoin}
          WHERE d.DateUsage IS NULL
          GROUP BY d.${colNo}
        ) agg ON agg.${colNo} = h.${colNo}${j.join}
        WHERE EXISTS (SELECT 1 FROM [dbo].[${detailTblSafe}] d WHERE d.${colNo} = h.${colNo} AND d.DateUsage IS NULL)`;
    } else if (kode === "gilingan") {
      const j = jenisJoin("h");
      sub = `
        SELECT
          h.${colNo} AS LabelCode,
          h.DateCreate, h.Blok AS Blok, h.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          ISNULL(agg.TotalPcs, 0) AS Qty,
          ISNULL(agg.TotalBerat, 0) AS Berat${j.select}
        FROM [dbo].[${tbl}] h
        LEFT JOIN (
          SELECT
              d.${colNo}, COUNT(*) AS TotalPcs,
              SUM(
                CASE WHEN d.IsPartial = 1
                  THEN CASE WHEN ISNULL(d.Berat,0)-ISNULL(gp.TotalPartial,0) < 0 THEN 0
                       ELSE ISNULL(d.Berat,0)-ISNULL(gp.TotalPartial,0) END
                  ELSE ISNULL(d.Berat,0)
                END
              ) AS TotalBerat
          FROM [dbo].[${tbl}] d
          LEFT JOIN (
            SELECT ${colNo}, SUM(ISNULL(Berat,0)) AS TotalPartial
            FROM [dbo].[GilinganPartial]
            GROUP BY ${colNo}
          ) gp ON gp.${colNo} = d.${colNo}
          WHERE d.DateUsage IS NULL
          GROUP BY d.${colNo}
        ) agg ON agg.${colNo} = h.${colNo}${j.join}
        WHERE h.DateUsage IS NULL`;
    } else if (["furniturewip", "barangjadi"].includes(kode)) {
      const j = jenisJoin("h");
      const partialTbl = kode === "furniturewip" ? "FurnitureWIPPartial" : "BarangJadiPartial";
      sub = `
        SELECT
          h.${colNo} AS LabelCode,
          h.DateCreate, h.Blok AS Blok, h.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          ISNULL(agg.TotalPcs, 0) AS Qty,
          0 AS Berat${j.select}
        FROM [dbo].[${tbl}] h
        LEFT JOIN (
          SELECT
              d.${colNo},
              SUM(
                CASE WHEN d.IsPartial = 1
                  THEN CASE WHEN ISNULL(d.Pcs,0)-ISNULL(pp.TotalPartialPcs,0) < 0 THEN 0
                       ELSE ISNULL(d.Pcs,0)-ISNULL(pp.TotalPartialPcs,0) END
                  ELSE ISNULL(d.Pcs,0)
                END
              ) AS TotalPcs
          FROM [dbo].[${tbl}] d
          LEFT JOIN (
            SELECT ${colNo}, SUM(ISNULL(Pcs,0)) AS TotalPartialPcs
            FROM [dbo].[${partialTbl}]
            GROUP BY ${colNo}
          ) pp ON pp.${colNo} = d.${colNo}
          WHERE d.DateUsage IS NULL
          GROUP BY d.${colNo}
        ) agg ON agg.${colNo} = h.${colNo}${j.join}
        WHERE h.DateUsage IS NULL`;
    } else if (kode === "reject") {
      const j = jenisJoin("t");
      sub = `
        SELECT
          t.${colNo} AS LabelCode,
          t.DateCreate, t.Blok AS Blok, t.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          0 AS Qty,
          CASE WHEN ISNULL(t.Berat,0)-ISNULL(rp.TotalPartialBerat,0) < 0 THEN 0
               ELSE ISNULL(t.Berat,0)-ISNULL(rp.TotalPartialBerat,0) END AS Berat${j.select}
        FROM [dbo].[${tbl}] t
        LEFT JOIN (
          SELECT ${colNo}, SUM(ISNULL(Berat,0)) AS TotalPartialBerat
          FROM [dbo].[RejectV2Partial]
          GROUP BY ${colNo}
        ) rp ON rp.${colNo} = t.${colNo}${j.join}
        WHERE t.DateUsage IS NULL`;
    } else if (["barangdagang", "bahanpendukung"].includes(kode)) {
      const j = jenisJoin("t");
      sub = `
        SELECT
          t.${colNo} AS LabelCode,
          t.CreatedAt AS DateCreate, t.Blok AS Blok, t.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          ISNULL(t.Qty, 0) AS Qty,
          0 AS Berat${j.select}
        FROM [dbo].[${tbl}] t${j.join}
        WHERE t.DateUsage IS NULL`;
    } else {
      const j = jenisJoin("t");
      sub = `
        SELECT
          t.${colNo} AS LabelCode,
          t.DateCreate, t.Blok AS Blok, t.IdLokasi AS IdLokasi,
          CAST(N'${q(prefix)}' AS NVARCHAR(10)) AS Prefix,
          CAST(N'${q(kat.NamaKategori)}' AS NVARCHAR(100)) AS Kategori,
          CAST(N'${q(kat.NamaUOM)}' AS NVARCHAR(10)) AS NamaUOM,
          0 AS Qty,
          ISNULL(t.Berat, 0) AS Berat${j.select}
        FROM [dbo].[${tbl}] t${j.join}
        WHERE t.DateUsage IS NULL`;
    }

    if (blok) {
      sub += ` AND Blok = @Blok`;
    }
    if (idlokasi) {
      sub += ` AND IdLokasi = @IdLokasi`;
    }

    allSubqueries.push(sub);
  }

  if (allSubqueries.length === 0) {
    return { data: [], total: 0, page, limit, totalPages: 0 };
  }

  const union = allSubqueries.join("\nUNION ALL\n");

  const countQuery = `
    SELECT COUNT(*) AS TotalCount
    FROM (${union}) AS AllLabels
  `;

  const dataQuery = `
    SELECT LabelCode, DateCreate, Blok, IdLokasi, Prefix, Kategori, NamaUOM, Qty, Berat, IdJenis, NamaJenis
    FROM (${union}) AS AllLabels
    ORDER BY DateCreate ASC, LabelCode ASC
    OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY;
  `;

  const dataReq = pool.request();
  const countReq = pool.request();

  if (blok) {
    dataReq.input("Blok", sql.NVarChar(100), blok);
    countReq.input("Blok", sql.NVarChar(100), blok);
  }
  if (idlokasi) {
    dataReq.input("IdLokasi", sql.Int, parseInt(idlokasi));
    countReq.input("IdLokasi", sql.Int, parseInt(idlokasi));
  }

  const [dataResult, countResult] = await Promise.all([
    dataReq.query(dataQuery),
    countReq.query(countQuery),
  ]);

  const raw = dataResult.recordset || [];

  let totalQty = 0;
  let totalBerat = 0;
  const data = raw.map((r) => {
    if (r.NamaUOM === "kg") {
      r.Qty = 0;
      totalBerat += Number(r.Berat ?? 0);
    } else if (r.NamaUOM === "pcs") {
      r.Berat = 0;
      totalQty += Number(r.Qty ?? 0);
    } else {
      totalQty += Number(r.Qty ?? 0);
      totalBerat += Number(r.Berat ?? 0);
    }
    return r;
  });

  const total = countResult.recordset[0]?.TotalCount || 0;

  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    totalQty,
    totalBerat,
  };
}

module.exports = {
  getAllLabels,
  getAllLabelsV2,
  updateLabelLocation,
  getLabelLocationHistory,
  resolveLabelTable,
  getLabelColumn,
  getAvailabilityCheckSQL,
  isLabelInTransit,
  getLabelSummaryByCode,
};
