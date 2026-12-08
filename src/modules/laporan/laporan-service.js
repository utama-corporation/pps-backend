const sql = require('mssql');
const puppeteer = require('puppeteer');
const { poolPromise } = require('../../core/config/db');
const { badReq, notFound } = require('../../core/utils/http-error');
const { buildRekapHtml, buildRekapHarianHtml, HARIAN_LABEL, renderRekapPdf } = require('./rekap/rekap-pdf');
const {
  buildProduktivitasBrokerHtml,
  renderProduktivitasBrokerPdf,
} = require('./produktivitas/produktivitas-broker-pdf');
const {
  buildProduktivitasWashingHtml,
  renderProduktivitasWashingPdf,
} = require('./produktivitas/produktivitas-washing-pdf');
const {
  buildDashboardProduktifitasHtml,
  renderDashboardProduktifitasPdf,
} = require('./produktivitas/dashboard-produktifitas-pdf');
const { buildMutasiHtml, renderMutasiPdf } = require('./mutasi/mutasi-pdf');
const {
  buildMutasiWashingHtml,
  renderMutasiWashingPdf,
} = require('./mutasi/mutasi-washing-pdf');
const {
  buildMutasiBrokerHtml,
  renderMutasiBrokerPdf,
} = require('./mutasi/mutasi-broker-pdf');
const {
  buildMutasiCrusherHtml,
  renderMutasiCrusherPdf,
} = require('./mutasi/mutasi-crusher-pdf');
const {
  buildMutasiGilinganHtml,
  renderMutasiGilinganPdf,
} = require('./mutasi/mutasi-gilingan-pdf');
const {
  buildMutasiMixerHtml,
  renderMutasiMixerPdf,
} = require('./mutasi/mutasi-mixer-pdf');
const {
  buildMutasiBarangJadiHtml,
  renderMutasiBarangJadiPdf,
} = require('./mutasi/mutasi-barang-jadi-pdf');
const {
  buildMutasiFurnitureWipHtml,
  renderMutasiFurnitureWipPdf,
} = require('./mutasi/mutasi-furniture-wip-pdf');
const {
  buildMutasiBahanBakuHtml,
  renderMutasiBahanBakuPdf,
} = require('./mutasi/mutasi-bahan-baku-pdf');

function parseDate(value, label) {
  const raw = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw badReq(`${label} wajib berformat YYYY-MM-DD`);
  }
  return raw;
}

function parseIntParam(value, label, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw badReq(`${label} wajib diisi`);
  }
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) throw badReq(`${label} harus berupa angka`);
  return n;
}

