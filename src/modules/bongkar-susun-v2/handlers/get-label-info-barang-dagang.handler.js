const { sql, poolPromise } = require("../../../core/config/db");
const { badReq, notFound, conflict } = require("../../../core/utils/http-error");

// Label barang dagang (BD.) tidak ber-sak: satu label = satu nomor dengan satu
// Qty. Sisa qty = Qty - SUM(BarangDagangPartial.Qty), rumus yang sama dipakai
// penjualan & retur-v3 (parent tidak pernah di-decrement).
//
// Label yang SUDAH pernah dipecah (IsPartial = 1) tetap boleh dipakai: operator
// memakai sisanya, sisa itulah yang dikembalikan di `pcs`.
exports.getLabelInfoBarangDagang = async (labelCode) => {
  const code = String(labelCode || "").trim();
  if (!code) throw badReq("labelCode wajib diisi");

  const pool = await poolPromise;
  const res = await pool.request().input("No", sql.VarChar(50), code).query(`
    SELECT
      b.NoBarangDagang,
      b.IdBarangDagang,
      md.NamaBarangDagang,
      b.IdSupplier,
      sup.NmSupplier AS NamaSupplier,
      b.DateUsage,
      b.IsPartial,
      b.CreatedAt,
      b.CreateBy,
      ISNULL(b.Qty, 0) AS TotalQty,
      ISNULL(CAST(b.HasBeenPrinted AS int), 0) AS HasBeenPrinted,
      CASE
        WHEN ISNULL(b.Qty, 0) - ISNULL(p.TotalPartialQty, 0) < 0 THEN 0
        ELSE ISNULL(b.Qty, 0) - ISNULL(p.TotalPartialQty, 0)
      END AS SisaQty
    FROM dbo.BarangDagang b
    LEFT JOIN dbo.MstBarangDagang md ON md.IdBarangDagang = b.IdBarangDagang
    LEFT JOIN dbo.MstSupplier sup ON sup.IdSupplier = b.IdSupplier
    LEFT JOIN (
      SELECT NoBarangDagang, SUM(ISNULL(Qty, 0)) AS TotalPartialQty
      FROM dbo.BarangDagangPartial
      GROUP BY NoBarangDagang
    ) p ON p.NoBarangDagang = b.NoBarangDagang
    WHERE b.NoBarangDagang = @No
  `);

  const row = res.recordset?.[0];
  if (!row) throw notFound(`Label ${code} tidak ditemukan`);

  if (row.DateUsage) {
    throw conflict(`Label ${row.NoBarangDagang} sudah terpakai`);
  }

  const sisa = Number(row.SisaQty || 0);
  if (sisa <= 0) {
    throw conflict(`Label ${row.NoBarangDagang} sudah habis, tidak ada qty tersisa`);
  }

  return {
    labelCode: row.NoBarangDagang,
    category: "barangDagang",
    dateCreate: row.CreatedAt,
    idJenis: row.IdBarangDagang,
    namaJenis: row.NamaBarangDagang,
    idSupplier: row.IdSupplier,
    namaSupplier: row.NamaSupplier,
    // Sisa qty yang masih tersedia (bukan Qty asli kalau label sudah dipecah).
    // Dinamai `pcs` supaya klien memakai jalur kategori-pcs yang sama dengan
    // barangJadi / furnitureWip.
    pcs: sisa,
    totalPcs: Number(row.TotalQty || 0),
    isPartial: row.IsPartial === true || row.IsPartial === 1,
    hasBeenPrinted: row.HasBeenPrinted ?? 0,
    createBy: row.CreateBy,
  };
};
