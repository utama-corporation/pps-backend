// Permintaan sparepart untuk Retur V3 DIGANTI (pengganti form kertas).
// Alur: Admin gudang membuat (MENUNGGU) -> Stock controller menyetujui
// (DISETUJUI) atau menolak dengan catatan (DITOLAK, bisa diperbaiki lalu
// kembali MENUNGGU) -> Stock controller menyerahkan barang (DISERAHKAN).
// Tabel retur tidak diubah; scan pickup tetap lewat alur turnover retur.
const { sql, poolPromise } = require("../../core/config/db");
const { badReq, notFound, conflict } = require("../../core/utils/http-error");
const rules = require("./permintaan-sparepart-rules");

const { STATUS, ACTIVE_STATUSES } = rules;
const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(", ");

const KATEGORI = {
  barangjadi: "Barang Jadi",
  furniturewip: "Furniture WIP",
  barangdagang: "Barang Dagang",
  bahanpendukung: "Bahan Pendukung",
};

/** Nama barang item retur (alias tabel item = `it`). */
const ITEM_NAMA_SQL = `
  CASE it.KodeKategori
    WHEN 'barangjadi' THEN mbj.NamaBJ
    WHEN 'furniturewip' THEN mcw.Nama
    WHEN 'barangdagang' THEN mbd.NamaBarangDagang
    WHEN 'bahanpendukung' THEN mcm.Nama
  END`;
const ITEM_NAMA_JOINS = `
  LEFT JOIN dbo.MstBarangJadi mbj ON mbj.IdBJ = it.IdJenis AND it.KodeKategori = 'barangjadi'
  LEFT JOIN dbo.MstCabinetWIP mcw ON mcw.IdCabinetWIP = it.IdJenis AND it.KodeKategori = 'furniturewip'
  LEFT JOIN dbo.MstBarangDagang mbd ON mbd.IdBarangDagang = it.IdJenis AND it.KodeKategori = 'barangdagang'
  LEFT JOIN dbo.MstCabinetMaterial mcm ON mcm.IdCabinetMaterial = it.IdJenis AND it.KodeKategori = 'bahanpendukung'`;

const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);
/** Tanggal lokal server (hindari geser hari karena konversi UTC). */
const localYmd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);

/* ---------------- baca ---------------- */

async function readRetur(request, noRetur, { lock = false } = {}) {
  const res = await request
    .input("NoRetur", sql.VarChar(50), noRetur)
    .query(`
      SELECT h.NoRetur, h.Tanggal, h.StatusRetur, ISNULL(h.IsComplete, 0) AS IsComplete,
             h.Keterangan, p.NamaPembeli
      FROM dbo.BJReturV3_h h ${lock ? "WITH (UPDLOCK, HOLDLOCK)" : ""}
      LEFT JOIN dbo.MstPembeli p ON p.IdPembeli = h.IdPembeli
      WHERE h.NoRetur = @NoRetur`);
  return res.recordset[0] || null;
}

/** Item DIGANTI retur beserta pickup & qty yang terikat permintaan aktif. */
async function readReturItems(request, noRetur, exceptNo = null) {
  const res = await request
    .input("NoReturI", sql.VarChar(50), noRetur)
    .input("ExceptNo", sql.VarChar(20), exceptNo)
    .query(`
      SELECT it.IdItem AS idItem, it.KodeKategori AS kategori, it.Pcs AS pcs, it.Remark AS remark,
             ${ITEM_NAMA_SQL} AS nama,
             (SELECT ISNULL(SUM(tv.Pcs), 0) FROM dbo.BJReturV3Turnover_d tv
               WHERE tv.NoRetur = it.NoRetur AND tv.IdItem = it.IdItem) AS pickupPcs,
             (SELECT ISNULL(SUM(d.Qty), 0) FROM dbo.PermintaanSparepart_d d
               JOIN dbo.PermintaanSparepart_h h ON h.NoPermintaan = d.NoPermintaan
               WHERE d.IdItem = it.IdItem AND h.Status IN (${ACTIVE_SQL})
                 AND (@ExceptNo IS NULL OR h.NoPermintaan <> @ExceptNo)) AS dimintaPcs
      FROM dbo.BJReturV3Item_d it
      ${ITEM_NAMA_JOINS}
      WHERE it.NoRetur = @NoReturI AND it.Decision = 'DIGANTI'
      ORDER BY it.IdItem`);
  return res.recordset.map((r) => ({
    idItem: r.idItem,
    nama: r.nama || "-",
    kategori: KATEGORI[r.kategori] || r.kategori || "-",
    remark: r.remark || "",
    pcs: Number(r.pcs || 0),
    pickupPcs: Number(r.pickupPcs || 0),
    dimintaPcs: Number(r.dimintaPcs || 0),
    sisaPcs: rules.sisaPcs(r),
  }));
}