function normalizeValue(value) {
  if (value instanceof Date) {
    const p = (n) => String(n).padStart(2, '0');
    const date = `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
    const hh = p(value.getHours());
    const mm = p(value.getMinutes());
    const ss = p(value.getSeconds());
    if (hh === '00' && mm === '00' && ss === '00') return date;
    return `${date} ${hh}:${mm}:${ss}`;
  }
  if (value instanceof Buffer) return value.toString('hex');
  return value;
}

function toResult(result) {
  const recordset = result.recordset || [];
  const columnMap = result.recordset?.columns || {};
  const columnKeys = Object.keys(columnMap);
  const keys = columnKeys.length
    ? columnKeys
    : recordset.length
      ? Object.keys(recordset[0])
      : [];
  const columns = keys.map((key) => ({ key, label: key }));
  const rows = recordset.map((row) => {
    const out = {};
    for (const key of keys) out[key] = normalizeValue(row[key]);
    return out;
  });
  return { columns, rows, totalRows: rows.length };
}

async function runSp(spName, inputs) {
  const pool = await poolPromise;
  const request = pool.request();
  for (const input of inputs) {
    request.input(input.name, input.type, input.value);
  }
  const result = await request.execute(spName);
  return toResult(result);
}

async function runQuery(text, inputs = []) {
  const pool = await poolPromise;
  const request = pool.request();
  for (const input of inputs) {
    request.input(input.name, input.type, input.value);
  }
  const result = await request.query(text);
  return toResult(result);
}

async function getWarehouseOptions() {
  const result = await runQuery(`
    SELECT NamaWarehouse
    FROM [dbo].[MstWarehouse]
    WHERE Enable = 1
    ORDER BY NamaWarehouse ASC;
  `);
  const names = result.rows.map((row) => row.NamaWarehouse);
  return ['ALL', ...names];
}

async function stokBahanBaku({ tglAkhir, warehouse }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  return runSp('dbo.SP_LapStokBahanBakuV2', [
    { name: 'TglAkhir', type: sql.Date, value: tanggal },
    { name: 'Warehouse', type: sql.VarChar(100), value: wh },
  ]);
}

const STOK_BAHAN_BAKU_LABELS = {
  DateCreate: 'Tanggal',
  NoBahanBaku: 'No. Bahan Baku',
  NoPallet: 'No. Pallet',
  NoSak: 'No. Sak',
  Jenis: 'Jenis',
  NmSupplier: 'Supplier',
  NamaWarehouse: 'Warehouse',
  Warehouse: 'Warehouse',
  Blok: 'Blok',
  IdLokasi: 'Lokasi',
  JmlhPallet: 'Jumlah Pallet',
  JmlhSak: 'Jumlah Sak',
  Berat: 'Berat (Kg)',
  Qty: 'Qty',
  Sisa: 'Sisa',
};

function reportColumnLabel(key) {
  if (STOK_BAHAN_BAKU_LABELS[key]) return STOK_BAHAN_BAKU_LABELS[key];
  return String(key)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (char) => char.toUpperCase());
}

function isReportNumber(value, key) {
  if (value === null || value === undefined || value === '') return false;
  if (/^(id|no)/i.test(key)) return false;
  return typeof value === 'number' || /qty|jumlah|jml|berat|sisa|stok|sak|pallet/i.test(key);
}

function formatReportValue(value, key) {
  if (value === null || value === undefined || value === '') return '-';
  if (value instanceof Date || (/date|tanggal/i.test(key) && /^\d{4}-\d{2}-\d{2}/.test(String(value)))) {
    return formatDateId(value);
  }
  if (isReportNumber(value, key)) return formatNumber(value, 2);
  return String(value);
}

function getFieldKey(row, names) {
  const keys = Object.keys(row || {});
  return keys.find((key) => names.some((name) => key.toLowerCase() === name.toLowerCase()));
}

function buildStokBahanBakuCrosstab(data) {
  const sourceRows = data.rows || [];
  const groups = new Map();
  const warehouses = new Set();
  let jenisKey;
  let warehouseKey;
  let sakKey;
  let beratKey;

  for (const source of sourceRows) {
    jenisKey ||= getFieldKey(source, [
      'Jenis',
      'NamaJenis',
      'NamaJenisPlastik',
      'JenisPlastik',
      'NmJenis',
      'NamaBahanBaku',
    ]);
    warehouseKey ||= getFieldKey(source, ['NamaWarehouse', 'Warehouse', 'NamaGudang']);
    sakKey ||= getFieldKey(source, ['JmlhSak', 'JumlahSak', 'Sak', 'QtySak']);
    beratKey ||= getFieldKey(source, ['Berat', 'TotalBerat', 'BeratKg']);
    const jenis = String((jenisKey && source[jenisKey]) ?? '-').trim() || '-';
    const gudang = String((warehouseKey && source[warehouseKey]) ?? '(Tanpa Warehouse)').trim() || '(Tanpa Warehouse)';
    warehouses.add(gudang);
    if (!groups.has(jenis)) groups.set(jenis, new Map());
    const byWarehouse = groups.get(jenis);
    const current = byWarehouse.get(gudang) || { sak: 0, berat: 0 };
    current.sak += Number((sakKey && source[sakKey]) ?? 0) || 0;
    current.berat += Number((beratKey && source[beratKey]) ?? 0) || 0;
    byWarehouse.set(gudang, current);
  }

  const warehouseList = [...warehouses].sort((a, b) => {
    if (a === '(Tanpa Warehouse)') return 1;
    if (b === '(Tanpa Warehouse)') return -1;
    return a.localeCompare(b, 'id');
  });
  const rows = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'id')).map((jenis) => {
    const byWarehouse = groups.get(jenis);
    const row = { jenis, cells: {}, total: { sak: 0, berat: 0 } };
    for (const gudang of warehouseList) {
      const cell = byWarehouse.get(gudang) || { sak: 0, berat: 0 };
      row.cells[gudang] = cell;
      row.total.sak += cell.sak;
      row.total.berat += cell.berat;
    }
    return row;
  });
  const grand = { sak: 0, berat: 0 };
  for (const row of rows) {
    grand.sak += row.total.sak;
    grand.berat += row.total.berat;
  }
  return { rows, warehouseList, grand };
}

function buildStokBahanBakuHtml({ tglAkhir, warehouse, data, title = 'LAPORAN STOK BAHAN BAKU', jenisLabel = 'Jenis Bahan Baku' }) {
  const cross = buildStokBahanBakuCrosstab(data);
  const { rows, warehouseList, grand } = cross;
  const fmt = (value, digits = 0) => formatNumber(value, digits);
  const warehouseHeaders = warehouseList
    .map((gudang) => `<th colspan="2">${escapeHtml(gudang)}</th>`)
    .join('');
  const metricHeaders = warehouseList.map(() => '<th>Jmlh Sak</th><th>Berat</th>').join('');
  const body = rows.map((row, index) => `
    <tr><td class="center">${index + 1}</td><td>${escapeHtml(row.jenis)}</td>
      ${warehouseList.map((gudang) => `<td class="right">${fmt(row.cells[gudang].sak)}</td><td class="right">${fmt(row.cells[gudang].berat, 2)}</td>`).join('')}
      <td class="right strong">${fmt(row.total.sak)}</td><td class="right strong">${fmt(row.total.berat, 2)}</td>
    </tr>`).join('');
  const colCount = 2 + (warehouseList.length * 2) + 2;

  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><style>
*{box-sizing:border-box;margin:0;padding:0}body{font-family:'Segoe UI',Arial,sans-serif;font-size:8px;color:#1e293b}
.report-header{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #1e40af;padding-bottom:8px;margin-bottom:10px}.report-title{font-size:16px;font-weight:700;color:#1e40af}.report-subtitle{font-size:9px;color:#64748b;margin-top:3px}.report-meta{text-align:right;font-size:8px;color:#475569}
.summary{display:flex;gap:8px;margin-bottom:9px}.summary-title,.summary-card{border:1px solid #cbd5e1;padding:6px 9px}.summary-title{background:#1e40af;color:#fff;font-weight:700;min-width:130px}.summary-card{min-width:110px}.summary-label{font-size:7px;color:#64748b;text-transform:uppercase}.summary-value{font-size:12px;font-weight:700;color:#1e40af}
table.data{width:100%;border-collapse:collapse;table-layout:fixed}table.data th{background:#1e40af;color:#fff;font-size:7px;text-transform:uppercase;padding:4px;border:1px solid #1e3a8a;white-space:nowrap}table.data td{padding:3px 4px;border:1px solid #e2e8f0;white-space:nowrap}table.data tr:nth-child(even) td{background:#f8fafc}.right{text-align:right}.center{text-align:center}.strong{font-weight:700;background:#eef2ff!important}.grand-total{display:table;width:100%;margin-top:8px;page-break-inside:avoid;background:#1e40af;color:#fff;font-weight:700;border:1px solid #1e3a8a}.grand-total > div{display:table-cell;padding:5px 6px}.grand-total .label{text-align:center}.grand-total .value{text-align:right;width:70px}
</style></head><body><div class="report-header"><div><div class="report-title">${escapeHtml(title)}</div><div class="report-subtitle">Posisi stok per tanggal: ${escapeHtml(formatDateId(tglAkhir))} &middot; Warehouse: ${escapeHtml(warehouse)}</div></div><div class="report-meta">Dicetak: ${escapeHtml(new Date().toLocaleString('id-ID'))}</div></div>
<div class="summary"><div class="summary-title">WAREHOUSE SUMMARY</div><div class="summary-card"><div class="summary-label">Jmlh Sak</div><div class="summary-value">${fmt(grand.sak)}</div></div><div class="summary-card"><div class="summary-label">Berat</div><div class="summary-value">${fmt(grand.berat, 2)} Kg</div></div></div>
<table class="data"><colgroup><col style="width:34px"/><col style="width:150px"/>${warehouseList.map(() => '<col style="width:62px"/><col style="width:70px"/>').join('')}<col style="width:62px"/><col style="width:70px"/></colgroup><thead><tr><th rowspan="2">No</th><th rowspan="2">${escapeHtml(jenisLabel)}</th>${warehouseHeaders}<th colspan="2">TOTAL</th></tr><tr>${metricHeaders}<th>Jmlh Sak</th><th>Berat</th></tr></thead><tbody>${body || `<tr><td colspan="${colCount}" class="center">Tidak ada data.</td></tr>`}</tbody></table><div class="grand-total"><div class="label">TOTAL KESELURUHAN</div>${warehouseList.map((gudang) => `<div class="value">${fmt(rows.reduce((sum, row) => sum + row.cells[gudang].sak, 0))}</div><div class="value">${fmt(rows.reduce((sum, row) => sum + row.cells[gudang].berat, 0), 2)}</div>`).join('')}<div class="value">${fmt(grand.sak)}</div><div class="value">${fmt(grand.berat, 2)}</div></div></body></html>`;
}

async function renderStokCrosstabPdf({ html, username }) {
  const who = String(username ?? '-').trim() || '-';
  const printedAt = new Date().toLocaleString('id-ID', {
    weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const browser = await getPdfBrowser();
  const page = await browser.newPage();
  try {
    await page.goto('about:blank', { waitUntil: 'domcontentloaded' });
    await page.evaluate((content) => { document.open(); document.write(content); document.close(); }, html);
    return await page.pdf({
      format: 'A4', landscape: true, printBackground: true, displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;font-size:8px;color:#94a3b8;font-family:'Segoe UI',Arial,sans-serif;display:flex;justify-content:space-between;padding:0 8mm"><span>Print by ${escapeHtml(who)} on ${escapeHtml(printedAt)}</span><span>Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span></div>`,
      margin: { top: '8mm', right: '8mm', bottom: '14mm', left: '8mm' },
    });
  } finally {
    await page.close();
  }
}

async function getStokBahanBakuPdf({ tglAkhir, warehouse, username }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  const data = await stokBahanBaku({ tglAkhir: tanggal, warehouse: wh });
  const html = buildStokBahanBakuHtml({ tglAkhir: tanggal, warehouse: wh, data });
  return renderStokCrosstabPdf({ html, username });
}

// Kategori stok yang punya PDF crosstab (Jenis x Warehouse) seperti bahan baku.
const STOK_PDF_META = {
  washing: { title: 'LAPORAN STOK WASHING', jenisLabel: 'Jenis Washing' },
  broker: { title: 'LAPORAN STOK BROKER', jenisLabel: 'Jenis Broker' },
};

async function getStokUmumPdf(jenis, { tglAkhir, warehouse, username }) {
  const meta = STOK_PDF_META[jenis];
  if (!meta) throw notFound(`PDF laporan stok '${jenis}' tidak tersedia`);
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  const data = await stokUmum(jenis, { tglAkhir: tanggal, warehouse: wh });
  const html = buildStokBahanBakuHtml({ tglAkhir: tanggal, warehouse: wh, data, ...meta });
  return renderStokCrosstabPdf({ html, username });
}

async function mutasiBahanBaku({ tglAwal, tglAkhir }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runSp('dbo.SP_PPSLapMutasiBahanBaku', [
    { name: 'StartDate', type: sql.Date, value: start },
    { name: 'EndDate', type: sql.Date, value: end },
  ]);
}

async function getMutasiBahanBakuPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const data = await mutasiBahanBaku({ tglAwal: start, tglAkhir: end });
  const html = buildMutasiBahanBakuHtml({ tglAwal: start, tglAkhir: end, rows: data.rows });
  return renderMutasiBahanBakuPdf({ html, username });
}

const STOK_SP = {
  washing: 'dbo.SP_LapStokWashingV2',
  broker: 'dbo.SP_LapStokBrokerV2',
  bonggolan: 'dbo.SP_LapStokBonggolanV2',
  crusher: 'dbo.SP_LapStokCrusherV2',
  gilingan: 'dbo.SP_LapStokGilinganV2',
  mixer: 'dbo.SP_LapStokMixerV2',
  'furniture-wip': 'dbo.SP_LapStokFurnitureWIPV2',
  'barang-jadi': 'dbo.SP_LapStokBarangjadiV2',
};

async function stokUmum(jenis, { tglAkhir, warehouse }) {
  const sp = STOK_SP[jenis];
  if (!sp) throw notFound(`Laporan stok '${jenis}' tidak dikenal`);
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  return runSp(sp, [
    { name: 'TglAkhir', type: sql.Date, value: tanggal },
    { name: 'Warehouse', type: sql.VarChar(100), value: wh },
  ]);
}

async function stokReject({ tglAkhir, warehouse }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  const value = wh === 'ALL' || wh === 'SEMUA' ? null : wh;
  return runSp('dbo.SP_LaporanStockLabelReject', [
    { name: 'TglAkhir', type: sql.Date, value: tanggal },
    { name: 'WarehouseName', type: sql.NVarChar(100), value },
  ]);
}

const MUTASI_SP = {
  washing: 'SP_PPSLapMutasiWashing',
  broker: 'SP_PPSLapMutasiBroker',
  bonggolan: 'SP_PPSLapMutasiBonggolan',
  crusher: 'SP_PPSLapMutasiCrusher',
  gilingan: 'SP_PPSLapMutasiGilingan',
  mixer: 'SP_PPSLapMutasiMixer',
  reject: 'SP_PPSLapMutasiReject',
  'furniture-wip': 'SP_PPSLapMutasiFurnitureWIP',
  'barang-jadi': 'SP_PPSLapMutasiBarangJadi',
};

async function mutasiUmum(jenis, { tglAwal, tglAkhir }) {
  const sp = MUTASI_SP[jenis];
  if (!sp) throw notFound(`Laporan mutasi '${jenis}' tidak dikenal`);
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runSp(sp, [
    { name: 'StartDate', type: sql.Date, value: start },
    { name: 'EndDate', type: sql.Date, value: end },
  ]);
}

/**
 * Data mutasi + daftar kolom (dibutuhkan PDF supaya header tetap tampil
 * walau tidak ada baris data).
 */
async function getMutasiResult(jenis, { tglAwal, tglAkhir }) {
  const sp = MUTASI_SP[jenis];
  if (!sp) throw notFound(`Laporan mutasi '${jenis}' tidak dikenal`);
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');

  const pool = await poolPromise;
  const result = await pool
    .request()
    .input('StartDate', sql.Date, start)
    .input('EndDate', sql.Date, end)
    .execute(sp);

  const keys =
    result.recordset && result.recordset.length
      ? Object.keys(result.recordset[0])
      : [];
  const rows = (result.recordset || []).map((row) => {
    const out = {};
    for (const key of keys) out[key] = normalizeValue(row[key]);
    return out;
  });

  return { keys, rows, tglAwal: start, tglAkhir: end };
}

// Mutasi washing punya format sendiri: tabel mutasi + "Washing Produksi Input".
async function getMutasiWashingPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const [data, input] = await Promise.all([
    mutasiUmum('washing', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiWashing', [
      { name: 'TglAwal', type: sql.Date, value: start },
      { name: 'TglAkhir', type: sql.Date, value: end },
    ]),
  ]);
  const html = buildMutasiWashingHtml({
    tglAwal: start,
    tglAkhir: end,
    rows: data.rows,
    inputRows: input.rows,
  });
  return renderMutasiWashingPdf({ html, username });
}

