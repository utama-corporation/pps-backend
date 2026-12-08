// src/modules/laporan/mutasi/mutasi-barang-jadi-pdf.js
// PDF Laporan Mutasi Barang Jadi: tabel mutasi (Pcs) + "Input" + "Waste".
// Sumber data (semuanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiBarangJadi      -> tabel mutasi
//   dbo.SP_PPSLapSubMutasiBarangJadi   -> tabel Input (urutan baris mengikuti SP)
//   dbo.SP_PPSLapWasteMutasiBarangJadi -> tabel Waste (Jenis, Berat)
const {
  renderMutasiWashingPdf: renderPdf,
  BASE_CSS,
  formatQty,
  sortByJenis,
} = require("./mutasi-washing-pdf");
const { buildTable, buildHeaderTemplate } = require("./mutasi-broker-pdf");

const MASUK_COLS = [
  { key: "BSUOutput", label: "BSU<br/>Output" },
  { key: "InjectOutput", label: "Inject<br/>Output" },
  { key: "PackOutput", label: "Pack<br/>Output" },
  { key: "ReturOutput", label: "Retur<br/>Output" },
];

const KELUAR_COLS = [
  { key: "BSUInput", label: "BSU Input" },
  { key: "BJJual", label: "BJJual" },
  { key: "BSortInput", label: "BJSort<br/>Input" },
];

// Urutan kolom angka tabel mutasi.
const VALUE_KEYS = [
  "Awal",
  ...MASUK_COLS.map((c) => c.key),
  "Masuk",
  ...KELUAR_COLS.map((c) => c.key),
  "Keluar",
  "Akhir",
];

// pcs: true -> tanpa desimal; selain itu berat dengan 2 desimal.
const INPUT_COLS = [
  { key: "BeratBroker", label: "Berat Injct<br/>Broker" },
  { key: "BeratInjctMixer", label: "Berat Injct<br/>Mixer" },
  { key: "BeratInjcGili", label: "Berat Injc<br/>Gili" },
  { key: "PcsInjcFWIP", label: "Pcs Injc<br/>FWIP", pcs: true },
  { key: "PcsPackFWIP", label: "Pcs Pack<br/>FWIP", pcs: true },
  { key: "PcsMatInjc", label: "Pcs Injc<br/>Material", pcs: true },
  { key: "PcsMatPack", label: "Pcs Pack<br/>Material", pcs: true },
];

const PCS_KEYS = INPUT_COLS.filter((c) => c.pcs).map((c) => c.key);

// 2.377
function formatInt(value) {
  return (Number(value) || 0).toLocaleString("id-ID", { maximumFractionDigits: 0 });
}

// Sama seperti formatInt, tapi nilai 0 ditampilkan kosong.
function formatPcs(value) {
  return Number(value) ? formatInt(value) : "";
}

function buildMainTable(rows) {
  return buildTable({
    className: "main",
    nameWidth: 30,
    keys: VALUE_KEYS,
    rows: sortByJenis((rows || []).map((r) => ({ ...r, Jenis: r.NamaBJ }))),
    format: formatPcs,
    totalFormat: formatInt,
    head: `<tr>
        <th rowspan="2">Nama Barang Jadi</th>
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
  const isPcs = (key) => PCS_KEYS.includes(key);
  return buildTable({
    className: "input",
    nameWidth: 33.5,
    keys: INPUT_COLS.map((c) => c.key),
    rows: Array.isArray(rows) ? rows : [],
    format: (v, k) => (isPcs(k) ? formatPcs(v) : formatQty(v)),
    totalFormat: (v, k) =>
      isPcs(k) ? formatInt(v) : formatQty(v) || "0,00",
    head: `<tr>
        <th>Jenis</th>
        ${INPUT_COLS.map((c) => `<th>${c.label}</th>`).join("")}
      </tr>`,
  });
}

function buildWasteTable(rows) {
  return buildTable({
    className: "waste",
    nameWidth: 76,
    keys: ["Berat"],
    rows: sortByJenis(rows),
    head: `<tr><th>Jenis</th><th>Berat</th></tr>`,
  });
}

function buildMutasiBarangJadiHtml({ rows, inputRows, wasteRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  th { font-weight: 700; }
  /* nama barang panjang dibungkus, tidak dipotong */
  td.name { white-space: normal; overflow-wrap: anywhere; }
  table.input { width: 82%; }
  table.waste { width: 33%; }
  .input-section { break-before: page; }
  .waste-section { margin-top: 40px; break-inside: avoid; }
</style>
</head>
<body>
  ${buildMainTable(rows)}
  <div class="input-section">
    <div class="section-title">Input</div>
    ${buildInputTable(inputRows)}
  </div>
  <div class="waste-section">
    <div class="section-title">Waste</div>
    ${buildWasteTable(wasteRows)}
  </div>
</body>
</html>`;
}

function renderMutasiBarangJadiPdf({ html, username, tglAwal, tglAkhir }) {
  return renderPdf({
    html,
    username,
    headerTemplate: buildHeaderTemplate({ title: "Laporan Mutasi Barang Jadi", tglAwal, tglAkhir }),
    marginTop: "21mm",
  });
}

module.exports = {
  buildMutasiBarangJadiHtml,
  renderMutasiBarangJadiPdf,
};
