// src/modules/laporan/mutasi/mutasi-mixer-pdf.js
// PDF Laporan Mutasi Mixer: tabel mutasi + tabel input (halaman baru).
// Sumber data (keduanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiMixer    -> tabel mutasi (urutan baris mengikuti SP)
//   dbo.SP_PPSLapSubMutasiMixer -> tabel input (MixInput*)
const {
  renderMutasiWashingPdf: renderPdf,
  BASE_CSS,
  sortByJenis,
} = require("./mutasi-washing-pdf");
const { buildTable, buildHeaderTemplate } = require("./mutasi-broker-pdf");

const MASUK_COLS = [
  { key: "MixBSUOutput", label: "BSU<br/>Output" },
  { key: "MixInjectOutput", label: "Inject<br/>Output" },
  { key: "MixProdOutput", label: "Prod<br/>Output" },
];

const KELUAR_COLS = [
  { key: "BrokInput", label: "Brok<br/>Input" },
  { key: "BSUInput", label: "BSU<br/>Input" },
  { key: "InjectInput", label: "Inject<br/>Input" },
  { key: "MixerInput", label: "Mixer<br/>Input" },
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

const INPUT_COLS = [
  { key: "MixInputBB", label: "Mix Input<br/>BB" },
  { key: "MixInputBroker", label: "Mix Input<br/>Broker" },
  { key: "MixInputGil", label: "Mix Input<br/>Gil" },
  { key: "MixInputMix", label: "Mix Input<br/>Mix" },
];

function buildMainTable(rows) {
  return buildTable({
    className: "main",
    nameWidth: 18,
    keys: VALUE_KEYS,
    rows: Array.isArray(rows) ? rows : [],
    head: `<tr>
        <th rowspan="2">Jenis</th>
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
  const data = sortByJenis(rows)
    .map((r) => ({
      ...r,
      Total: INPUT_COLS.reduce((acc, c) => acc + (Number(r[c.key]) || 0), 0),
    }))
    // SP bisa mengembalikan baris tanpa nama dan tanpa nilai.
    .filter((r) => r.Jenis || r.Total);
  return buildTable({
    className: "input",
    nameWidth: 33,
    keys: [...INPUT_COLS.map((c) => c.key), "Total"],
    rows: data,
    head: `<tr>
        <th>Jenis</th>
        ${INPUT_COLS.map((c) => `<th>${c.label}</th>`).join("")}
        <th>Total</th>
      </tr>`,
  });
}

function buildMutasiMixerHtml({ rows, inputRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  th { font-weight: 700; }
  table.input { width: 54%; }
  .input-section { break-before: page; }
</style>
</head>
<body>
  ${buildMainTable(rows)}
  <div class="input-section">
    ${buildInputTable(inputRows)}
  </div>
</body>
</html>`;
}

function renderMutasiMixerPdf({ html, username, tglAwal, tglAkhir }) {
  return renderPdf({
    html,
    username,
    headerTemplate: buildHeaderTemplate({ title: "Laporan Mutasi Mixer", tglAwal, tglAkhir }),
    marginTop: "21mm",
  });
}

module.exports = {
  buildMutasiMixerHtml,
  renderMutasiMixerPdf,
};