// Mutasi broker: tabel mutasi + tabel "Input" + tabel "Waste".
async function getMutasiBrokerPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const params = [
    { name: 'StartDate', type: sql.Date, value: start },
    { name: 'EndDate', type: sql.Date, value: end },
  ];
  const [data, input, waste] = await Promise.all([
    mutasiUmum('broker', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiBroker', params),
    runSp('dbo.SP_PPSLapWasteMutasiBroker', params),
  ]);
  const html = buildMutasiBrokerHtml({
    rows: data.rows,
    inputRows: input.rows,
    wasteRows: waste.rows,
  });
  return renderMutasiBrokerPdf({ html, username, tglAwal: start, tglAkhir: end });
}

// Mutasi crusher: tabel mutasi + tabel "Input" bonggolan.
async function getMutasiCrusherPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const [data, input] = await Promise.all([
    mutasiUmum('crusher', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiCrusher', [
      { name: 'StartDate', type: sql.Date, value: start },
      { name: 'EndDate', type: sql.Date, value: end },
    ]),
  ]);
  const html = buildMutasiCrusherHtml({
    tglAwal: start,
    tglAkhir: end,
    rows: data.rows,
    inputRows: input.rows,
  });
  return renderMutasiCrusherPdf({ html, username });
}

// Mutasi gilingan: tabel mutasi + tabel "Input" (bonggolan, crusher, reject).
async function getMutasiGilinganPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const [data, input] = await Promise.all([
    mutasiUmum('gilingan', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiGilingan', [
      { name: 'StartDate', type: sql.Date, value: start },
      { name: 'EndDate', type: sql.Date, value: end },
    ]),
  ]);
  const html = buildMutasiGilinganHtml({ rows: data.rows, inputRows: input.rows });
  return renderMutasiGilinganPdf({ html, username, tglAwal: start, tglAkhir: end });
}

