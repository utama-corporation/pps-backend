// Guard: barang discontinue (IsDiscontinue = 1) tidak boleh ditambah stok /
// label barunya. Hanya dipanggil di jalur PEMBUATAN (label, output produksi,
// penerimaan, order produksi, ganti item / tambah qty). Bongkar-susun, sortir,
// retur dan pemakaian label lama sengaja tidak memakai guard ini.

const { sql } = require("../config/db");
const { conflict } = require("./http-error");

// Whitelist nama tabel/kolom; kunci sama dengan MASTER_TYPES di master-barang.
const ITEM_MASTERS = {
  "bahan-baku": { table: "MstBahanBaku", idCol: "IdBB", nameCol: "Nama" },
  washing: { table: "MstWashing", idCol: "IdWashing", nameCol: "Nama" },
  broker: { table: "MstBroker", idCol: "IdBroker", nameCol: "Nama" },
  crusher: { table: "MstCrusher", idCol: "IdCrusher", nameCol: "NamaCrusher" },
  gilingan: { table: "MstGilingan", idCol: "IdGilingan", nameCol: "NamaGilingan" },
  bonggolan: { table: "MstBonggolan", idCol: "IdBonggolan", nameCol: "NamaBonggolan" },
  mixer: { table: "MstMixer", idCol: "IdMixer", nameCol: "Jenis" },
  "cabinet-wip": { table: "MstCabinetWIP", idCol: "IdCabinetWIP", nameCol: "Nama" },
  "barang-jadi": { table: "MstBarangJadi", idCol: "IdBJ", nameCol: "NamaBJ" },
  "barang-dagang": { table: "MstBarangDagang", idCol: "IdBarangDagang", nameCol: "NamaBarangDagang" },
  "cabinet-material": { table: "MstCabinetMaterial", idCol: "IdCabinetMaterial", nameCol: "Nama" },
};

/**
 * Lempar `conflict` kalau salah satu id adalah barang discontinue.
 * id kosong/null diabaikan (validasi wajib-isi urusan pemanggil).
 *
 * @param {object} runner  transaksi atau pool mssql
 * @param {string} type    kunci ITEM_MASTERS
 * @param {*|Array} ids    satu id atau daftar id
 */
async function assertNotDiscontinued(runner, type, ids) {
  const master = ITEM_MASTERS[type];
  if (!master) throw new Error(`Jenis master tidak dikenali: ${type}`);

  const list = [...new Set([].concat(ids).map(Number))].filter(
    (n) => Number.isInteger(n) && n > 0,
  );

  for (const id of list) {
    const r = await new sql.Request(runner).input("idItem", sql.Int, id).query(`
      SELECT TOP 1 ${master.nameCol} AS nama
      FROM dbo.${master.table}
      WHERE ${master.idCol} = @idItem AND IsDiscontinue = 1
    `);
    if (r.recordset?.length) {
      throw conflict(
        `Barang '${r.recordset[0].nama}' sudah discontinue, tidak bisa ditambah stok/label baru.`,
      );
    }
  }
}

module.exports = { assertNotDiscontinued, ITEM_MASTERS };

/**
 * Guard edit label: tolak kalau item diganti ke barang discontinue, atau
 * jumlah sak / total qty label barang discontinue bertambah. Panggil SEBELUM
 * header/detail diubah.
 *
 * @param {object} runner transaksi mssql
 * @param {string} type   kunci ITEM_MASTERS
 * @param {object} o
 * @param {string} o.headerTable
 * @param {string} o.keyCol    kolom kode label
 * @param {string} o.key       kode label
 * @param {string} o.itemCol   kolom id item di header
 * @param {*}      o.newItemId dari payload (undefined/null = tidak diubah)
 * @param {object} [o.qty]     { table, column, filter, newTotal, newCount }
 */
async function assertLabelEditAllowed(
  runner,
  type,
  { headerTable, keyCol, key, itemCol, newItemId, qty },
) {
  const hasQty = !!qty && (qty.newTotal != null || qty.newCount != null);
  // Payload tidak menyentuh item maupun qty (mis. input QC) -> tidak perlu query
  if (newItemId == null && !hasQty) return;

  const request = () =>
    new sql.Request(runner).input("labelKey", sql.VarChar(50), key);

  const cur = await request().query(
    `SELECT TOP 1 ${itemCol} AS idItem FROM dbo.${headerTable} WHERE ${keyCol} = @labelKey`,
  );
  const currentId = cur.recordset?.[0]?.idItem ?? null;

  if (newItemId != null && Number(newItemId) !== Number(currentId)) {
    await assertNotDiscontinued(runner, type, newItemId);
    return;
  }

  if (!hasQty) return;

  const before = await request().query(`
    SELECT COUNT(1) AS jumlah, ISNULL(SUM(${qty.column}), 0) AS total
    FROM dbo.${qty.table}
    WHERE ${keyCol} = @labelKey${qty.filter ? ` AND ${qty.filter}` : ""}
  `);
  const row = before.recordset?.[0] ?? { jumlah: 0, total: 0 };

  const moreRows = qty.newCount != null && qty.newCount > Number(row.jumlah);
  const moreQty =
    qty.newTotal != null && Number(qty.newTotal) - Number(row.total) > 0.0005;

  if (moreRows || moreQty) {
    await assertNotDiscontinued(runner, type, currentId);
  }
}

module.exports.assertLabelEditAllowed = assertLabelEditAllowed;