function mapHeader(h) {
  return {
    noPermintaan: h.NoPermintaan,
    tanggal: ymd(h.Tanggal),
    noRetur: h.NoRetur,
    status: h.Status,
    keterangan: h.Keterangan || "",
    namaPembeli: h.NamaPembeli || "",
    createBy: h.CreateBy,
    createdAt: iso(h.CreatedAt),
    approvedBy: h.ApprovedBy || null,
    approvedAt: iso(h.ApprovedAt),
    rejectedBy: h.RejectedBy || null,
    rejectedAt: iso(h.RejectedAt),
    catatanTolak: h.CatatanTolak || "",
    diserahkanBy: h.DiserahkanBy || null,
    diserahkanAt: iso(h.DiserahkanAt),
    namaPenerima: h.NamaPenerima || "",
  };
}

/** Data untuk dialog "Buat permintaan": retur, item + sisa, dan riwayat permintaannya. */
async function getReturForRequest(noRetur) {
  const pool = await poolPromise;
  const retur = await readRetur(pool.request(), noRetur);
  if (!retur) throw notFound(`Retur ${noRetur} tidak ditemukan`);
  const items = await readReturItems(pool.request(), noRetur);
  const reqs = await pool
    .request()
    .input("NoRetur", sql.VarChar(50), noRetur)
    .query(`
      SELECT NoPermintaan, Tanggal, Status, CatatanTolak
      FROM dbo.PermintaanSparepart_h WHERE NoRetur = @NoRetur
      ORDER BY CreatedAt DESC`);
  return {
    noRetur: retur.NoRetur,
    tanggal: ymd(retur.Tanggal),
    namaPembeli: retur.NamaPembeli || "",
    keterangan: retur.Keterangan || "",
    statusRetur: retur.StatusRetur,
    isComplete: !!retur.IsComplete,
    bisaDiminta: retur.StatusRetur === "DIGANTI" && !retur.IsComplete,
    items,
    permintaan: reqs.recordset.map((r) => ({
      noPermintaan: r.NoPermintaan,
      tanggal: ymd(r.Tanggal),
      status: r.Status,
      catatanTolak: r.CatatanTolak || "",
    })),
  };
}

async function getDetail(no) {
  const pool = await poolPromise;
  const res = await pool
    .request()
    .input("No", sql.VarChar(20), no)
    .query(`
      SELECT s.*, p.NamaPembeli
      FROM dbo.PermintaanSparepart_h s
      LEFT JOIN dbo.BJReturV3_h r ON r.NoRetur = s.NoRetur
      LEFT JOIN dbo.MstPembeli p ON p.IdPembeli = r.IdPembeli
      WHERE s.NoPermintaan = @No`);
  const h = res.recordset[0];
  if (!h) throw notFound(`Permintaan ${no} tidak ditemukan`);
  const items = await pool
    .request()
    .input("No", sql.VarChar(20), no)
    .query(`
      SELECT d.IdItem AS idItem, d.Qty AS qty, it.KodeKategori AS kategori, it.Remark AS remark,
             ${ITEM_NAMA_SQL} AS nama
      FROM dbo.PermintaanSparepart_d d
      JOIN dbo.BJReturV3Item_d it ON it.IdItem = d.IdItem
      ${ITEM_NAMA_JOINS}
      WHERE d.NoPermintaan = @No
      ORDER BY d.IdItem`);
  return {
    ...mapHeader(h),
    items: items.recordset.map((r) => ({
      idItem: r.idItem,
      nama: r.nama || "-",
      kategori: KATEGORI[r.kategori] || r.kategori || "-",
      remark: r.remark || "",
      qty: Number(r.qty || 0),
    })),
  };
}