// Mutasi mixer: tabel mutasi + tabel input (BB, broker, gilingan, mixer).
async function getMutasiMixerPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const [data, input] = await Promise.all([
    mutasiUmum('mixer', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiMixer', [
      { name: 'StartDate', type: sql.Date, value: start },
      { name: 'EndDate', type: sql.Date, value: end },
    ]),
  ]);
  const html = buildMutasiMixerHtml({ rows: data.rows, inputRows: input.rows });
  return renderMutasiMixerPdf({ html, username, tglAwal: start, tglAkhir: end });
}

// Mutasi barang jadi: tabel mutasi + tabel "Input" + tabel "Waste".
async function getMutasiBarangJadiPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const params = [
    { name: 'StartDate', type: sql.Date, value: start },
    { name: 'EndDate', type: sql.Date, value: end },
  ];
  const [data, input, waste] = await Promise.all([
    mutasiUmum('barang-jadi', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiBarangJadi', params),
    runSp('dbo.SP_PPSLapWasteMutasiBarangJadi', params),
  ]);
  const html = buildMutasiBarangJadiHtml({
    rows: data.rows,
    inputRows: input.rows,
    wasteRows: waste.rows,
  });
  return renderMutasiBarangJadiPdf({ html, username, tglAwal: start, tglAkhir: end });
}

// Mutasi furniture WIP: tabel mutasi + tabel "Input" + tabel "Waste".
async function getMutasiFurnitureWipPdf({ tglAwal, tglAkhir, username }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  const params = [
    { name: 'StartDate', type: sql.Date, value: start },
    { name: 'EndDate', type: sql.Date, value: end },
  ];
  const [data, input, waste] = await Promise.all([
    mutasiUmum('furniture-wip', { tglAwal: start, tglAkhir: end }),
    runSp('dbo.SP_PPSLapSubMutasiFurnitureWIP', params),
    runSp('dbo.SP_PPSLapWasteMutasiFurnitureWIP', params),
  ]);
  const html = buildMutasiFurnitureWipHtml({
    rows: data.rows,
    inputRows: input.rows,
    wasteRows: waste.rows,
  });
  return renderMutasiFurnitureWipPdf({ html, username, tglAwal: start, tglAkhir: end });
}

async function getMutasiPdf({ jenis, tglAwal, tglAkhir, username }) {
  const key = String(jenis ?? '').trim();
  if (key === 'washing') {
    return getMutasiWashingPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'broker') {
    return getMutasiBrokerPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'crusher') {
    return getMutasiCrusherPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'gilingan') {
    return getMutasiGilinganPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'mixer') {
    return getMutasiMixerPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'barang-jadi') {
    return getMutasiBarangJadiPdf({ tglAwal, tglAkhir, username });
  }
  if (key === 'furniture-wip') {
    return getMutasiFurnitureWipPdf({ tglAwal, tglAkhir, username });
  }
  const data = await getMutasiResult(key, { tglAwal, tglAkhir });
  const html = buildMutasiHtml({
    jenis: key,
    tglAwal: data.tglAwal,
    tglAkhir: data.tglAkhir,
    keys: data.keys,
    rows: data.rows,
  });
  return renderMutasiPdf({ html, username });
}

const PENERIMAAN_QUERY = `
  DECLARE @TglAwal AS Date;
  DECLARE @TglAkhir AS Date;
  SET @TglAwal = @Awal;
  SET @TglAkhir = @Akhir;

  SELECT A.DateCreate, B.DateUsage, A.Jenis, A.NoBahanBaku, B.NoPallet, B.NoSak,
    B.Berat, A.NmSupplier, B.Keterangan, A.Moisture, A.MeltingIndex, A.Elasticity,
    A.IdStatus, A.MoistureSTD, A.MltIndxSTD, A.ElasticSTD
  FROM (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, D.NmSupplier, B.NoPallet,
      B.Moisture, B.MeltingIndex, B.Elasticity, B.IdStatus,
      C.Moisture AS MoistureSTD, C.MeltingIndex AS MltIndxSTD, C.Elasticity AS ElasticSTD
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    INNER JOIN [dbo].[MstSupplier] D ON D.IdSupplier = A.IdSupplier
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
  ) A
  LEFT JOIN (
    SELECT A.DateCreate, D.DateUsage, C.Jenis, A.NoBahanBaku, B.NoPallet,
      D.NoSak AS NoSak, D.Berat AS Berat, B.Keterangan
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    INNER JOIN [dbo].[BahanBaku_d] D ON D.NoBahanBaku = A.NoBahanBaku AND D.NoPallet = B.NoPallet
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
  ) B ON B.NoBahanBaku = A.NoBahanBaku AND B.NoPallet = A.NoPallet
  ORDER BY A.NoBahanBaku, A.NoPallet ASC;
`;

async function penerimaanBahanBaku({ tglAwal, tglAkhir }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runQuery(PENERIMAAN_QUERY, [
    { name: 'Awal', type: sql.Date, value: start },
    { name: 'Akhir', type: sql.Date, value: end },
  ]);
}

