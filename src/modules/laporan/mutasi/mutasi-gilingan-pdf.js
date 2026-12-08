// src/modules/laporan/mutasi/mutasi-gilingan-pdf.js
// PDF Laporan Mutasi Gilingan: tabel mutasi + tabel "Input".
// Sumber data (keduanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiGilingan    -> tabel mutasi
//   dbo.SP_PPSLapSubMutasiGilingan -> tabel Input (BeratBong, BeratCrsh, BeratRejc)
const {
  renderMutasiWashingPdf: renderPdf,
  BASE_CSS,
  sortByJenis,
} = require("./mutasi-washing-pdf");
const { buildTable, buildHeaderTemplate } = require("./mutasi-broker-pdf");

const MASUK_COLS = [
  { key: "BeratBSUOutput", label: "BSU<br/>Output" },
  { key: "BeratProdOutput", label: "Prod Gil<br/>Output" },
];

const KELUAR_COLS = [
  { key: "BeratBSUInput", label: "BSU<br/>Input" },
  { key: "BrokInput", label: "Brok Prod<br/>Input" },
  { key: "InjectInput", label: "Inject Prod<br/>Input" },
  { key: "MixInput", label: "Mix Prod<br/>Input" },
  { key: "WashInput", label: "Wash Prod<br/>Input" },
];

// Urutan kolom angka tabel mutasi.
const VALUE_KEYS = [
  "Awal",
  ...MASUK_COLS.map((c) => c.key),
  "BeratMasuk",
  ...KELUAR_COLS.map((c) => c.key),
  "BeratKeluar",
  "Akhir",
];

const INPUT_COLS = [
  { key: "BeratBong", label: "Input<br/>Bong" },
  { key: "BeratCrsh", label: "Input<br/>Crsh" },
  { key: "BeratRejc", label: "Input<br/>Rejc" },
];

function buildMainTable(rows) {
  return buildTable({
    className: "main",
    nameWidth: 28.5,
    keys: VALUE_KEYS,
    rows: sortByJenis((rows || []).map((r) => ({ ...r, Jenis: r.NamaGilingan }))),
    head: `<tr>
        <th rowspan="2">Nama Gilingan</th>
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

function buildInputTable(rows) {
  const data = sortByJenis(rows).map((r) => ({
    ...r,
    Total: INPUT_COLS.reduce((acc, c) => acc + (Number(r[c.key]) || 0), 0),
  }));
  return buildTable({
    className: "input",
    nameWidth: 56,
    keys: [...INPUT_COLS.map((c) => c.key), "Total"],
    rows: data,
    boldKeys: ["Total"],
    head: `<tr>
        <th>Jenis</th>
        ${INPUT_COLS.map((c) => `<th>${c.label}</th>`).join("")}
        <th>Total</th>
      </tr>`,
  });
}

function buildMutasiGilinganHtml({ rows, inputRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  th { font-weight: 700; }
  table.input { width: 54%; }
  .section { margin-top: 28px; break-inside: avoid; }
</style>
</head>
<body>
  ${buildMainTable(rows)}
  <div class="section">
    <div class="section-title">Input</div>
    ${buildInputTable(inputRows)}
  </div>
</body>
</html>`;
}

function renderMutasiGilinganPdf({ html, username, tglAwal, tglAkhir }) {
  return renderPdf({
    html,
    username,
    headerTemplate: buildHeaderTemplate({ title: "Laporan Mutasi Gilingan", tglAwal, tglAkhir }),
    marginTop: "21mm",
  });
}

module.exports = {
  buildMutasiGilinganHtml,
  renderMutasiGilinganPdf,
};
