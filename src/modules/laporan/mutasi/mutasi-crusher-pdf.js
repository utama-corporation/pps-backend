// src/modules/laporan/mutasi/mutasi-crusher-pdf.js
// PDF Laporan Mutasi Crusher: tabel mutasi + tabel "Input" (bonggolan).
// Sumber data (keduanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiCrusher    -> tabel mutasi
//   dbo.SP_PPSLapSubMutasiCrusher -> tabel Input (Jenis, Berat)
const {
  renderMutasiWashingPdf: renderMutasiCrusherPdf,
  BASE_CSS,
  escapeHtml,
  formatQty,
  formatDateDMY,
  sumBy,
  sortByJenis,
} = require("./mutasi-washing-pdf");
const { buildTable } = require("./mutasi-broker-pdf");

const MASUK_COLS = [
  { key: "BeratBSUOutput", label: "BSU<br/>Output" },
  { key: "BeratProdOutput", label: "Crushr Prod<br/>Output" },
];

const KELUAR_COLS = [
  { key: "BeratBSUInput", label: "BSU<br/>Input Crushr" },
  { key: "BeratBROKInput", label: "BROK<br/>Input Crushr" },
  { key: "BeratGILInput", label: "GIL<br/>Input Crushr" },
];

// Urutan kolom angka tabel mutasi.
const VALUE_KEYS = [
  "BeratAwal",
  ...MASUK_COLS.map((c) => c.key),
  "BeratMasuk",
  ...KELUAR_COLS.map((c) => c.key),
  "BeratKeluar",
  "BeratAkhir",
];

function buildMainTable(rows) {
  return buildTable({
    className: "main",
    nameWidth: 25.8,
    keys: VALUE_KEYS,
    rows: sortByJenis((rows || []).map((r) => ({ ...r, Jenis: r.NamaCrusher }))),
    totalLabel: "Total",
    boldKeys: ["BeratAwal", "BeratMasuk", "BeratKeluar", "BeratAkhir"],
    head: `<tr>
        <th rowspan="2">Nama Crusher</th>
        <th rowspan="2">Awal</th>
        <th colspan="${MASUK_COLS.length}">Masuk</th>
        <th rowspan="2">Total<br/>Masuk</th>
        <th colspan="${KELUAR_COLS.length}">Keluar</th>
        <th rowspan="2">Total<br/>Keluar</th>
        <th rowspan="2">Akhir</th>
      </tr>
      <tr>${[...MASUK_COLS, ...KELUAR_COLS].map((c) => `<th>${c.label}</th>`).join("")}</tr>`,
  });
}

// Hanya ada satu sumber input (bonggolan), jadi kolom Total = Bonggolan.
function buildInputTable(rows) {
  const data = sortByJenis(rows);
  const body = data
    .map(
      (r) => `<tr>
        <td class="name">${escapeHtml(r.Jenis ?? "")}</td>
        <td class="num">${formatQty(r.Berat)}</td>
        <td class="num">${formatQty(r.Berat)}</td>
      </tr>`,
    )
    .join("");
  const totalRow = `<tr class="grand">
      <td class="num" colspan="2">Total</td>
      <td class="num">${formatQty(sumBy(data, "Berat"))}</td>
    </tr>`;

  return `<table class="input">
    <colgroup><col style="width:59%"/><col style="width:19%"/><col style="width:22%"/></colgroup>
    <thead><tr><th>Jenis</th><th>Bonggolan</th><th>Total</th></tr></thead>
    <tbody>
      ${body || `<tr><td colspan="3" class="empty">Tidak ada data.</td></tr>`}
      ${data.length ? totalRow : ""}
    </tbody>
    <tfoot><tr><td colspan="3"></td></tr></tfoot>
  </table>`;
}

function buildMutasiCrusherHtml({ tglAwal, tglAkhir, rows, inputRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  table.main th { font-weight: 700; }
  table.input { width: 32%; margin-left: 2px; }
  .section { margin-top: 28px; }
</style>
</head>
<body>
  <div class="title">Laporan Mutasi Crusher</div>
  <div class="subtitle">Dari ${escapeHtml(formatDateDMY(tglAwal))} Sampai ${escapeHtml(formatDateDMY(tglAkhir))}</div>
  ${buildMainTable(rows)}
  <div class="section">
    <div class="section-title">Input</div>
    ${buildInputTable(inputRows)}
  </div>
</body>
</html>`;
}

module.exports = {
  buildMutasiCrusherHtml,
  renderMutasiCrusherPdf,
};