const KARTU_STOK_QUERY = `
  SELECT A.DateCreate, A.Jenis, A.NoBahanBaku, A.JlmhPallet, B.JmlhSak,
    C.BeratBB, D.NmSupplier, E.Keterangan
  FROM (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, COUNT(B.NoPallet) AS JlmhPallet
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
    GROUP BY A.DateCreate, C.Jenis, A.NoBahanBaku
  ) A
  LEFT JOIN (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, COUNT(D.NoSak) AS JmlhSak
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    INNER JOIN [dbo].[BahanBaku_d] D ON D.NoBahanBaku = B.NoBahanBaku AND D.NoPallet = B.NoPallet
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
    GROUP BY A.DateCreate, C.Jenis, A.NoBahanBaku
  ) B ON B.DateCreate = A.DateCreate AND B.Jenis = A.Jenis AND B.NoBahanBaku = A.NoBahanBaku
  LEFT JOIN (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, SUM(D.Berat) AS BeratBB
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    INNER JOIN [dbo].[BahanBaku_d] D ON D.NoBahanBaku = B.NoBahanBaku AND D.NoPallet = B.NoPallet
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
    GROUP BY A.DateCreate, C.Jenis, A.NoBahanBaku
  ) C ON C.DateCreate = A.DateCreate AND C.Jenis = A.Jenis AND C.NoBahanBaku = A.NoBahanBaku
  LEFT JOIN (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, D.NmSupplier
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    INNER JOIN [dbo].[MstSupplier] D ON D.IdSupplier = A.IdSupplier
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
    GROUP BY A.DateCreate, C.Jenis, A.NoBahanBaku, D.NmSupplier
  ) D ON D.DateCreate = A.DateCreate AND D.Jenis = A.Jenis AND D.NoBahanBaku = A.NoBahanBaku
  LEFT JOIN (
    SELECT A.DateCreate, C.Jenis, A.NoBahanBaku, B.Keterangan
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBakuPallet_h] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[MstJenisPlastik] C ON C.IdJenisPlastik = B.IdJenisPlastik
    WHERE A.DateCreate >= @TglAwal AND A.DateCreate <= @TglAkhir
    GROUP BY A.DateCreate, C.Jenis, A.NoBahanBaku, B.Keterangan
  ) E ON E.DateCreate = A.DateCreate AND E.Jenis = A.Jenis AND E.NoBahanBaku = A.NoBahanBaku
  WHERE E.Keterangan IS NOT NULL
  GROUP BY A.DateCreate, A.Jenis, A.NoBahanBaku, A.JlmhPallet, B.JmlhSak,
    C.BeratBB, D.NmSupplier, E.Keterangan
  ORDER BY A.DateCreate ASC;
`;

async function kartuStokBahanBaku({ tglAwal, tglAkhir }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runQuery(KARTU_STOK_QUERY, [
    { name: 'TglAwal', type: sql.Date, value: start },
    { name: 'TglAkhir', type: sql.Date, value: end },
  ]);
}

function umurQuery(periodeCount) {
  const joins = [];
  for (let i = 1; i <= periodeCount; i += 1) {
    const prev = i === 1 ? null : `@Umur${i - 1}`;
    const condition =
      i === 1
        ? `DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 <= @Umur1`
        : `DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 > ${prev} AND DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 <= @Umur${i}`;
    joins.push(`
  LEFT JOIN (
    SELECT Jenis, SUM(Berat) AS Periode${i}
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBaku_d] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[BahanBakuPallet_h] C ON C.NoBahanBaku = A.NoBahanBaku AND C.NoPallet = B.NoPallet
    INNER JOIN [dbo].[MstJenisPlastik] D ON D.IdJenisPlastik = C.IdJenisPlastik
    WHERE DateUsage IS NULL AND ${condition}
    GROUP BY Jenis
  ) P${i} ON P${i}.Jenis = A.Jenis`);
  }

  const selects = [];
  for (let i = 1; i <= periodeCount; i += 1) {
    selects.push(`P${i}.Periode${i}`);
  }

  return `
  SELECT A.Jenis, ${selects.join(', ')}
  FROM (
    SELECT Jenis
    FROM [dbo].[BahanBaku_h] A
    INNER JOIN [dbo].[BahanBaku_d] B ON B.NoBahanBaku = A.NoBahanBaku
    INNER JOIN [dbo].[BahanBakuPallet_h] C ON C.NoBahanBaku = A.NoBahanBaku AND C.NoPallet = B.NoPallet
    INNER JOIN [dbo].[MstJenisPlastik] D ON D.IdJenisPlastik = C.IdJenisPlastik
    WHERE DateUsage IS NULL
    GROUP BY Jenis
  ) A
  ${joins.join('\n')};
`;
}

async function umurBahanBaku(query) {
  const umur1 = parseIntParam(query.umur1, 'Umur 1', 30);
  const umur2 = parseIntParam(query.umur2, 'Umur 2', 60);
  const umur3 = parseIntParam(query.umur3, 'Umur 3', 90);
  const umur4 = parseIntParam(query.umur4, 'Umur 4', 120);
  const umur5 = parseIntParam(query.umur5, 'Umur 5', 150);
  return runQuery(umurQuery(5), [
    { name: 'Umur1', type: sql.Int, value: umur1 },
    { name: 'Umur2', type: sql.Int, value: umur2 },
    { name: 'Umur3', type: sql.Int, value: umur3 },
    { name: 'Umur4', type: sql.Int, value: umur4 },
    { name: 'Umur5', type: sql.Int, value: umur5 },
  ]);
}

const UMUR_KATEGORI = {
  washing: {
    header: 'Washing_h',
    detail: 'INNER JOIN Washing_d B ON B.NoWashing = A.NoWashing',
    master: 'INNER JOIN MstJenisPlastik D ON D.IdJenisPlastik = A.IdJenisPlastik',
    select: 'Jenis',
    groupBy: 'Jenis',
    key: 'Jenis',
  },
  broker: {
    header: 'Broker_h',
    detail: 'INNER JOIN Broker_d B ON B.NoBroker = A.NoBroker',
    master: 'INNER JOIN MstJenisPlastik D ON D.IdJenisPlastik = A.IdJenisPlastik',
    select: 'Jenis',
    groupBy: 'Jenis',
    key: 'Jenis',
  },
  mixer: {
    header: 'Mixer_h',
    detail: 'INNER JOIN Mixer_d B ON B.NoMixer = A.NoMixer',
    master: 'INNER JOIN MstMixer D ON D.IdMixer = A.IdMixer',
    select: 'Jenis',
    groupBy: 'Jenis',
    key: 'Jenis',
  },
  bonggolan: {
    header: 'Bonggolan',
    detail: '',
    master: 'INNER JOIN MstBonggolan B ON B.IdBonggolan = A.IdBonggolan',
    select: 'NamaBonggolan as Jenis',
    groupBy: 'NamaBonggolan',
    key: 'NamaBonggolan',
  },
  crusher: {
    header: 'Crusher',
    detail: '',
    master: 'INNER JOIN MstCrusher B ON B.IdCrusher = A.IdCrusher',
    select: 'NamaCrusher as Jenis',
    groupBy: 'NamaCrusher',
    key: 'NamaCrusher',
  },
  gilingan: {
    header: 'Gilingan',
    detail: '',
    master: 'INNER JOIN MstGilingan B ON B.IdGilingan = A.IdGilingan',
    select: 'NamaGilingan as Jenis',
    groupBy: 'NamaGilingan',
    key: 'NamaGilingan',
  },
};

