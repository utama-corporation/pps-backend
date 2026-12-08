// src/modules/laporan/mutasi/mutasi-washing-pdf.js
// PDF Laporan Mutasi Washing (kolom bertingkat Masuk / Keluar) + tabel
// "Washing Produksi Input".
// Sumber data:
//   dbo.SP_PPSLapMutasiWashing    (@StartDate, @EndDate) -> tabel utama
//   dbo.SP_PPSLapSubMutasiWashing (@TglAwal, @TglAkhir)  -> Washing Produksi Input
//     Jenis, Berat (input washing), WashInput (input gilingan), InputBB
const {
  getBrowser,
  acquirePageSlot,
  releasePageSlot,
} = require("../../../core/utils/pdf/browser");

const MASUK_COLS = [
  { key: "BeratADJMasuk", label: "Adj<br/>Output" },
  { key: "BeratBSUMasuk", label: "BSU<br/>Output" },
  { key: "BeratProdMasuk", label: "Prod<br/>Output" },
];

const KELUAR_COLS = [
  { key: "BeratADJKeluar", label: "Adj<br/>Input" },
  { key: "BeratBSUKeluar", label: "BSU<br/>Input" },
  { key: "BeratBROKKeluar", label: "Broker Input<br/>Wash" },
  { key: "BeratWASHKeluar", label: "Wash Input<br/>Wash" },
];

// Urutan kolom angka tabel utama.
const VALUE_KEYS = [
  "BeratAwal",
  ...MASUK_COLS.map((c) => c.key),
  "BeratMasuk",
  ...KELUAR_COLS.map((c) => c.key),
  "BeratKeluar",
  "BeratAkhir",
];

const BOLD_KEYS = ["BeratMasuk", "BeratKeluar"];