/** Permintaan yang belum selesai (untuk antrian My Work). */
async function listOpen() {
  const pool = await poolPromise;
  const res = await pool.request().query(`
    SELECT s.NoPermintaan, s.Tanggal, s.NoRetur, s.Status, s.Keterangan, s.CreateBy,
           s.ApprovedBy, s.ApprovedAt, s.RejectedBy, s.CatatanTolak, p.NamaPembeli,
           (SELECT ISNULL(SUM(d.Qty), 0) FROM dbo.PermintaanSparepart_d d
             WHERE d.NoPermintaan = s.NoPermintaan) AS totalQty,
           (SELECT COUNT(*) FROM dbo.PermintaanSparepart_d d
             WHERE d.NoPermintaan = s.NoPermintaan) AS jumlahItem
    FROM dbo.PermintaanSparepart_h s
    LEFT JOIN dbo.BJReturV3_h r ON r.NoRetur = s.NoRetur
    LEFT JOIN dbo.MstPembeli p ON p.IdPembeli = r.IdPembeli
    WHERE s.Status IN ('${STATUS.MENUNGGU}', '${STATUS.DISETUJUI}', '${STATUS.DITOLAK}')`);
  return res.recordset;
}

/* ---------------- tulis ---------------- */

async function inTx(work) {
  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const out = await work(tx);
    await tx.commit();
    return out;
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {
      /* transaksi sudah dibatalkan server */
    }
    throw e;
  }
}

async function assertReturOpen(tx, noRetur) {
  const retur = await readRetur(new sql.Request(tx), noRetur, { lock: true });
  if (!retur) throw notFound(`Retur ${noRetur} tidak ditemukan`);
  if (retur.StatusRetur !== "DIGANTI") throw conflict("Permintaan hanya untuk retur berstatus DIGANTI");
  if (retur.IsComplete) throw conflict("Retur sudah selesai");
  return retur;
}

async function writeItems(tx, no, items) {
  await new sql.Request(tx)
    .input("No", sql.VarChar(20), no)
    .query(`DELETE FROM dbo.PermintaanSparepart_d WHERE NoPermintaan = @No`);
  for (const it of items) {
    await new sql.Request(tx)
      .input("No", sql.VarChar(20), no)
      .input("IdItem", sql.Int, it.idItem)
      .input("Qty", sql.Int, it.qty)
      .query(`INSERT INTO dbo.PermintaanSparepart_d (NoPermintaan, IdItem, Qty) VALUES (@No, @IdItem, @Qty)`);
  }
}

async function create({ noRetur, keterangan, items }, username, now = new Date()) {
  const no0 = String(noRetur || "").trim();
  if (!no0) throw badReq("noRetur wajib diisi");
  const list = rules.normalizeItems(items);
  const ket = rules.cleanText(keterangan, 500, "Keterangan");

  const no = await inTx(async (tx) => {
    await assertReturOpen(tx, no0);
    rules.checkAgainstRetur(list, await readReturItems(new sql.Request(tx), no0));

    const prefix = rules.prefixFor(now);
    const last = await new sql.Request(tx)
      .input("Prefix", sql.VarChar(20), prefix + "%")
      .query(`
        SELECT MAX(NoPermintaan) AS lastNo FROM dbo.PermintaanSparepart_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoPermintaan LIKE @Prefix`);
    const newNo = rules.nextNo(now, last.recordset[0]?.lastNo, process.env.SPRT_NOMOR_AWAL);

    await new sql.Request(tx)
      .input("No", sql.VarChar(20), newNo)
      .input("Tanggal", sql.VarChar(10), localYmd(now))
      .input("NoRetur", sql.VarChar(50), no0)
      .input("Ket", sql.NVarChar(500), ket || null)
      .input("User", sql.VarChar(100), username)
      .query(`
        INSERT INTO dbo.PermintaanSparepart_h (NoPermintaan, Tanggal, NoRetur, Status, Keterangan, CreateBy)
        VALUES (@No, @Tanggal, @NoRetur, '${STATUS.MENUNGGU}', @Ket, @User)`);
    await writeItems(tx, newNo, list);
    return newNo;
  });
  return getDetail(no);
}

