// src/modules/laporan/mutasi/mutasi-broker-pdf.js
// PDF Laporan Mutasi Broker: tabel mutasi + tabel "Input" + tabel "Waste".
// Sumber data (semuanya @StartDate, @EndDate):
//   dbo.SP_PPSLapMutasiBroker    -> tabel mutasi
//   dbo.SP_PPSLapSubMutasiBroker -> tabel Input (Input*)
//   dbo.SP_PPSLapWasteMutasiBroker -> tabel Waste (Jenis, OutputWaste)
const {
  renderMutasiWashingPdf: renderPdf,
  BASE_CSS,
  escapeHtml,
  formatQty,
  formatDateDMY,
  sumBy,
  sortByJenis,
} = require("./mutasi-washing-pdf");

const MASUK_COLS = [
  { key: "OutputBSU", label: "Output<br/>BSU" },
  { key: "OutputBroker", label: "Output<br/>Broker" },
];

const KELUAR_COLS = [
  { key: "InputBSU", label: "Input<br/>BSU" },
  { key: "InputBroker", label: "Input<br/>Broker" },
  { key: "InputInject", label: "Input<br/>Inject" },
  { key: "InputMixer", label: "Input<br/>Mixer" },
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
  { key: "InputBahanBaku", label: "Input<br/>BahanBaku" },
  { key: "InputBroker", label: "Input<br/>Broker" },
  { key: "InputCrusher", label: "Input<br/>Crusher" },
  { key: "InputGilingan", label: "Input<br/>Gilingan" },
  { key: "InputMixer", label: "Input<br/>Mixer" },
  { key: "InputReject", label: "Input<br/>Reject" },
  { key: "InputWashing", label: "Input<br/>Washing" },
];

function buildTable({ className, nameWidth, head, keys, rows, totalLabel = "Total :", boldKeys = [], format = formatQty, totalFormat = format }) {
  const colCount = keys.length + 1;
  const valueWidth = ((100 - nameWidth) / keys.length).toFixed(3);

  const body = rows
    .map(
      (r) => `<tr>
        <td class="name">${escapeHtml(r.Jenis ?? "")}</td>
        ${keys.map((k) => `<td class="num${boldKeys.includes(k) ? " bold" : ""}">${format(r[k], k)}</td>`).join("")}
      </tr>`,
    )
    .join("");

  const totalRow = `<tr class="grand">
      <td class="num">${totalLabel}</td>
      ${keys.map((k) => `<td class="num">${totalFormat(sumBy(rows, k), k)}</td>`).join("")}
    </tr>`;

  return `<table class="${className}">
    <colgroup><col style="width:${nameWidth}%"/>${keys.map(() => `<col style="width:${valueWidth}%"/>`).join("")}</colgroup>
    <thead>${head}</thead>
    <tbody>
      ${body || `<tr><td colspan="${colCount}" class="empty">Tidak ada data.</td></tr>`}
      ${rows.length ? totalRow : ""}
    </tbody>
    <tfoot><tr><td colspan="${colCount}"></td></tr></tfoot>
  </table>`;
}

function buildMainTable(rows) {
  return buildTable({
    className: "main",
    nameWidth: 25.5,
    keys: VALUE_KEYS,
    rows: sortByJenis(rows),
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
  const data = sortByJenis(rows).map((r) => ({
    ...r,
    Total: INPUT_COLS.reduce((acc, c) => acc + (Number(r[c.key]) || 0), 0),
  }));
  return buildTable({
    className: "input",
    nameWidth: 29.3,
    keys: [...INPUT_COLS.map((c) => c.key), "Total"],
    rows: data,
    head: `<tr>
        <th>Jenis</th>
        ${INPUT_COLS.map((c) => `<th>${c.label}</th>`).join("")}
        <th>Total</th>
      </tr>`,
  });
}

function buildWasteTable(rows) {
  return buildTable({
    className: "waste",
    nameWidth: 76,
    keys: ["OutputWaste"],
    rows: sortByJenis(rows),
    totalLabel: "",
    head: `<tr><th>Jenis</th><th>Waste<br/>Bonggolan</th></tr>`,
  });
}

function buildMutasiBrokerHtml({ rows, inputRows, wasteRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}
  th { font-weight: 700; }
  table.input { width: 87%; margin-left: 2px; }
  table.waste { width: 33%; margin-left: 4px; }
  .section { margin-top: 40px; }
  .section.waste-section { margin-top: 24px; break-inside: avoid; }
</style>
</head>
<body>
  ${buildMainTable(rows)}
  <div class="section">
    <div class="section-title">Input</div>
    ${buildInputTable(inputRows)}
  </div>
  <div class="section waste-section">
    <div class="section-title">Waste</div>
    ${buildWasteTable(wasteRows)}
  </div>
</body>
</html>`;
}

// Judul + periode dicetak lewat header agar berulang di setiap halaman.
function buildHeaderTemplate({ title, tglAwal, tglAkhir }) {
  return `<div style="width:100%; text-align:center; font-family:Calibri,Carlito,Arial,sans-serif; color:#000;">
      <div style="width:33%; margin:0 auto; font-size:12.5px; padding-bottom:3px; border-bottom:1px solid #000;">${escapeHtml(title)}</div>
      <div style="font-size:11.5px; margin-top:4px;">Dari ${escapeHtml(formatDateDMY(tglAwal))} Sampai ${escapeHtml(formatDateDMY(tglAkhir))}</div>
    </div>`;
}

function renderMutasiBrokerPdf({ html, username, tglAwal, tglAkhir }) {
  return renderPdf({
    html,
    username,
    headerTemplate: buildHeaderTemplate({ title: "Laporan Mutasi Broker", tglAwal, tglAkhir }),
    marginTop: "21mm",
  });
}

module.exports = {
  buildMutasiBrokerHtml,
  renderMutasiBrokerPdf,
  buildTable,
  buildHeaderTemplate,
};