function umurKategoriQuery(cfg) {
  const from = `${cfg.header} A ${cfg.detail} ${cfg.master}`;
  const base = `SELECT ${cfg.select} FROM ${from} WHERE DateUsage IS NULL GROUP BY ${cfg.groupBy}`;
  const joins = [];
  const selects = [];
  for (let i = 1; i <= 6; i += 1) {
    let cond;
    if (i === 1) {
      cond = 'DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 <= @Umur1';
    } else if (i === 6) {
      cond = 'DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 > @Umur5';
    } else {
      cond = `DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 > @Umur${i - 1} AND DATEDIFF(DAY, A.DateCreate, GETDATE()) + 1 <= @Umur${i}`;
    }
    joins.push(`LEFT JOIN (
    SELECT ${cfg.groupBy}, SUM(Berat) AS Periode${i} FROM ${from}
    WHERE DateUsage IS NULL AND ${cond}
    GROUP BY ${cfg.groupBy}
  ) T${i} ON T${i}.${cfg.key} = A.Jenis`);
    selects.push(`T${i}.Periode${i}`);
  }
  return `SELECT A.Jenis, ${selects.join(', ')} FROM (
  ${base}
) A
  ${joins.join('\n')};`;
}

async function umurKategori(jenis, query) {
  const cfg = UMUR_KATEGORI[jenis];
  if (!cfg) throw notFound(`Laporan umur '${jenis}' tidak dikenal`);
  const inputs = [];
  for (let i = 1; i <= 5; i += 1) {
    inputs.push({ name: `Umur${i}`, type: sql.Int, value: parseIntParam(query[`umur${i}`], `Umur ${i}`, i * 30) });
  }
  return runQuery(umurKategoriQuery(cfg), inputs);
}

const PRODUKSI_QUERIES = {
  washing: `
    Select A.NoProduksi, (B.Jenis) As NmBahanMasuk, (C.Jenis) As NmBahanHasil, A.TglProduksi,
      (B.NmSupplier) As Supplier, D.NamaMesin, B.[Input], C.[Output]
    From
    (Select NoProduksi, IdOperator, IdMesin, TglProduksi From WashingProduksi_h) A
    Left Join (Select A.NoProduksi, E.Jenis, F.NmSupplier, Sum(D.Berat) As Input
      From WashingProduksiInput A
      Inner Join BahanBaku_h B On B.NoBahanBaku = A.NoBahanBaku
      Inner Join BahanBakuPallet_h C On C.NoBahanBaku = B.NoBahanBaku
      Inner Join BahanBaku_d D On D.NoBahanBaku = C.NoBahanBaku And D.NoPallet = C.NoPallet
      Inner Join MstJenisPlastik E On E.IdJenisPlastik = C.IdJenisPlastik
      Inner Join MstSupplier F On F.IdSupplier = B.IdSupplier
      Group By A.NoProduksi, E.Jenis, F.NmSupplier
    ) B On B.NoProduksi = A.NoProduksi
    Left Join (Select A.NoProduksi, C.Jenis, Sum(D.Berat) As Output
      From WashingProduksiOutput A
      Inner Join Washing_h B On B.NoWashing = A.NoWashing
      Inner Join MstJenisPlastik C On C.IdJenisPlastik = B.IdJenisPlastik
      Inner Join Washing_d D On D.NoWashing = B.NoWashing
      Group By A.NoProduksi, C.Jenis
    ) C On C.NoProduksi = A.NoProduksi
    Inner Join MstMesin D On D.IdMesin = A.IdMesin
    Where A.TglProduksi >= @TglAwal And A.TglProduksi <= @TglAkhir
    Group By A.NoProduksi, B.Jenis, C.Jenis, A.TglProduksi, B.NmSupplier, D.NamaMesin,
      B.[Input], C.[Output]
    Order By A.NoProduksi Asc;
  `,
  broker: `
    Select C.NoProduksi, B.DateCreate, G.NamaMesin, F.NamaOperator, D.Jam, D.Shift,
      E.Jenis, Sum(A.Berat) As Berat
    From Broker_d A
    Inner Join Broker_h B On B.NoBroker = A.NoBroker
    Inner Join BrokerProduksiOutput C On C.NoBroker = A.NoBroker And C.NoSak = A.NoSak
    Inner Join BrokerProduksi_h D On D.NoProduksi = C.NoProduksi
    Inner Join MstJenisPlastik E On E.IdJenisPlastik = B.IdJenisPlastik
    Inner Join MstOperator F On F.IdOperator = D.IdOperator
    Inner Join MstMesin G On G.IdMesin = D.IdMesin
    Where B.DateCreate >= @TglAwal And B.DateCreate <= @TglAkhir
    Group By C.NoProduksi, B.DateCreate, G.NamaMesin, F.NamaOperator, D.Jam, D.Shift, E.Jenis;
  `,
  crusher: `
    Select A.NoCrusherProduksi, A.Tanggal, E.NamaMesin, F.NamaOperator, A.Jam, A.Shift,
      Sum(C.Berat) As Berat, D.NamaCrusher
    From CrusherProduksi_h A
    Inner Join CrusherProduksiOutput B On B.NoCrusherProduksi = A.NoCrusherProduksi
    Inner Join Crusher C On C.NoCrusher = B.NoCrusher
    Inner Join MstCrusher D On D.IdCrusher = C.IdCrusher
    Inner Join MstMesin E On E.IdMesin = A.IdMesin
    Inner Join MstOperator F On F.IdOperator = A.IdOperator
    Where A.Tanggal >= @TglAwal And A.Tanggal <= @TglAkhir
    Group By A.NoCrusherProduksi, A.Tanggal, E.NamaMesin, F.NamaOperator, A.Jam, A.Shift, D.NamaCrusher;
  `,
  gilingan: `
    Select A.NoProduksi, A.Tanggal, D.NamaMesin, E.NamaOperator, A.Jam,
      A.Shift, F.NamaGilingan, C.Berat
    From GilinganProduksi_h A
    Inner Join GilinganProduksiOutput B On B.NoProduksi = A.NoProduksi
    Inner Join Gilingan C On C.NoGilingan = B.NoGilingan
    Inner Join MstMesin D On D.IdMesin = A.IdMesin
    Inner Join MstOperator E On E.IdOperator = A.IdOperator
    Inner Join MstGilingan F On F.IdGilingan = C.IdGilingan
    Where A.Tanggal >= @TglAwal And A.Tanggal <= @TglAkhir;
  `,
  mixer: `
    Select A.NoProduksi, A.TglProduksi, E.NamaMesin, D.NamaOperator, G.Jenis, A.Shift,
      Sum(C.Berat) As Berat
    From MixerProduksi_h A
    Inner Join MixerProduksiOutput B On B.NoProduksi = A.NoProduksi
    Inner Join Mixer_d C On C.NoMixer = B.NoMixer And C.NoSak = B.NoSak
    Inner Join Mixer_h F On F.NoMixer = B.NoMixer
    Inner Join MstOperator D On D.IdOperator = A.IdOperator
    Inner Join MstMesin E On E.IdMesin = A.IdMesin
    Inner Join MstMixer G On G.IdMixer = F.IdMixer
    Where A.TglProduksi >= @TglAwal And A.TglProduksi <= @TglAkhir
    Group By A.NoProduksi, A.TglProduksi, E.NamaMesin, D.NamaOperator, G.Jenis, A.Shift
    Order By A.NoProduksi Asc;
  `,
};

