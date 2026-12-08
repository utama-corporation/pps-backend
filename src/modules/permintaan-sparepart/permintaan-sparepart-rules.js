// Aturan murni permintaan sparepart (tanpa database) supaya mudah dites:
// nomor SPRT, validasi isian item, dan batas qty per item retur.
const { badReq } = require("../../core/utils/http-error");

const STATUS = Object.freeze({
  MENUNGGU: "MENUNGGU",
  DISETUJUI: "DISETUJUI",
  DITOLAK: "DITOLAK",
  DISERAHKAN: "DISERAHKAN",
});

/** Status yang mengikat qty item retur (permintaan ditolak tidak dihitung). */
const ACTIVE_STATUSES = [STATUS.MENUNGGU, STATUS.DISETUJUI, STATUS.DISERAHKAN];

const pad = (n, w) => String(n).padStart(w, "0");

/** Awalan nomor per bulan, mis. "SPRT/12/26/". */
function prefixFor(date) {
  return `SPRT/${pad(date.getMonth() + 1, 2)}/${pad(date.getFullYear() % 100, 2)}/`;
}

/** Urutan dari nomor lengkap, mis. "SPRT/12/26/0005" -> 5; null bila tidak cocok awalan. */
function seqOf(no, prefix) {
  const s = String(no || "").trim().toUpperCase();
  if (!s.startsWith(prefix)) return null;
  const n = Number(s.slice(prefix.length));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Nomor berikutnya untuk bulan `date`. `lastNo` = nomor terbesar bulan itu di
 * database; `startAfter` (env SPRT_NOMOR_AWAL, mis. "SPRT/12/26/0005") =
 * nomor terakhir form kertas, supaya nomor sistem melanjutkan urutannya.
 * Urutan direset tiap bulan, mengikuti format form kertas.
 */
function nextNo(date, lastNo, startAfter) {
  const prefix = prefixFor(date);
  const seq = Math.max(seqOf(lastNo, prefix) ?? 0, seqOf(startAfter, prefix) ?? 0) + 1;
  return prefix + pad(seq, 4);
}

/** Rapikan isian item: [{idItem, qty}] tanpa duplikat, qty bilangan bulat > 0. */
function normalizeItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badReq("Pilih minimal satu item yang diminta");
  }
  const seen = new Set();
  return raw.map((r) => {
    const idItem = Number(r?.idItem);
    const qty = Number(r?.qty);
    if (!Number.isInteger(idItem) || idItem <= 0) throw badReq("idItem tidak valid");
    if (seen.has(idItem)) throw badReq(`Item ${idItem} dipilih lebih dari sekali`);
    seen.add(idItem);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw badReq("Qty wajib bilangan bulat lebih dari 0");
    }
    return { idItem, qty };
  });
}

/**
 * Sisa pcs yang masih boleh diminta untuk satu item retur: pcs diganti
 * dikurangi yang sudah terikat permintaan aktif, atau yang sudah dipickup
 * (pickup lama tanpa permintaan tetap dihitung), mana yang lebih besar.
 */
function sisaPcs({ pcs, pickupPcs, dimintaPcs }) {
  return Math.max(0, Number(pcs || 0) - Math.max(Number(pickupPcs || 0), Number(dimintaPcs || 0)));
}

/** Pastikan tiap item milik retur ini dan qty tidak melebihi sisa. */
function checkAgainstRetur(items, returItems) {
  const byId = new Map(returItems.map((r) => [Number(r.idItem), r]));
  for (const it of items) {
    const r = byId.get(it.idItem);
    if (!r) throw badReq(`Item ${it.idItem} bukan item diganti pada retur ini`);
    const sisa = sisaPcs(r);
    if (it.qty > sisa) {
      throw badReq(`Qty ${r.nama || "item " + it.idItem} melebihi sisa (${sisa} pcs)`);
    }
  }
}

function cleanText(raw, max, label) {
  const s = String(raw ?? "").trim();
  if (s.length > max) throw badReq(`${label} maksimal ${max} karakter`);
  return s;
}

module.exports = {
  STATUS,
  ACTIVE_STATUSES,
  prefixFor,
  seqOf,
  nextNo,
  normalizeItems,
  sisaPcs,
  checkAgainstRetur,
  cleanText,
};
