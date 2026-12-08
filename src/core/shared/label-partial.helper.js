const { sql } = require("../config/db");
const { generateNextCode } = require("../utils/sequence-code-helper");

// Konfigurasi per-kategori untuk memecah label fisik jadi partial. Dipakai
// bareng oleh modul yang scan label & butuh "partial consumption" (penjualan,
// retur-v3). Key = kodeKategori ('barangjadi' | 'furniturewip' |
// 'barangdagang') — string yang sama persis dipakai semua modul pemakai.
// parentQtyColumn: nama kolom qty pada parent (default 'Pcs'; barang dagang
// memakai 'Qty'). Parent TIDAK PERNAH di-decrement — sisa stok dihitung
// on-the-fly dari parentQty - SUM(partial).
const PARTIAL_CONFIG = {
  furniturewip: {
    parentTable: "FurnitureWIP",
    parentColumn: "NoFurnitureWIP",
    jenisColumn: "IDFurnitureWIP",
    partialTable: "FurnitureWIPPartial",
    partialColumn: "NoFurnitureWIPPartial",
    partialParentColumn: "NoFurnitureWIP",
    partialPrefix: "BC.",
  },
  barangjadi: {
    parentTable: "BarangJadi",
    parentColumn: "NoBJ",
    jenisColumn: "IdBJ",
    partialTable: "BarangJadiPartial",
    partialColumn: "NoBJPartial",
    partialParentColumn: "NoBJ",
    partialPrefix: "BL.",
  },
  barangdagang: {
    parentTable: "BarangDagang",
    parentColumn: "NoBarangDagang",
    jenisColumn: "IdBarangDagang",
    parentQtyColumn: "Qty",
    partialTable: "BarangDagangPartial",
    partialColumn: "NoBarangDagangPartial",
    partialParentColumn: "NoBarangDagang",
    partialQtyColumn: "Qty",
    partialPrefix: "BO.",
  },
};

// Lock parent label row (belum pernah fully-consumed) + hitung sisa pcs
// yang masih tersedia (qty parent dikurangi total yang sudah dipecah jadi
// partial sebelumnya — baik oleh modul lain maupun oleh modul pemanggil).
async function lockParentAndAvailablePcs(tx, category, noLabel) {
  const cfg = PARTIAL_CONFIG[category];
  const qtyColumn = cfg.parentQtyColumn || "Pcs";

  const parentRes = await new sql.Request(tx).input(
    "NoLabel",
    sql.VarChar(50),
    noLabel,
  ).query(`
      SELECT ${cfg.parentColumn} AS NoLabel, ${cfg.jenisColumn} AS IdJenis, ${qtyColumn} AS ParentPcs, IsPartial
      FROM dbo.${cfg.parentTable} WITH (UPDLOCK, HOLDLOCK)
      WHERE ${cfg.parentColumn} = @NoLabel AND DateUsage IS NULL
    `);
  const parent = parentRes.recordset?.[0];
  if (!parent) return null;

  const partialQtyColumn = cfg.partialQtyColumn || "Pcs";
  const partialRes = await new sql.Request(tx).input(
    "NoLabel",
    sql.VarChar(50),
    noLabel,
  ).query(`
      SELECT ISNULL(SUM(${partialQtyColumn}), 0) AS PartialPcs
      FROM dbo.${cfg.partialTable} WITH (UPDLOCK, HOLDLOCK)
      WHERE ${cfg.partialParentColumn} = @NoLabel
    `);
  const partialPcs = Number(partialRes.recordset?.[0]?.PartialPcs || 0);
  const parentPcs = Number(parent.ParentPcs || 0);
  // Pcs kolom partial bertipe float di DB meski nilainya selalu bulat —
  // bulatkan supaya tidak ada sisa desimal mengambang saat dikonversi ke
  // sql.Int di query lain.
  const availablePcs = Math.max(Math.round(parentPcs - partialPcs), 0);

  return { ...parent, parentPcs, availablePcs };
}

// Tandai parent fully-consumed (dipakai saat availablePcs habis dalam 1x scan).
// usageDate: tanggal dokumen pemakai; kalau kosong, pakai tanggal sekarang.
async function markParentFullyUsed(tx, category, noLabel, usageDate = null) {
  const cfg = PARTIAL_CONFIG[category];
  const res = await new sql.Request(tx)
    .input("NoLabel", sql.VarChar(50), noLabel)
    .input("UsageDate", sql.Date, usageDate).query(`
      UPDATE dbo.${cfg.parentTable}
      SET DateUsage = ISNULL(@UsageDate, GETDATE())
      WHERE ${cfg.parentColumn} = @NoLabel AND DateUsage IS NULL
    `);
  return res.rowsAffected?.[0] || 0;
}

// Pecah [pcs] dari parent jadi baris partial baru — parent qty TIDAK
// dikurangi (konvensi yang sama dipakai modul lain: sisa pcs parent
// dihitung on-the-fly dari qty - SUM(partial)), parent hanya ditandai
// IsPartial=1 dan DateUsage TETAP NULL (sisanya masih bisa dipakai lagi).
async function createPartial(tx, category, noLabel, pcs) {
  const cfg = PARTIAL_CONFIG[category];

  const gen = () =>
    generateNextCode(tx, {
      tableName: `dbo.${cfg.partialTable}`,
      columnName: cfg.partialColumn,
      prefix: cfg.partialPrefix,
      width: 10,
    });

  let partialCode = await gen();
  const exist = await new sql.Request(tx)
    .input("Code", sql.VarChar(50), partialCode)
    .query(
      `SELECT 1 FROM dbo.${cfg.partialTable} WITH (UPDLOCK, HOLDLOCK) WHERE ${cfg.partialColumn} = @Code`,
    );
  if (exist.recordset.length > 0) {
    partialCode = await gen();
  }

  const partialQtyColumn = cfg.partialQtyColumn || "Pcs";
  await new sql.Request(tx)
    .input("Code", sql.VarChar(50), partialCode)
    .input("Parent", sql.VarChar(50), noLabel)
    .input("Pcs", sql.Float, pcs).query(`
      INSERT INTO dbo.${cfg.partialTable} (${cfg.partialColumn}, ${cfg.partialParentColumn}, ${partialQtyColumn})
      VALUES (@Code, @Parent, @Pcs)
    `);

  await new sql.Request(tx).input("NoLabel", sql.VarChar(50), noLabel).query(`
      UPDATE dbo.${cfg.parentTable}
      SET IsPartial = 1
      WHERE ${cfg.parentColumn} = @NoLabel AND ISNULL(IsPartial, 0) = 0
    `);

  return partialCode;
}

module.exports = {
  PARTIAL_CONFIG,
  lockParentAndAvailablePcs,
  markParentFullyUsed,
  createPartial,
};
