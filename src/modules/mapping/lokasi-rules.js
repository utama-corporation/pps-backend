// Aturan KodeLokasi & induk lokasi (sublokasi) — dipakai bersama oleh menu
// Mapping (mapping-service) dan Master Blok & Lokasi (master-blok-lokasi-service)
// supaya kedua jalur memakai validasi yang sama persis.
const { sql } = require("../../core/config/db");
const { badReq, conflict } = require("../../core/utils/http-error");

/** Rapikan KodeLokasi dari payload: undefined = tidak diubah, '' = kembali ke default. */
function normalizeKodeLokasi(raw) {
  if (raw === undefined) return undefined;
  const kode = String(raw ?? "").trim().toUpperCase();
  if (kode.length > 30) throw badReq("Kode lokasi maksimal 30 karakter");
  return kode;
}

/** IdLokasiInduk dari payload: undefined = tidak diubah, null/'' = bukan sublokasi. */
function normalizeIdLokasiInduk(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 0) {
    throw badReq("IdLokasiInduk wajib berupa integer valid");
  }
  return id;
}

const KAPASITAS_SATUAN = ["LABEL", "PCS", "KG"];

/**
 * Kapasitas dari payload (KapasitasSatuan + KapasitasMaks):
 * undefined = tidak diubah; null = tanpa batasan; selain itu
 * { satuan, maks } dengan satuan LABEL/PCS/KG dan maks > 0.
 */
function normalizeKapasitas(rawSatuan, rawMaks) {
  if (rawSatuan === undefined && rawMaks === undefined) return undefined;
  const satuan = String(rawSatuan ?? "").trim().toUpperCase();
  if (!satuan) return null;
  if (!KAPASITAS_SATUAN.includes(satuan)) {
    throw badReq("Satuan kapasitas wajib LABEL, PCS, atau KG");
  }
  const maks = Number(rawMaks);
  if (!Number.isFinite(maks) || maks <= 0) {
    throw badReq("Batas kapasitas wajib berupa angka lebih dari 0");
  }
  if (satuan !== "KG" && !Number.isInteger(maks)) {
    throw badReq(`Batas kapasitas ${satuan} wajib bilangan bulat`);
  }
  return { satuan, maks };
}

async function assertKodeLokasiFree(transaction, blok, idLokasi, kodeLokasi) {
  const dup = await new sql.Request(transaction)
    .input("kode", sql.VarChar(30), kodeLokasi)
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi).query(`
      SELECT TOP 1 Blok, IdLokasi FROM [dbo].[MstLokasi] WITH (UPDLOCK, HOLDLOCK)
      WHERE KodeLokasi = @kode AND NOT (Blok = @blok AND IdLokasi = @idLokasi);
    `);
  const other = dup.recordset?.[0];
  if (other) {
    throw conflict(
      `Kode lokasi ${kodeLokasi} sudah dipakai lokasi ${other.Blok}-${other.IdLokasi}`,
    );
  }
}

/**
 * Induk harus lokasi di blok yang sama, bukan lokasi itu sendiri, dan tidak
 * boleh bertingkat: induk bukan sublokasi, dan lokasi yang punya sublokasi
 * tidak bisa punya induk.
 */
async function assertIndukValid(transaction, blok, idLokasi, idInduk) {
  if (idInduk === idLokasi) {
    throw badReq("Lokasi tidak bisa menjadi induk dirinya sendiri");
  }
  const rows = await new sql.Request(transaction)
    .input("blok", sql.VarChar(100), blok).query(`
      SELECT IdLokasi, IdLokasiInduk, KodeLokasi FROM [dbo].[MstLokasi] WHERE Blok = @blok;
    `);
  const list = rows.recordset || [];
  const induk = list.find((r) => r.IdLokasi === idInduk);
  if (!induk) {
    throw badReq(`Lokasi induk ${blok}${idInduk} tidak ditemukan di blok ${blok}`);
  }
  // Satu tingkat saja: Blok → Lokasi induk → Sublokasi.
  const kodeInduk = induk.KodeLokasi || `${blok}${idInduk}`;
  if (induk.IdLokasiInduk != null) {
    throw badReq(`${kodeInduk} adalah sublokasi, tidak bisa menjadi induk`);
  }
  const jumlahSub = list.filter((r) => r.IdLokasiInduk === idLokasi).length;
  if (jumlahSub > 0) {
    throw badReq(
      `Lokasi ini induk dari ${jumlahSub} sublokasi, tidak bisa punya induk`,
    );
  }
}

/** Jumlah sublokasi langsung milik (Blok, IdLokasi). */
async function countSublokasi(transaction, blok, idLokasi) {
  const r = await new sql.Request(transaction)
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi).query(`
      SELECT COUNT(1) AS n FROM [dbo].[MstLokasi]
      WHERE Blok = @blok AND IdLokasiInduk = @idLokasi;
    `);
  return r.recordset[0].n;
}

module.exports = {
  normalizeKodeLokasi,
  normalizeIdLokasiInduk,
  normalizeKapasitas,
  KAPASITAS_SATUAN,
  assertKodeLokasiFree,
  assertIndukValid,
  countSublokasi,
};