async function produksiKategori(jenis, { tglAwal, tglAkhir }) {
  const text = PRODUKSI_QUERIES[jenis];
  if (!text) throw notFound(`Laporan produksi '${jenis}' tidak dikenal`);
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runQuery(text, [
    { name: 'TglAwal', type: sql.Date, value: start },
    { name: 'TglAkhir', type: sql.Date, value: end },
  ]);
}

const REKAP_SP = {
  washing: 'SP_LapRekapProduksiWashing',
  broker: 'SP_LapRekapProduksiBroker',
  crusher: 'SP_LapRekapProduksiCrusher',
  gilingan: 'SP_LapRekapProduksiGilingan',
  mixer: 'SP_LapRekapProduksiMixer',
  'inject-bj': 'SP_LapRekapProduksiInject_BJ',
  'inject-fwip': 'SP_LapRekapProduksiInject_FWIP',
  packing: 'SP_LapRekapProduksiPacking_BJ',
  'hot-stamping': 'SP_LapRekapProduksiHotStamping_FWIP',
  'pasang-kunci': 'SP_LapRekapProduksiPKunci_FWIP',
  spanner: 'SP_LapRekapProduksiSpanner_FWIP',
};

async function rekapProduksi(jenis, { tglAkhir }) {
  const sp = REKAP_SP[jenis];
  if (!sp) throw notFound(`Laporan rekap '${jenis}' tidak dikenal`);
  const tanggal = parseDate(tglAkhir, 'Tanggal');
  return runSp(sp, [{ name: 'PerTgl', type: sql.Date, value: tanggal }]);
}

async function semuaLabel() {
  return runSp('SP_LaporanSemuaLabel', []);
}

async function dashboardProduktifitas({ tglAkhir }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal');
  return runSp('sp_LapDashboardProduktifitas', [{ name: 'Tanggal', type: sql.Date, value: tanggal }]);
}

async function getDashboardProduktifitasPdf({ tglAkhir }) {
  const data = await dashboardProduktifitas({ tglAkhir });
  const html = buildDashboardProduktifitasHtml({ rows: data.rows });
  return renderDashboardProduktifitasPdf({ html });
}

async function hasilProduksi({ tglAwal, tglAkhir }) {
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runSp('SP_LaporanHasilProduksi', [
    { name: 'TglAwal', type: sql.Date, value: start },
    { name: 'TglAkhir', type: sql.Date, value: end },
  ]);
}

const PRODUKTIVITAS_SP = {
  washing: { sp: 'SP_LapProduktivitasWashing', start: 'StartDate', end: 'EndDate' },
  broker: { sp: 'SP_LapProduktivitasBroker', start: 'StartDate', end: 'EndDate' },
};

async function produktivitas(jenis, { tglAwal, tglAkhir }) {
  const cfg = PRODUKTIVITAS_SP[jenis];
  if (!cfg) throw notFound(`Laporan produktivitas '${jenis}' tidak dikenal`);
  const start = parseDate(tglAwal, 'Tanggal awal');
  const end = parseDate(tglAkhir, 'Tanggal akhir');
  return runSp(cfg.sp, [
    { name: cfg.start, type: sql.Date, value: start },
    { name: cfg.end, type: sql.Date, value: end },
  ]);
}

async function getProduktivitasBrokerPdf({ tglAwal, tglAkhir }) {
  const awal = parseDate(tglAwal, 'Tanggal awal');
  const akhir = parseDate(tglAkhir, 'Tanggal akhir');
  const data = await produktivitas('broker', { tglAwal: awal, tglAkhir: akhir });
  const html = buildProduktivitasBrokerHtml({
    tglAwal: awal,
    tglAkhir: akhir,
    rows: data.rows,
  });
  return renderProduktivitasBrokerPdf({ html });
}

async function getProduktivitasWashingPdf({ tglAwal, tglAkhir, username }) {
  const awal = parseDate(tglAwal, 'Tanggal awal');
  const akhir = parseDate(tglAkhir, 'Tanggal akhir');
  const data = await produktivitas('washing', { tglAwal: awal, tglAkhir: akhir });
  const html = buildProduktivitasWashingHtml({
    tglAwal: awal,
    tglAkhir: akhir,
    rows: data.rows,
  });
  return renderProduktivitasWashingPdf({ html, username });
}

async function rekapHarian({ jenis, tglAkhir }) {
  const key = String(jenis ?? '').trim();
  if (!REKAP_SP[key]) throw notFound(`Laporan rekap '${key}' tidak dikenal`);
  return rekapProduksi(key, { tglAkhir });
}

async function getRekapProduksiPdf({ jenis, tglAkhir, username }) {
  const key = String(jenis ?? '').trim();
  const tanggal = parseDate(tglAkhir, 'Tanggal');
  const data = await rekapProduksi(key, { tglAkhir: tanggal });
  if (HARIAN_LABEL[key]) {
    const html = buildRekapHarianHtml({ jenis: key, label: HARIAN_LABEL[key], tglAkhir: tanggal, rows: data.rows });
    return renderRekapPdf({ html, username, portrait: true });
  }
  const html = buildRekapHtml({ jenis: key, tglAkhir: tanggal, rows: data.rows });
  return renderRekapPdf({ html, username });
}

// ---------------------------------------------------------------------------
// Laporan Stok Barang Dagang — SP_LapStokBarangDagang(@TglAkhir, @Warehouse)
// ---------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateId(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatNumber(value, digits = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('id-ID', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