async function lockHeader(tx, no) {
  const res = await new sql.Request(tx)
    .input("No", sql.VarChar(20), no)
    .query(`SELECT * FROM dbo.PermintaanSparepart_h WITH (UPDLOCK, HOLDLOCK) WHERE NoPermintaan = @No`);
  const h = res.recordset[0];
  if (!h) throw notFound(`Permintaan ${no} tidak ditemukan`);
  return h;
}

function requireStatus(h, allowed, action) {
  if (!allowed.includes(h.Status)) {
    throw conflict(`Permintaan ${h.NoPermintaan} berstatus ${h.Status}, tidak bisa ${action}`);
  }
}

/** Perbaiki permintaan yang ditolak (atau masih menunggu); kembali ke MENUNGGU. */
async function update(no, { keterangan, items }, username) {
  const list = rules.normalizeItems(items);
  const ket = rules.cleanText(keterangan, 500, "Keterangan");
  await inTx(async (tx) => {
    const h = await lockHeader(tx, no);
    requireStatus(h, [STATUS.MENUNGGU, STATUS.DITOLAK], "diubah");
    await assertReturOpen(tx, h.NoRetur);
    rules.checkAgainstRetur(list, await readReturItems(new sql.Request(tx), h.NoRetur, no));
    await new sql.Request(tx)
      .input("No", sql.VarChar(20), no)
      .input("Ket", sql.NVarChar(500), ket || null)
      .query(`
        UPDATE dbo.PermintaanSparepart_h
        SET Keterangan = @Ket, Status = '${STATUS.MENUNGGU}', UpdatedAt = SYSDATETIME(),
            RejectedBy = NULL, RejectedAt = NULL, CatatanTolak = NULL
        WHERE NoPermintaan = @No`);
    await writeItems(tx, no, list);
  });
  return getDetail(no);
}

async function approve(no, username) {
  await inTx(async (tx) => {
    const h = await lockHeader(tx, no);
    requireStatus(h, [STATUS.MENUNGGU], "disetujui");
    await new sql.Request(tx)
      .input("No", sql.VarChar(20), no)
      .input("User", sql.VarChar(100), username)
      .query(`
        UPDATE dbo.PermintaanSparepart_h
        SET Status = '${STATUS.DISETUJUI}', ApprovedBy = @User, ApprovedAt = SYSDATETIME()
        WHERE NoPermintaan = @No`);
  });
  return getDetail(no);
}

async function reject(no, catatan, username) {
  const note = rules.cleanText(catatan, 500, "Catatan");
  if (!note) throw badReq("Catatan penolakan wajib diisi");
  await inTx(async (tx) => {
    const h = await lockHeader(tx, no);
    requireStatus(h, [STATUS.MENUNGGU], "ditolak");
    await new sql.Request(tx)
      .input("No", sql.VarChar(20), no)
      .input("User", sql.VarChar(100), username)
      .input("Catatan", sql.NVarChar(500), note)
      .query(`
        UPDATE dbo.PermintaanSparepart_h
        SET Status = '${STATUS.DITOLAK}', RejectedBy = @User, RejectedAt = SYSDATETIME(),
            CatatanTolak = @Catatan
        WHERE NoPermintaan = @No`);
  });
  return getDetail(no);
}

async function serahkan(no, namaPenerima, username) {
  const penerima = rules.cleanText(namaPenerima, 100, "Nama penerima");
  if (!penerima) throw badReq("Nama penerima wajib diisi");
  await inTx(async (tx) => {
    const h = await lockHeader(tx, no);
    requireStatus(h, [STATUS.DISETUJUI], "diserahkan");
    await new sql.Request(tx)
      .input("No", sql.VarChar(20), no)
      .input("User", sql.VarChar(100), username)
      .input("Penerima", sql.NVarChar(100), penerima)
      .query(`
        UPDATE dbo.PermintaanSparepart_h
        SET Status = '${STATUS.DISERAHKAN}', DiserahkanBy = @User, DiserahkanAt = SYSDATETIME(),
            NamaPenerima = @Penerima
        WHERE NoPermintaan = @No`);
  });
  return getDetail(no);
}

module.exports = {
  getReturForRequest,
  getDetail,
  listOpen,
  create,
  update,
  approve,
  reject,
  serahkan,
};