// Urutan kolom angka tabel Washing Produksi Input.
const INPUT_COLS = [
  { key: "InputBB", label: "Input<br/>BBaku" },
  { key: "WashInput", label: "Input<br/>Gilingan" },
  { key: "Berat", label: "Input<br/>Washing" },
];

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// 1.234,56
function formatDecimal(value) {
  const n = Number(value) || 0;
  return n.toLocaleString("id-ID", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// Sama seperti formatDecimal, tapi nilai 0 / kosong ditampilkan kosong.
function formatQty(value) {
  return Math.abs(Number(value) || 0) < 0.005 ? "" : formatDecimal(value);
}

function formatDateDMY(value) {
  const raw = String(value ?? "").slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : raw;
}

function formatPrintedAt(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(date.getDate())}/${p(date.getMonth() + 1)}/${date.getFullYear()} ${p(
    date.getHours(),
  )}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function sumBy(rows, key) {
  return rows.reduce((acc, r) => acc + (Number(r[key]) || 0), 0);
}

function sortByJenis(rows) {
  return (Array.isArray(rows) ? rows : [])
    .slice()
    .sort((a, b) =>
      String(a.Jenis ?? "").localeCompare(String(b.Jenis ?? ""), "id", {
        sensitivity: "base",
      }),
    );
}

// Gaya, helper, dan renderer di file ini juga dipakai PDF mutasi broker.
const BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Calibri, Carlito, Arial, sans-serif; font-size: 10.5px; color: #000; }
  .title { width: 33%; margin: 0 auto; text-align: center; font-size: 12.5px; padding-bottom: 3px; border-bottom: 1px solid #000; }
  .subtitle { text-align: center; font-size: 11.5px; margin: 5px 0 18px; }
  table { border-collapse: collapse; table-layout: fixed; }
  table.main { width: 100%; }
  table.input { width: 51%; margin-left: 4px; }
  thead { display: table-header-group; }
  th { font-weight: 400; padding: 3px; line-height: 1.5; border: 1px solid #000; text-align: center; vertical-align: middle; }
  td { padding: 2px 4px; line-height: 1.3; border-left: 1px solid #000; border-right: 1px solid #000; white-space: nowrap; }
  /* tfoot kosong diulang Chrome di tiap halaman => garis penutup di setiap halaman */
  tfoot { display: table-footer-group; }
  tfoot td { border: none; border-top: 1px solid #000; padding: 0; height: 0; line-height: 0; font-size: 0; }
  tr { page-break-inside: avoid; }
  /* alternate shading; baris total tidak diarsir */
  tbody tr:nth-child(even):not(.grand) td { background: #f1f5f9; }
  td.name { text-align: left; overflow: hidden; text-overflow: ellipsis; padding-left: 6px; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.center { text-align: center; }
  .bold { font-weight: 700; }
  tr.grand td { font-weight: 700; padding-top: 5px; padding-bottom: 5px; border-top: 1px solid #000; border-bottom: 1px solid #000; }
  td.empty { text-align: center; padding: 12px 0; }
  .section { margin-top: 48px; }
  .section-title { font-size: 10.5px; font-weight: 700; margin: 0 0 4px 4px; break-after: avoid; }
`;

function buildMainTable(rows) {
  const data = sortByJenis(rows);
  const colCount = VALUE_KEYS.length + 1;
  const cellClass = (k) => (BOLD_KEYS.includes(k) ? "num bold" : "num");

  const body = data
    .map(
      (r) => `<tr>
        <td class="name">${escapeHtml(r.Jenis ?? "")}</td>
        ${VALUE_KEYS.map((k) => `<td class="${cellClass(k)}">${formatQty(r[k])}</td>`).join("")}
      </tr>`,
    )
    .join("");

  const totalRow = `<tr class="grand">
      <td class="num">Total :</td>
      ${VALUE_KEYS.map((k) => `<td class="num">${formatQty(sumBy(data, k))}</td>`).join("")}
    </tr>`;

  return `<table class="main">
    <colgroup><col style="width:25.3%"/>${VALUE_KEYS.map(() => `<col style="width:${(74.7 / VALUE_KEYS.length).toFixed(3)}%"/>`).join("")}</colgroup>
    <thead>
      <tr>
        <th rowspan="2">Jenis</th>
        <th rowspan="2">Awal</th>
        <th colspan="${MASUK_COLS.length}">Masuk</th>
        <th rowspan="2" class="bold">Total<br/>Masuk</th>
        <th colspan="${KELUAR_COLS.length}">Keluar</th>
        <th rowspan="2" class="bold">Total<br/>Keluar</th>
        <th rowspan="2">Akhir</th>
      </tr>
      <tr>
        ${[...MASUK_COLS, ...KELUAR_COLS].map((c) => `<th>${c.label}</th>`).join("")}
      </tr>
    </thead>
    <tbody>
      ${body || `<tr><td colspan="${colCount}" class="empty">Tidak ada data.</td></tr>`}
      ${data.length ? totalRow : ""}
    </tbody>
    <tfoot><tr><td colspan="${colCount}"></td></tr></tfoot>
  </table>`;
}

function buildInputTable(rows) {
  const data = sortByJenis(rows).map((r) => ({
    ...r,
    Total: INPUT_COLS.reduce((acc, c) => acc + (Number(r[c.key]) || 0), 0),
  }));
  const keys = [...INPUT_COLS.map((c) => c.key), "Total"];
  const colCount = keys.length + 1;

  const body = data
    .map(
      (r) => `<tr>
        <td class="name">${escapeHtml(r.Jenis ?? "")}</td>
        ${keys.map((k) => `<td class="num">${formatDecimal(r[k])}</td>`).join("")}
      </tr>`,
    )
    .join("");

  const totalRow = `<tr class="grand">
      <td class="center">Total</td>
      ${keys.map((k) => `<td class="num">${formatDecimal(sumBy(data, k))}</td>`).join("")}
    </tr>`;

  return `<table class="input">
    <colgroup><col style="width:36.8%"/>${keys.map(() => `<col style="width:${(63.2 / keys.length).toFixed(3)}%"/>`).join("")}</colgroup>
    <thead>
      <tr>
        <th>Jenis</th>
        ${INPUT_COLS.map((c) => `<th>${c.label}</th>`).join("")}
        <th>Total</th>
      </tr>
    </thead>
    <tbody>
      ${body || `<tr><td colspan="${colCount}" class="empty">Tidak ada data.</td></tr>`}
      ${data.length ? totalRow : ""}
    </tbody>
    <tfoot><tr><td colspan="${colCount}"></td></tr></tfoot>
  </table>`;
}

function buildMutasiWashingHtml({ tglAwal, tglAkhir, rows, inputRows }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
${BASE_CSS}</style>
</head>
<body>
  <div class="title">Laporan Mutasi Washing</div>
  <div class="subtitle">Dari ${escapeHtml(formatDateDMY(tglAwal))} Sampai ${escapeHtml(formatDateDMY(tglAkhir))}</div>
  ${buildMainTable(rows)}
  <div class="section">
    <div class="section-title">Washing Produksi Input</div>
    ${buildInputTable(inputRows)}
  </div>
</body>
</html>`;
}

async function renderMutasiWashingPdf({
  html,
  username,
  headerTemplate = "<span></span>",
  marginTop = "6mm",
}) {
  const who = String(username ?? "-").trim() || "-";
  const printedAt = formatPrintedAt();

  await acquirePageSlot();
  let page;
  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    await page.setContent(html, { waitUntil: "domcontentloaded" });

    return Buffer.from(
      await page.pdf({
        format: "A4",
        landscape: true,
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate,
        footerTemplate: `
          <div style="width:100%; font-size:8px; font-style:italic; font-family:Calibri,Carlito,Arial,sans-serif; display:flex; justify-content:space-between; padding:0 8mm;">
            <span>Print by ${escapeHtml(who)} on ${escapeHtml(printedAt)}</span>
            <span>Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span>
          </div>`,
        margin: { top: marginTop, right: "6mm", bottom: "12mm", left: "6mm" },
      }),
    );
  } finally {
    if (page) await page.close();
    releasePageSlot();
  }
}

module.exports = {
  buildMutasiWashingHtml,
  renderMutasiWashingPdf,
  BASE_CSS,
  escapeHtml,
  formatQty,
  formatDateDMY,
  sumBy,
  sortByJenis,
};