async function stokBarangDagang({ tglAkhir, warehouse }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  const result = await runSp('dbo.SP_LapStokBarangDagang', [
    { name: 'TglAkhir', type: sql.Date, value: tanggal },
    { name: 'Warehouse', type: sql.VarChar(100), value: wh },
  ]);

  // SP tidak mengurangi pemakaian partial: Qty parent tidak berkurang saat
  // dipartial, sisa = Qty − SUM(BarangDagangPartial.Qty). 
  //untuktestpush
  const partial = await runQuery(`
    SELECT NoBarangDagang, SUM(ISNULL(Qty, 0)) AS TotalPartialQty
    FROM [dbo].[BarangDagangPartial]
    GROUP BY NoBarangDagang;
  `);
  const partialByLabel = new Map(
    partial.rows.map((r) => [
      String(r.NoBarangDagang ?? '').trim(),
      Number(r.TotalPartialQty) || 0,
    ]),
  );

  const rows = result.rows
    .map((row) => {
      const used = partialByLabel.get(String(row.NoBarangDagang ?? '').trim());
      if (!used) return row;
      return { ...row, Qty: Math.max(0, (Number(row.Qty) || 0) ) };
    })
    .filter((row) => Number(row.Qty) > 0);

  return { columns: result.columns, rows, totalRows: rows.length };
}

function buildStokBarangDagangHtml({ tglAkhir, warehouse, rows }) {
  const totalQty = rows.reduce((s, r) => s + Number(r.Qty || 0), 0);

  const bodyRows = rows
    .map(
      (r) => `
        <tr>
          <td class="center">${escapeHtml(formatDateId(r.DateCreate))}</td>
          <td>${escapeHtml(r.NoBarangDagang ?? '-')}</td>
          <td>${escapeHtml(r.NamaBarangDagang ?? '-')}</td>
          <td>${escapeHtml(r.NamaWarehouse ?? '-')}</td>
          <td>${escapeHtml(r.Blok ?? '-')}</td>
          <td>${escapeHtml(r.IdLokasi ?? '-')}</td>
          <td class="right">${formatNumber(r.Qty)}</td>
        </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 9px; color: #1e293b; }
  .report-header {
    display: flex; justify-content: space-between; align-items: flex-end;
    border-bottom: 2px solid #1e40af; padding-bottom: 8px; margin-bottom: 12px;
  }
  .report-title { font-size: 16px; font-weight: 700; color: #1e40af; }
  .report-subtitle { font-size: 10px; color: #64748b; margin-top: 2px; }
  .report-meta { text-align: right; font-size: 9px; color: #475569; }
  table.data { width: 100%; border-collapse: collapse; }
  table.data th {
    background: #1e40af; color: #fff; font-size: 8px; text-transform: uppercase;
    letter-spacing: 0.3px; padding: 5px 6px; border: 1px solid #1e3a8a;
  }
  table.data td { padding: 4px 6px; border: 1px solid #e2e8f0; }
  table.data tr:nth-child(even) td { background: #f8fafc; }
  .center { text-align: center; }
  .right { text-align: right; }
  .summary-strip { display: flex; gap: 10px; margin-bottom: 10px; }
  .summary-card { flex: 1; border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 10px; }
  .summary-label { font-size: 8px; color: #64748b; text-transform: uppercase; }
  .summary-value { font-size: 14px; font-weight: 700; color: #1e40af; }
  tfoot td {
    background: #eef2ff !important; font-weight: 700; border-top: 2px solid #1e40af;
  }
</style>
</head>
<body>
  <div class="report-header">
    <div>
      <div class="report-title">Laporan Stok Barang Dagang</div>
      <div class="report-subtitle">
        Posisi stok per tanggal: ${escapeHtml(formatDateId(tglAkhir))} &middot;
        Warehouse: ${escapeHtml(warehouse)}
      </div>
    </div>
    <div class="report-meta">Dicetak: ${escapeHtml(new Date().toLocaleString('id-ID'))}</div>
  </div>

  <div class="summary-strip">
    <div class="summary-card">
      <div class="summary-label">Total Baris</div>
      <div class="summary-value">${rows.length}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Total Qty</div>
      <div class="summary-value">${formatNumber(totalQty)}</div>
    </div>
  </div>

  <table class="data">
    <thead>
      <tr>
        <th class="center">Tanggal</th>
        <th>No. Barang Dagang</th>
        <th>Nama Barang Dagang</th>
        <th>Warehouse</th>
        <th>Blok</th>
        <th>Lokasi</th>
        <th class="right">Qty</th>
      </tr>
    </thead>
    <tbody>${
      bodyRows ||
      '<tr><td colspan="7" class="center">Tidak ada data.</td></tr>'
    }</tbody>
    <tfoot>
      <tr>
        <td colspan="6" class="center">TOTAL</td>
        <td class="right">${formatNumber(totalQty)}</td>
      </tr>
    </tfoot>
  </table>
</body>
</html>`;
}

let pdfBrowserPromise;

async function getPdfBrowser() {
  if (!pdfBrowserPromise) {
    pdfBrowserPromise = puppeteer.launch({
      headless: 'shell',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
  }
  return pdfBrowserPromise;
}

async function getStokBarangDagangPdf({ tglAkhir, warehouse, username }) {
  const tanggal = parseDate(tglAkhir, 'Tanggal akhir');
  const wh = String(warehouse ?? 'ALL').trim() || 'ALL';
  const who = String(username ?? '-').trim() || '-';
  const printedAt = new Date().toLocaleString('id-ID', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const data = await stokBarangDagang({ tglAkhir: tanggal, warehouse: wh });
  const html = buildStokBarangDagangHtml({ tglAkhir: tanggal, warehouse: wh, rows: data.rows });

  const browser = await getPdfBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 794, height: 1123 });

  try {
    await page.goto('about:blank', { waitUntil: 'domcontentloaded' });
    await page.evaluate((h) => {
      document.open();
      document.write(h);
      document.close();
    }, html);

    return await page.pdf({
      format: 'A4',
      landscape: false,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `
        <div style="width:100%; font-size:8px; color:#94a3b8; font-family:'Segoe UI',Arial,sans-serif; display:flex; justify-content:space-between; padding:08mm;">
          <span>Print by ${escapeHtml(who)} on ${escapeHtml(printedAt)}</span>
          <span>Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span>
        </div>`,
      margin: { top: '8mm', right: '8mm', bottom: '14mm', left: '8mm' },
    });
  } finally {
    await page.close();
  }
}

module.exports = {
  getWarehouseOptions,
  stokBahanBaku,
  mutasiBahanBaku,
  penerimaanBahanBaku,
  kartuStokBahanBaku,
  umurBahanBaku,
  stokUmum,
  stokReject,
  mutasiUmum,
  umurKategori,
  produksiKategori,
  rekapProduksi,
  getRekapProduksiPdf,
  getMutasiPdf,
  getMutasiResult,
  semuaLabel,
  dashboardProduktifitas,
  getDashboardProduktifitasPdf,
  hasilProduksi,
  produktivitas,
  getProduktivitasBrokerPdf,
  getProduktivitasWashingPdf,
  rekapHarian,
  stokBarangDagang,
  getStokBarangDagangPdf,
  getStokBahanBakuPdf,
  getMutasiBahanBakuPdf,
  getStokUmumPdf,
  getPdfBrowser,
  escapeHtml,
};
