// src/modules/laporan/mutasi/mutasi-furniture-wip-pdf.js
// PDF Laporan Mutasi Furniture WIP: tabel mutasi (Pcs) + "Input" + "Waste".
// Sumber data (semuanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiFurnitureWIP      -> tabel mutasi
//   dbo.SP_PPSLapSubMutasiFurnitureWIP   -> tabel Input (urutan baris mengikuti SP)
//   dbo.SP_PPSLapWasteMutasiFurnitureWIP -> tabel Waste (Jenis, Berat)
const {
  renderMutasiWashingPdf: renderPdf,
  BASE_CSS,
  formatQty,
  sortByJenis,
} = require("./mutasi-washing-pdf");
const { buildTable, buildHeaderTemplate } = require("./mutasi-broker-pdf");

const MASUK_COLS = [
  { key: "OutputBSU", label: "Output<br/>BSU" },
  { key: "OutHStamp", label: "Output<br/>HStamp" },
  { key: "OutputInjc", label: "Output<br/>Injc" },
  { key: "OutputPKunci", label: "Output<br/>PKunci" },
  { key: "OutputRetur", label: "Output<br/>Retur" },
  { key: "OutputSpan", label: "Output<br/>Spaner" },
];

const KELUAR_COLS = [
  { key: "InputBJSort", label: "Input<br/>BJSort" },
  { key: "InputBSU", label: "Input<br/>BSU" },
  { key: "InputHStamp", label: "Input<br/>HStamp" },
  { key: "InputInjct", label: "Input<br/>Injct" },
  { key: "InputPack", label: "Input<br/>Pack" },
  { key: "InputPKunci", label: "Input<br/>PKunci" },
  { key: "InputSpaner", label: "Input<br/>Spaner" },
  { key: "Jual", label: "Jual" },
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
  { key: "BeratInjctBroker", label: "Berat Injct<br/>Broker" },
  { key: "BeratInjcGili", label: "Berat Injc<br/>Gili" },
  { key: "BeratInjctMixer", label: "Berat Injct<br/>Mixer" },
  { key: "PcsInjcFWIP", label: "Pcs Injc<br/>FWIP", pcs: true },
  { key: "PcsHStamFWIP", label: "Pcs HStam<br/>FWIP", pcs: true },
  { key: "PcsPKunciFWIP", label: "Pcs PKunci<br/>FWIP", pcs: true },
  { key: "PcsSpanFWIP", label: "Pcs Span<br/>FWIP", pcs: true },
  { key: "PcsHStampMaterial", label: "Pcs HStamp<br/>Material", pcs: true },
  { key: "PcsINJCMaterial", label: "Pcs Injc<br/>Material", pcs: true },
  { key: "PcsPkncMaterial", label: "Pcs Pknc<br/>Material", pcs: true },
  { key: "PcsSPNMaterial", label: "Pcs SPN<br/>Material", pcs: true },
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
    nameWidth: 20.8,
    keys: VALUE_KEYS,
    rows: sortByJenis((rows || []).map((r) => ({ ...r, Jenis: r.Nama }))),
    format: formatPcs,
    head: `<tr>
        <th rowspan="2">Nama</th>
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
    nameWidth: 26,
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

function buildMutasiFurnitureWipHtml({ rows, inputRows, wasteRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  th { font-weight: 700; }
  /* nama panjang dibungkus, tidak dipotong */
  td.name { white-space: normal; overflow-wrap: anywhere; }
  /* 18 kolom angka: padding dirapatkan agar angka tidak terpotong */
  table.main th, table.main td { padding-left: 2px; padding-right: 2px; }
  table.input { width: 79%; }
  table.waste { width: 27%; }
  .input-section { margin-top: 32px; }
  .waste-section { margin-top: 40px; }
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

function renderMutasiFurnitureWipPdf({ html, username, tglAwal, tglAkhir }) {
  return renderPdf({
    html,
    username,
    headerTemplate: buildHeaderTemplate({ title: "Laporan Mutasi Furniture WIP", tglAwal, tglAkhir }),
    marginTop: "21mm",
  });
}

module.exports = {
  buildMutasiFurnitureWipHtml,
  renderMutasiFurnitureWipPdf,
};
