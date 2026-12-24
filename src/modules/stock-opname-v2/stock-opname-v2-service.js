const { sql, poolPromise } = require("../../core/config/db");
const {
  getAllKategori,
} = require("../master-kategori/master-kategori-service");
const { getJenisByKategori } = require("../master-jenis/master-jenis-service");
const { generateNextCode } = require("../../core/utils/sequence-code-helper");
const { applyAuditContext } = require("../../core/utils/db-audit-context");
const {
  assertNotLocked,
  toDateOnly,
  formatYMD,
} = require("../../core/shared/tutup-transaksi-guard");
const {
  badReq,
  notFound,
  conflict,
  forbidden,
} = require("../../core/utils/http-error");
const {
  STOCK_OPNAME_SNAPSHOT_CONFIG,
} = require("../../core/config/stock-opname-snapshot.config");
const {
  buildStockOpnameV2ReportHtml,
} = require("../../core/utils/pdf/templates/stock-opname-v2-pdf/stock-opname-v2-report-pdf");
const {
  generatePdf: generatePdfPdfmake,
  generateBelumDitemukanPdf,
} = require("./report-pdfmake");
const MAX_LOKASI_PER_USER = 2;
const PDF_UNSCANNED_DETAIL_LIMIT = 2000;
const PDF_MISMATCH_DETAIL_LIMIT = 300;

const STOCK_OPNAME_STATUS = {
  NOT_STARTED: "not_started",
  IN_PROGRESS: "in_progress",
  COMPLETED: "completed",
};

// Sentinel dipakai saat label snapshot tidak punya Blok/IdLokasi tercatat
// (mis. label belum pernah ditempatkan). Dikembalikan ke client sebagai
// grouping "Lokasi Tidak Diketahui" alih-alih disembunyikan begitu saja.
const UNKNOWN_BLOK_CODE = "TIDAK_DIKETAHUI";
const UNKNOWN_LOCATION_ID = 0;
const UNKNOWN_LOCATION_LABEL = "Lokasi Tidak Diketahui";

// Kategori yang dihitung per pcs/qty (bukan berat). Kolom metrik di tabel
// snapshot berbeda: furniturewip & barangjadi memakai Pcs, barangdagang Qty.
const PCS_METRIC_CATEGORIES = new Set(["furniturewip", "barangjadi", "barangdagang"]);

function isPcsMetric(categoryCode) {
  return PCS_METRIC_CATEGORIES.has(categoryCode);
}

function pcsMetricColumn(categoryCode) {
  return categoryCode === "barangdagang" ? "Qty" : "Pcs";
}

// Stock opname v2 memakai tanggal WIB (UTC+7), bukan UTC, supaya batas
// "hari ini" mengikuti waktu operasional gudang di Indonesia.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

// Tanggal "hari ini" menurut WIB, dinormalisasi ke date-only (UTC-midnight dari
// komponen Y/M/D WIB) supaya kompatibel dengan sql.Date dan helper
// toDateOnly/formatYMD yang semuanya berbasis getUTC*.
function wibTodayDateOnly() {
  return toDateOnly(new Date(Date.now() + WIB_OFFSET_MS));
}

// ================================================================
// Penugasan lokasi (MstUserLokasiAccess) — kepala gudang menugaskan user ke
// lokasi UNTUK SATU SESI STOCK OPNAME tertentu (di-scope NoSO). Begitu NoSO
// selesai, baris terkait dihapus (lihat revokeAccessByStockOpname, dipanggil
// dari completeStockOpname di bawah).
// ================================================================

async function listAllUsers() {
  const pool = await poolPromise;
  const result = await pool.request().query(`
    SELECT TOP (1000)
      IdUsername,
      Username,
      FName,
      LName,
      DefaultPage,
      Status,
      IsEnable,
      EmployeeID,
      CompanyID,
      Nik
    FROM [dbo].[MstUsername]
    WHERE IsEnable = 1
    ORDER BY Username ASC;
  `);
  return result.recordset || [];
}

async function listUsersByLokasi(blok, idLokasi, stockOpnameNo) {
  const pool = await poolPromise;
  const noso = String(stockOpnameNo || "").trim();
  const request = pool
    .request()
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi);
  if (noso) request.input("noso", sql.VarChar(20), noso);

  const result = await request.query(`
      SELECT a.NoSO, a.Blok, a.IdLokasi, a.IdUsername, u.Username, u.FName, u.LName, a.CreatedAt
      FROM [dbo].[MstUserLokasiAccess] a
      LEFT JOIN [dbo].[MstUsername] u ON u.IdUsername = a.IdUsername
      WHERE a.Blok = @blok AND a.IdLokasi = @idLokasi
      ${noso ? "AND a.NoSO = @noso" : ""}
      ORDER BY u.Username ASC;
    `);
  return result.recordset || [];
}

// Semua baris milik user yang MASIH ADA di tabel ini otomatis berarti
// "masih berjalan" — begitu NoSO-nya complete, baris dihapus.
async function listLokasiByUser(idUsername) {
  const pool = await poolPromise;
  const result = await pool.request().input("idUsername", sql.Int, idUsername)
    .query(`
      SELECT a.NoSO, a.Blok, a.IdLokasi, a.IdUsername, a.CreatedAt, l.Description AS description, l.KodeLokasi AS kodeLokasi, l.IdLokasiInduk AS idLokasiInduk
      FROM [dbo].[MstUserLokasiAccess] a
      LEFT JOIN [dbo].[MstLokasi] l
        ON l.Blok = a.Blok AND l.IdLokasi = a.IdLokasi
      WHERE a.IdUsername = @idUsername
      ORDER BY a.Blok ASC, a.IdLokasi ASC;
    `);
  return result.recordset || [];
}

async function assignAccess({ blok, idLokasi, idUsername, stockOpnameNo }) {
  const noso = String(stockOpnameNo || "").trim();
  if (!noso) throw badReq("stockOpnameNo wajib diisi");

  const pool = await poolPromise;

  const existingRes = await pool
    .request()
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi)
    .input("idUsername", sql.Int, idUsername).query(`
      SELECT DISTINCT a.Blok, a.IdLokasi, u.Username
      FROM [dbo].[MstUserLokasiAccess] a
      LEFT JOIN [dbo].[MstUsername] u ON u.IdUsername = a.IdUsername
      WHERE a.IdUsername = @idUsername
        AND NOT (a.Blok = @blok AND a.IdLokasi = @idLokasi);
    `);

  const otherLokasi = existingRes.recordset || [];
  if (otherLokasi.length >= MAX_LOKASI_PER_USER) {
    const username = otherLokasi[0]?.Username || `#${idUsername}`;
    const lokasiList = otherLokasi
      .map((r) => `${r.Blok}${r.IdLokasi}`)
      .join(", ");
    throw conflict(
      `User ${username} sudah memiliki ${MAX_LOKASI_PER_USER} lokasi (${lokasiList}), tidak bisa menambah lokasi baru`,
    );
  }

  await pool
    .request()
    .input("noso", sql.VarChar(20), noso)
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi)
    .input("idUsername", sql.Int, idUsername).query(`
      IF NOT EXISTS (
        SELECT 1 FROM [dbo].[MstUserLokasiAccess]
        WHERE NoSO = @noso AND Blok = @blok AND IdLokasi = @idLokasi AND IdUsername = @idUsername
      )
      INSERT INTO [dbo].[MstUserLokasiAccess] (NoSO, Blok, IdLokasi, IdUsername)
      VALUES (@noso, @blok, @idLokasi, @idUsername);
    `);
  return { stockOpnameNo: noso, blok, idLokasi, idUsername };
}

async function revokeAccess({ blok, idLokasi, idUsername, stockOpnameNo }) {
  const noso = String(stockOpnameNo || "").trim();
  if (!noso) throw badReq("stockOpnameNo wajib diisi");

  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("noso", sql.VarChar(20), noso)
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi)
    .input("idUsername", sql.Int, idUsername).query(`
      DELETE FROM [dbo].[MstUserLokasiAccess]
      WHERE NoSO = @noso AND Blok = @blok AND IdLokasi = @idLokasi AND IdUsername = @idUsername;
    `);

  if (result.rowsAffected[0] === 0) {
    throw notFound(
      `Assignment untuk user ${idUsername} pada lokasi ${blok}/${idLokasi} (NoSO ${noso}) tidak ditemukan`,
    );
  }

  return { stockOpnameNo: noso, blok, idLokasi, idUsername };
}

// Dipanggil dari completeStockOpname (di bawah) saat NoSO ditandai selesai —
// semua penugasan lokasi utk NoSO tsb sudah tidak relevan. `tx` opsional:
// kalau dikirim (sql.Transaction), DELETE ikut transaksi yang sama supaya
// atomic dengan proses complete.
async function revokeAccessByStockOpname(stockOpnameNo, tx) {
  const noso = String(stockOpnameNo || "").trim();
  if (!noso) return;

  const request = tx ? new sql.Request(tx) : (await poolPromise).request();
  await request.input("noso", sql.VarChar(20), noso).query(`
    DELETE FROM [dbo].[MstUserLokasiAccess] WHERE NoSO = @noso;
  `);
}

async function listAllowedUsersGroupedByLokasi(blok, stockOpnameNo) {
  const pool = await poolPromise;
  const noso = String(stockOpnameNo || "").trim();
  const request = pool.request().input("blok", sql.VarChar(100), blok);
  if (noso) request.input("noso", sql.VarChar(20), noso);

  const result = await request.query(`
      SELECT a.IdLokasi, a.IdUsername, u.Username, u.FName, u.LName
      FROM [dbo].[MstUserLokasiAccess] a
      LEFT JOIN [dbo].[MstUsername] u ON u.IdUsername = a.IdUsername
      WHERE a.Blok = @blok
      ${noso ? "AND a.NoSO = @noso" : ""}
      ORDER BY a.IdLokasi ASC, u.Username ASC;
    `);

  const map = new Map();
  for (const row of result.recordset || []) {
    if (!map.has(row.IdLokasi)) map.set(row.IdLokasi, []);
    map.get(row.IdLokasi).push({
      idUsername: row.IdUsername,
      username: row.Username,
      fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
    });
  }
  return map;
}

async function isUserAllowedForLokasi({
  blok,
  idLokasi,
  idUsername,
  stockOpnameNo,
}) {
  const pool = await poolPromise;
  const noso = String(stockOpnameNo || "").trim();
  const request = pool
    .request()
    .input("blok", sql.VarChar(100), blok)
    .input("idLokasi", sql.Int, idLokasi)
    .input("idUsername", sql.Int, idUsername);
  if (noso) request.input("noso", sql.VarChar(20), noso);

  const result = await request.query(`
      SELECT TOP 1 1 AS found
      FROM [dbo].[MstUserLokasiAccess]
      WHERE Blok = @blok AND IdLokasi = @idLokasi AND IdUsername = @idUsername
      ${noso ? "AND NoSO = @noso" : ""};
    `);
  return (result.recordset || []).length > 0;
}

// Info waktu yang dipakai server: waktu proses Node.js + waktu SQL Server.
// Berguna untuk debugging beda zona waktu antara app, DB, dan client.
async function getServerTime() {
  const nodeNow = new Date();
  let database = null;
  try {
    const pool = await poolPromise;
    const res = await pool.request().query(`
      SELECT
        SYSDATETIMEOFFSET()        AS nowOffset,
        SYSUTCDATETIME()           AS utc,
        GETDATE()                  AS local,
        SERVERPROPERTY('MachineName') AS machine
    `);
    const row = res.recordset?.[0] || {};
    database = {
      now: row.nowOffset ?? null,
      utc: row.utc ?? null,
      local: row.local ?? null,
      machine: row.machine ?? null,
    };
  } catch (err) {
    database = { error: err.message };
  }

  return {
    node: {
      iso: nodeNow.toISOString(),
      epochMs: nodeNow.getTime(),
      timezone:
        Intl.DateTimeFormat().resolvedOptions().timeZone || process.env.TZ || null,
      offsetMinutes: -nodeNow.getTimezoneOffset(),
      local: nodeNow.toString(),
    },
    database,
  };
}

async function getAllKategoriWithStatus({ year, month } = {}) {
  const kategoriList = await getAllKategori();
  if (!kategoriList.length) return kategoriList;

  const pool = await poolPromise;
  const now = new Date();

  const yearNum =
    year !== undefined && year !== null && year !== ""
      ? Number(year)
      : now.getFullYear();
  if (!Number.isInteger(yearNum)) {
    throw badReq("year wajib berupa integer valid");
  }
  const monthNum =
    month !== undefined && month !== null && month !== ""
      ? Number(month)
      : now.getMonth() + 1;
  if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) {
    throw badReq("month wajib berupa integer 1-12");
  }

  const ranked = await pool
    .request()
    .input("year", sql.Int, yearNum)
    .input("month", sql.Int, monthNum).query(`
      ;WITH ranked AS (
        SELECT
          NoSO, IdKategori, Tanggal, IsComplete, DateComplete,
          ROW_NUMBER() OVER (PARTITION BY IdKategori ORDER BY Tanggal DESC, NoSO DESC) AS rn
        FROM dbo.StockOpname_h
        WHERE IdKategori IS NOT NULL
          AND YEAR(Tanggal) = @year
          AND MONTH(Tanggal) = @month
      )
      SELECT IdKategori, NoSO, Tanggal, IsComplete, DateComplete FROM ranked WHERE rn = 1;
    `);

  const statusByIdKategori = new Map(
    ranked.recordset.map((r) => [r.IdKategori, r]),
  );

  return Promise.all(
    kategoriList.map(async (k) => {
      const base = {
        categoryId: k.IdKategori,
        categoryCode: k.KodeKategori,
        categoryName: k.NamaKategori,
      };
      const row = statusByIdKategori.get(k.IdKategori);
      if (!row) {
        return {
          ...base,
          stockOpnameNo: null,
          status: STOCK_OPNAME_STATUS.NOT_STARTED,
          labelCount: 0,
          scannedCount: 0,
          startDate: null,
          completedAt: null,
          workingLocationCount: 0,
          workingLocations: [],
        };
      }

      const categoryCode = String(k.KodeKategori || "")
        .trim()
        .toLowerCase();
      const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];

      let labelCount = 0;
      let scannedCount = 0;
      if (cfg) {
        const scannedMatchSql = [
          "h.NoSO = src.NoSO",
          ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
        ].join(" AND ");

        const countRes = await pool
          .request()
          .input("stockOpnameNo", sql.VarChar, row.NoSO).query(`
          SELECT
            COUNT(*) AS labelCount,
            SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
          FROM dbo.${cfg.snapshotTable} AS src
          LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
          WHERE src.NoSO = @stockOpnameNo;
        `);
        labelCount = countRes.recordset?.[0]?.labelCount || 0;
        scannedCount = countRes.recordset?.[0]?.scannedCount || 0;
      }

      // Lokasi yang sedang dikerjakan (masih ada penugasan aktif) untuk sesi
      // stock opname ini — baris di MstUserLokasiAccess selalu berarti
      // "masih berjalan" (lihat catatan di listLokasiByUser).
      const workingRes = await pool
        .request()
        .input("stockOpnameNo", sql.VarChar, row.NoSO).query(`
          SELECT a.Blok, a.IdLokasi, l.Description AS description, l.KodeLokasi AS kodeLokasi, l.IdLokasiInduk AS idLokasiInduk,
            a.IdUsername, u.Username, u.FName, u.LName
          FROM [dbo].[MstUserLokasiAccess] a
          LEFT JOIN [dbo].[MstUsername] u ON u.IdUsername = a.IdUsername
          LEFT JOIN [dbo].[MstLokasi] l ON l.Blok = a.Blok AND l.IdLokasi = a.IdLokasi
          WHERE a.NoSO = @stockOpnameNo
          ORDER BY a.Blok ASC, a.IdLokasi ASC, u.Username ASC;
        `);

      const workingLocationsMap = new Map();
      for (const wr of workingRes.recordset || []) {
        const key = `${wr.Blok}${wr.IdLokasi}`;
        if (!workingLocationsMap.has(key)) {
          workingLocationsMap.set(key, {
            lokasi: wr.kodeLokasi || key,
            idLokasiInduk: wr.idLokasiInduk ?? null,
            description: wr.description ?? null,
            users: [],
          });
        }
        workingLocationsMap.get(key).users.push({
          idUsername: wr.IdUsername,
          username: wr.Username,
          fullName: [wr.FName, wr.LName].filter(Boolean).join(" ") || null,
        });
      }
      const workingLocations = Array.from(workingLocationsMap.values());

      return {
        ...base,
        stockOpnameNo: row.NoSO,
        status: row.IsComplete
          ? STOCK_OPNAME_STATUS.COMPLETED
          : STOCK_OPNAME_STATUS.IN_PROGRESS,
        labelCount,
        scannedCount,
        startDate: row.Tanggal ?? null,
        completedAt: row.DateComplete ?? null,
        workingLocationCount: workingLocations.length,
        workingLocations,
      };
    }),
  );
}

// Riwayat sesi stock opname per kategori (termasuk yang sudah lewat bulan/completed).
// Endpoint kategori (getAllKategoriWithStatus) cuma nunjukin status TERKINI (1 SO
// teraktif per kategori) — untuk lihat SO bulan-bulan sebelumnya pakai fungsi ini.
async function getStockOpnameRiwayat({
  categoryId,
  year,
  month,
  page = 1,
  pageSize = 20,
}) {
  const categoryIdNum = Number(categoryId);
  if (!Number.isInteger(categoryIdNum) || categoryIdNum <= 0) {
    throw badReq("categoryId wajib berupa integer valid");
  }

  const pool = await poolPromise;

  const categoryRes = await pool
    .request()
    .input("categoryId", sql.Int, categoryIdNum).query(`
      SELECT KodeKategori, NamaKategori FROM dbo.MstKategori WHERE IdKategori = @categoryId;
    `);
  const categoryRow = categoryRes.recordset?.[0];
  if (!categoryRow) {
    throw notFound(
      `MstKategori tidak ditemukan untuk categoryId: ${categoryIdNum}`,
    );
  }
  const categoryCode = String(categoryRow.KodeKategori || "")
    .trim()
    .toLowerCase();
  const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];

  const yearNum =
    year !== undefined && year !== null && year !== "" ? Number(year) : null;
  if (
    year !== undefined &&
    year !== null &&
    year !== "" &&
    !Number.isInteger(yearNum)
  ) {
    throw badReq("year wajib berupa integer valid");
  }
  const monthNum =
    month !== undefined && month !== null && month !== ""
      ? Number(month)
      : null;
  if (
    month !== undefined &&
    month !== null &&
    month !== "" &&
    (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12)
  ) {
    throw badReq("month wajib berupa integer 1-12");
  }
  if (monthNum !== null && yearNum === null) {
    throw badReq("year wajib diisi kalau month diisi");
  }

  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const offset = (p - 1) * ps;

  const whereYear = yearNum !== null ? "AND YEAR(h.Tanggal) = @year" : "";
  const whereMonth = monthNum !== null ? "AND MONTH(h.Tanggal) = @month" : "";

  const bindInputs = (req) => {
    req.input("categoryId", sql.Int, categoryIdNum);
    if (yearNum !== null) req.input("year", sql.Int, yearNum);
    if (monthNum !== null) req.input("month", sql.Int, monthNum);
    return req;
  };

  const [listRes, countRes] = await Promise.all([
    bindInputs(pool.request()).query(`
      SELECT h.NoSO, h.Tanggal, h.IsComplete, h.DateComplete
      FROM dbo.StockOpname_h AS h
      WHERE h.IdKategori = @categoryId ${whereYear} ${whereMonth}
      ORDER BY h.Tanggal DESC, h.NoSO DESC
      OFFSET ${offset} ROWS FETCH NEXT ${ps} ROWS ONLY;
    `),
    bindInputs(pool.request()).query(`
      SELECT COUNT(*) AS total
      FROM dbo.StockOpname_h AS h
      WHERE h.IdKategori = @categoryId ${whereYear} ${whereMonth};
    `),
  ]);
  const total = countRes.recordset?.[0]?.total || 0;
  const rows = listRes.recordset || [];

  const data = await Promise.all(
    rows.map(async (row) => {
      let labelCount = 0;
      let scannedCount = 0;
      if (cfg) {
        const scannedMatchSql = [
          "hasil.NoSO = src.NoSO",
          ...cfg.labelColumns.map((col) => `hasil.${col} = src.${col}`),
        ].join(" AND ");

        const summaryRes = await pool
          .request()
          .input("stockOpnameNo", sql.VarChar, row.NoSO).query(`
            SELECT
              COUNT(*) AS labelCount,
              SUM(CASE WHEN hasil.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
            FROM dbo.${cfg.snapshotTable} AS src
            LEFT JOIN dbo.${cfg.hasilTable} AS hasil ON ${scannedMatchSql}
            WHERE src.NoSO = @stockOpnameNo;
          `);
        labelCount = summaryRes.recordset?.[0]?.labelCount || 0;
        scannedCount = summaryRes.recordset?.[0]?.scannedCount || 0;
      }

      return {
        stockOpnameNo: row.NoSO,
        startDate: row.Tanggal,
        status: row.IsComplete
          ? STOCK_OPNAME_STATUS.COMPLETED
          : STOCK_OPNAME_STATUS.IN_PROGRESS,
        labelCount,
        scannedCount,
        completedAt: row.DateComplete ?? null,
      };
    }),
  );

  return {
    categoryId: categoryIdNum,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    data,
    currentPage: p,
    pageSize: ps,
    totalRecords: total,
    totalPages: Math.ceil(total / ps) || 0,
  };
}

// Riwayat sesi stock opname LINTAS kategori — semua sesi dari semua kategori
// dalam satu daftar, urut tanggal terbaru, dengan paging server-side.
// Dipakai panel "Riwayat" di tablet yang butuh daftar sesi dari seluruh
// kategori (bukan per kategori seperti getStockOpnameRiwayat di atas).
// Filter year/month/status/search semuanya opsional; tanpa filter yang
// dikembalikan adalah seluruh sesi yang pernah ada.
async function getAllStockOpnameRiwayat({
  year,
  month,
  status,
  search,
  page = 1,
  pageSize = 20,
}) {
  const yearNum =
    year !== undefined && year !== null && year !== ""
      ? Number(year)
      : null;
  if (
    year !== undefined &&
    year !== null &&
    year !== "" &&
    !Number.isInteger(yearNum)
  ) {
    throw badReq("year wajib berupa integer valid");
  }
  const monthNum =
    month !== undefined && month !== null && month !== ""
      ? Number(month)
      : null;
  if (
    month !== undefined &&
    month !== null &&
    month !== "" &&
    (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12)
  ) {
    throw badReq("month wajib berupa integer 1-12");
  }
  if (monthNum !== null && yearNum === null) {
    throw badReq("year wajib diisi kalau month diisi");
  }

  const statusStr =
    status !== undefined && status !== null && status !== ""
      ? String(status).trim().toLowerCase()
      : null;
  const validStatuses = Object.values(STOCK_OPNAME_STATUS);
  if (statusStr && !validStatuses.includes(statusStr)) {
    throw badReq(`status wajib salah satu dari: ${validStatuses.join(", ")}`);
  }

  const searchStr =
    search !== undefined && search !== null ? String(search).trim() : "";

  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const offset = (p - 1) * ps;

  // Setiap baris di StockOpname_h sudah mewakili satu sesi, jadi status
  // "not_started" tidak mungkin ada di tabel ini (kategori yang belum
  // generate tidak punya baris sama sekali — itu ditunjukkan endpoint
  // /kategori). Jadi filter not_started dihentikan di sini: halaman kosong
  // tanpa perlu query DB.
  if (statusStr === STOCK_OPNAME_STATUS.NOT_STARTED) {
    return {
      data: [],
      currentPage: p,
      pageSize: ps,
      totalRecords: 0,
      totalPages: 0,
    };
  }

  const whereYear = yearNum !== null ? "AND YEAR(h.Tanggal) = @year" : "";
  const whereMonth = monthNum !== null ? "AND MONTH(h.Tanggal) = @month" : "";
  const whereStatus =
    statusStr === STOCK_OPNAME_STATUS.COMPLETED
      ? "AND h.IsComplete = 1"
      : statusStr === STOCK_OPNAME_STATUS.IN_PROGRESS
        ? "AND ISNULL(h.IsComplete, 0) = 0"
        : "";
  const whereSearch = searchStr
    ? "AND (h.NoSO LIKE @search OR k.NamaKategori LIKE @search OR k.KodeKategori LIKE @search)"
    : "";

  const pool = await poolPromise;

  const bindInputs = (req) => {
    if (yearNum !== null) req.input("year", sql.Int, yearNum);
    if (monthNum !== null) req.input("month", sql.Int, monthNum);
    if (searchStr) req.input("search", sql.VarChar(100), `%${searchStr}%`);
    return req;
  };

  const [listRes, countRes] = await Promise.all([
    bindInputs(pool.request()).query(`
      SELECT
        h.NoSO, h.IdKategori, h.Tanggal, h.IsComplete, h.DateComplete,
        k.KodeKategori, k.NamaKategori
      FROM dbo.StockOpname_h AS h
      LEFT JOIN dbo.MstKategori AS k ON k.IdKategori = h.IdKategori
      WHERE h.IdKategori IS NOT NULL
        ${whereYear} ${whereMonth} ${whereStatus} ${whereSearch}
      ORDER BY h.Tanggal DESC, h.NoSO DESC
      OFFSET ${offset} ROWS FETCH NEXT ${ps} ROWS ONLY;
    `),
    bindInputs(pool.request()).query(`
      SELECT COUNT(*) AS total
      FROM dbo.StockOpname_h AS h
      LEFT JOIN dbo.MstKategori AS k ON k.IdKategori = h.IdKategori
      WHERE h.IdKategori IS NOT NULL
        ${whereYear} ${whereMonth} ${whereStatus} ${whereSearch};
    `),
  ]);
  const total = countRes.recordset?.[0]?.total || 0;
  const rows = listRes.recordset || [];

  // Hitung labelCount/scannedCount per KATEGORI (1 query per kategori per
  // halaman), bukan per baris — kalau satu kategori punya banyak sesi di
  // halaman yang sama, query-nya tetap handful, bukan N.
  const rowsByCategory = new Map();
  for (const row of rows) {
    const code = String(row.KodeKategori || "")
      .trim()
      .toLowerCase();
    const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[code];
    if (!cfg) continue;
    if (!rowsByCategory.has(code)) {
      rowsByCategory.set(code, { cfg, rows: [] });
    }
    rowsByCategory.get(code).rows.push(row);
  }

  const countsByNoSo = new Map();
  await Promise.all(
    [...rowsByCategory.values()].map(async ({ cfg, rows: cfgRows }) => {
      const placeholders = cfgRows
        .map((_, i) => `@noso${i}`)
        .join(", ");
      const req = pool.request();
      cfgRows.forEach((row, i) =>
        req.input(`noso${i}`, sql.VarChar, row.NoSO),
      );

      const scannedMatchSql = [
        "hasil.NoSO = src.NoSO",
        ...cfg.labelColumns.map((col) => `hasil.${col} = src.${col}`),
      ].join(" AND ");

      const summaryRes = await req.query(`
        SELECT
          src.NoSO,
          COUNT(*) AS labelCount,
          SUM(CASE WHEN hasil.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
        FROM dbo.${cfg.snapshotTable} AS src
        LEFT JOIN dbo.${cfg.hasilTable} AS hasil ON ${scannedMatchSql}
        WHERE src.NoSO IN (${placeholders})
        GROUP BY src.NoSO;
      `);

      for (const summary of summaryRes.recordset || []) {
        countsByNoSo.set(summary.NoSO, {
          labelCount: summary.labelCount || 0,
          scannedCount: summary.scannedCount || 0,
        });
      }
    }),
  );

  const data = rows.map((row) => {
    const counts = countsByNoSo.get(row.NoSO) || {
      labelCount: 0,
      scannedCount: 0,
    };
    return {
      stockOpnameNo: row.NoSO,
      categoryId: row.IdKategori ?? null,
      categoryCode: row.KodeKategori ?? null,
      categoryName: row.NamaKategori ?? null,
      status: row.IsComplete
        ? STOCK_OPNAME_STATUS.COMPLETED
        : STOCK_OPNAME_STATUS.IN_PROGRESS,
      labelCount: counts.labelCount,
      scannedCount: counts.scannedCount,
      startDate: row.Tanggal ?? null,
      completedAt: row.DateComplete ?? null,
    };
  });

  return {
    data,
    currentPage: p,
    pageSize: ps,
    totalRecords: total,
    totalPages: Math.ceil(total / ps) || 0,
  };
}

async function resolveStockOpnameCategory(pool, stockOpnameNo) {
  const no = String(stockOpnameNo || "").trim();
  if (!no) throw badReq("stockOpnameNo wajib diisi");

  const headerRes = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
    SELECT NoSO, Tanggal, IdKategori, IsComplete, DateComplete FROM dbo.StockOpname_h WHERE NoSO = @stockOpnameNo;
  `);
  const header = headerRes.recordset?.[0];
  if (!header) throw notFound(`Stock opname tidak ditemukan: ${no}`);
  if (!header.IdKategori) {
    throw badReq(
      `Stock opname ${no} belum punya categoryId (bukan sesi stock-opname-v2)`,
    );
  }

  const categoryRes = await pool
    .request()
    .input("categoryId", sql.Int, header.IdKategori)
    .query(
      `SELECT KodeKategori, NamaKategori FROM dbo.MstKategori WHERE IdKategori = @categoryId;`,
    );
  const categoryRow = categoryRes.recordset?.[0];
  const categoryCode = categoryRow?.KodeKategori
    ? String(categoryRow.KodeKategori).trim().toLowerCase()
    : null;
  if (!categoryCode) {
    throw badReq(
      `MstKategori tidak ditemukan untuk categoryId: ${header.IdKategori}`,
    );
  }

  const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];
  if (!cfg) throw badReq(`categoryCode tidak dikenali: ${categoryCode}`);

  return { no, header, categoryRow, categoryCode, cfg };
}

async function previewStockOpnameLabelCount({ categoryId }) {
  const categoryIdNum = Number(categoryId);
  if (!Number.isInteger(categoryIdNum) || categoryIdNum <= 0) {
    throw badReq("categoryId wajib berupa integer valid");
  }

  // Sama seperti generate: tanggal dokumen = tanggal berjalan (WIB).
  // Acuan snapshot: filter DateCreate < @tanggal (= hari ini WIB), sehingga
  // stok yang diambil adalah yang dibuat s.d. H-1.
  const docDateOnly = wibTodayDateOnly();
  const snapshotCutoffDateOnly = docDateOnly;

  const pool = await poolPromise;

  const categoryRes = await pool
    .request()
    .input("categoryId", sql.Int, categoryIdNum).query(`
    SELECT KodeKategori, NamaKategori FROM dbo.MstKategori WHERE IdKategori = @categoryId;
  `);
  const categoryRow = categoryRes.recordset?.[0];
  const categoryCode = categoryRow?.KodeKategori
    ? String(categoryRow.KodeKategori).trim().toLowerCase()
    : null;
  if (!categoryCode) {
    throw badReq(
      `MstKategori tidak ditemukan untuk categoryId: ${categoryIdNum}`,
    );
  }
  const categoryName = categoryRow?.NamaKategori || categoryCode;

  const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];
  if (!cfg) throw badReq(`categoryCode tidak dikenali: ${categoryCode}`);

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  // Reuse persis query sumber yang dipakai generateStockOpname (cteSql + finalSelectSql),
  // dibungkus GROUP BY jenis supaya tidak perlu insert apa pun untuk sekadar preview
  // detail jenis & berat/pcs-nya sebelum benar-benar generate.
  const breakdownReq = pool.request();
  breakdownReq.input("noso", sql.VarChar, "");
  breakdownReq.input("tanggal", sql.Date, snapshotCutoffDateOnly);

  const breakdownRes = await breakdownReq.query(`
    ${cfg.cteSql || ""}
    SELECT
      src.${cfg.jenisColumn} AS typeId,
      COUNT(*) AS labelCount,
      ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight" : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs`}
    FROM (
      ${cfg.finalSelectSql}
    ) AS src
    GROUP BY src.${cfg.jenisColumn};
  `);

  const typeMaster = await getJenisByKategori(categoryIdNum);
  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );

  const perJenis = (breakdownRes.recordset || []).map((row) => ({
    typeId: row.typeId,
    typeName: typeNameById.get(row.typeId) ?? null,
    labelCount: row.labelCount,
    ...(showWeight
      ? { totalWeight: row.totalWeight }
      : { totalPcs: row.totalPcs }),
  }));

  const labelCount = perJenis.reduce((sum, row) => sum + row.labelCount, 0);

  return {
    categoryId: categoryIdNum,
    categoryCode,
    categoryName,
    date: formatYMD(docDateOnly),
    hasDateFilter: cfg.hasDateCreateFilter,
    labelCount,
    ...(showWeight
      ? {
          totalWeight:
            Math.round(
              perJenis.reduce((sum, row) => sum + (row.totalWeight || 0), 0) *
                100,
            ) / 100,
        }
      : {
          totalPcs: perJenis.reduce((sum, row) => sum + (row.totalPcs || 0), 0),
        }),
    perJenis,
  };
}

async function generateStockOpname({ categoryId, ctx }) {
  const categoryIdNum = Number(categoryId);
  if (!Number.isInteger(categoryIdNum) || categoryIdNum <= 0) {
    throw badReq("categoryId wajib berupa integer valid");
  }

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  // Tanggal dokumen (StockOpname_h.Tanggal + kolom Tanggal snapshot) = tanggal
  // berjalan menurut WIB; tidak lagi menerima input dari client.
  const docDateOnly = wibTodayDateOnly();
  // Acuan pengambilan stok: filter DateCreate < @tanggal. Dengan @tanggal =
  // hari ini (WIB), stok yang masuk snapshot adalah yang dibuat s.d. H-1.
  const snapshotCutoffDateOnly = docDateOnly;

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    const auditReq = new sql.Request(tx);
    await applyAuditContext(auditReq, {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    await assertNotLocked({
      date: docDateOnly,
      runner: tx,
      action: "membuat stock opname",
      useLock: true,
    });

    const categoryReq = new sql.Request(tx);
    categoryReq.input("categoryId", sql.Int, categoryIdNum);
    const categoryRes = await categoryReq.query(`
      SELECT KodeKategori FROM dbo.MstKategori WHERE IdKategori = @categoryId;
    `);
    const categoryCode = categoryRes.recordset?.[0]?.KodeKategori
      ? String(categoryRes.recordset[0].KodeKategori).trim().toLowerCase()
      : null;
    if (!categoryCode) {
      throw badReq(
        `MstKategori tidak ditemukan untuk categoryId: ${categoryIdNum}`,
      );
    }

    const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];
    if (!cfg) throw badReq(`categoryCode tidak dikenali: ${categoryCode}`);

    const stockOpnameNo = await generateNextCode(tx, {
      tableName: "dbo.StockOpname_h",
      columnName: "NoSO",
      prefix: "SO.",
      width: 10,
    });

    const headerReq = new sql.Request(tx);
    headerReq.input("stockOpnameNo", sql.VarChar, stockOpnameNo);
    headerReq.input("date", sql.Date, docDateOnly);
    headerReq.input("categoryId", sql.Int, categoryIdNum);

    await headerReq.query(`
      INSERT INTO dbo.StockOpname_h (NoSO, Tanggal, IdKategori, IsComplete)
      VALUES (@stockOpnameNo, @date, @categoryId, 0);
    `);

    const snapshotReq = new sql.Request(tx);
    snapshotReq.input("noso", sql.VarChar, stockOpnameNo);
    snapshotReq.input("tanggal", sql.Date, snapshotCutoffDateOnly);

    const insertColumnsSql = cfg.insertColumns.join(", ");
    const result = await snapshotReq.query(`
      ${cfg.cteSql || ""}
      INSERT INTO dbo.${cfg.snapshotTable} (NoSO, ${insertColumnsSql})
      ${cfg.finalSelectSql}
    `);

    await tx.commit();

    return {
      stockOpnameNo,
      date: docDateOnly,
      categoryId: categoryIdNum,
      categoryCode,
      hasDateFilter: cfg.hasDateCreateFilter,
      labelCount: result.rowsAffected?.[0] || 0,
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

async function completeStockOpname({ stockOpnameNo, ctx }) {
  const no = String(stockOpnameNo || "").trim();
  if (!no) throw badReq("stockOpnameNo wajib diisi");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const checkRes = await new sql.Request(tx).input(
      "stockOpnameNo",
      sql.VarChar,
      no,
    ).query(`
        SELECT TOP 1 NoSO, IsComplete
        FROM dbo.StockOpname_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoSO = @stockOpnameNo;
      `);

    if (!checkRes.recordset?.length) {
      throw notFound(`Stock opname tidak ditemukan: ${no}`);
    }

    if (checkRes.recordset[0].IsComplete) {
      throw conflict(`Stock opname ${no} sudah ditandai selesai.`);
    }

    const completeRes = await new sql.Request(tx).input(
      "stockOpnameNo",
      sql.VarChar,
      no,
    ).query(`
      UPDATE dbo.StockOpname_h
      SET IsComplete = 1, DateComplete = GETDATE()
      OUTPUT INSERTED.DateComplete
      WHERE NoSO = @stockOpnameNo;
    `);

    // Penugasan lokasi (MstUserLokasiAccess) sifatnya per-sesi — begitu NoSO
    // ini selesai, semua penugasannya sudah tidak relevan dan dihapus.
    await revokeAccessByStockOpname(no, tx);

    await tx.commit();

    return {
      stockOpnameNo: no,
      isComplete: true,
      completedAt: completeRes.recordset?.[0]?.DateComplete ?? null,
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

// Dipakai FE utk dialog konfirmasi sebelum "complete" — rangkuman total,
// per-jenis, per-blok, dan jumlah user yang aksesnya akan otomatis dicabut
// (lihat revokeAccessByStockOpname di completeStockOpname) supaya kepala
// gudang bisa cek kelengkapan scan sebelum menutup sesi.
async function getCompleteSummary({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);
  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  const totalRes = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
      SELECT
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo;
    `);
  const totalRow = totalRes.recordset?.[0] || {
    labelCount: 0,
    scannedCount: 0,
  };
  const labelCount = totalRow.labelCount || 0;
  const scannedCount = totalRow.scannedCount || 0;

  const assignedRes = await pool
    .request()
    .input("stockOpnameNo", sql.VarChar, no).query(`
      SELECT COUNT(DISTINCT IdUsername) AS assignedUsersCount
      FROM dbo.MstUserLokasiAccess
      WHERE NoSO = @stockOpnameNo;
    `);

  const [jenisResult, blokResult] = await Promise.all([
    getTypesInStockOpname({ stockOpnameNo: no }),
    getAllBlok({ stockOpnameNo: no }),
  ]);

  return {
    stockOpnameNo: no,
    date: header.Tanggal,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    total: {
      labelCount,
      scannedCount,
      unscannedCount: labelCount - scannedCount,
      ...(showWeight
        ? { totalWeight: totalRow.totalWeight }
        : { totalPcs: totalRow.totalPcs }),
    },
    perJenis: jenisResult.data.map((row) => ({
      ...row,
      unscannedCount: row.labelCount - row.scannedCount,
    })),
    perBlok: blokResult.data.map((row) => ({
      ...row,
      unscannedCount: row.labelCount - row.scannedCount,
    })),
    assignedUsersCount: assignedRes.recordset?.[0]?.assignedUsersCount || 0,
  };
}

async function getTypesInStockOpname({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const jenisColumn = cfg.jenisColumn;
  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  const summaryRes = await pool
    .request()
    .input("stockOpnameNo", sql.VarChar, no).query(`
    SELECT
      src.${jenisColumn} AS typeId,
      COUNT(*) AS labelCount,
      ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
      SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
    FROM dbo.${cfg.snapshotTable} AS src
    LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
    WHERE src.NoSO = @stockOpnameNo
    GROUP BY src.${jenisColumn};
  `);

  const typeMaster = await getJenisByKategori(header.IdKategori);
  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );

  const data = (summaryRes.recordset || []).map((row) => ({
    typeId: row.typeId,
    typeName: typeNameById.get(row.typeId) ?? null,
    labelCount: row.labelCount,
    scannedCount: row.scannedCount,
    ...(showWeight
      ? { totalWeight: row.totalWeight }
      : { totalPcs: row.totalPcs }),
  }));

  return {
    stockOpnameNo: no,
    date: header.Tanggal,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data,
    totalRecords: data.length,
  };
}

async function getStockOpnameSnapshot({
  stockOpnameNo,
  typeId,
  blok,
  locationId,
  page = 1,
  pageSize = 20,
  search = "",
}) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const typeIdNum =
    typeId !== undefined && typeId !== null && typeId !== ""
      ? Number(typeId)
      : null;
  if (
    typeId !== undefined &&
    typeId !== null &&
    typeId !== "" &&
    !Number.isInteger(typeIdNum)
  ) {
    throw badReq("typeId wajib berupa integer valid");
  }

  const locationIdNum =
    locationId !== undefined && locationId !== null && locationId !== ""
      ? Number(locationId)
      : null;
  if (
    locationId !== undefined &&
    locationId !== null &&
    locationId !== "" &&
    !Number.isInteger(locationIdNum)
  ) {
    throw badReq("locationId wajib berupa integer valid");
  }

  const blokTrim = String(blok || "").trim();
  if (locationIdNum !== null && !blokTrim) {
    // IdLokasi bukan unique sendirian — komposit dengan Blok (mis. IdLokasi=1 ada di banyak Blok berbeda).
    throw badReq("blok wajib diisi kalau locationId diisi");
  }

  const labelColumn = cfg.insertColumns[0];
  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(200, Number(pageSize) || 20));
  const offset = (p - 1) * ps;
  const searchTerm = String(search || "").trim();

  const isUnknownBlok = blokTrim === UNKNOWN_BLOK_CODE;
  const isUnknownLocation = locationIdNum === UNKNOWN_LOCATION_ID;

  // Furniture WIP dihitung per pcs, bukan berat — Berat tidak relevan
  // ditampilkan untuk kategori ini.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);
  const displayColumns = showWeight
    ? cfg.insertColumns
    : cfg.insertColumns.filter((c) => c !== "Berat");

  const selectColumnsSql = displayColumns.map((c) => `src.${c}`).join(", ");
  const whereSearch = searchTerm ? `AND src.${labelColumn} LIKE @search` : "";
  const whereType =
    typeIdNum !== null ? `AND src.${cfg.jenisColumn} = @typeId` : "";
  // Blok tidak diketahui = satu bucket gabungan (locationId selalu 0, lihat
  // getLocationsInBlok) yang mengabaikan IdLokasi sama sekali — hanya
  // Blok IS NULL yang jadi syarat. Ikuti kontrak yang sama di sini supaya
  // jumlah label di summary blok/lokasi konsisten dengan detail label.
  const whereLocation =
    locationIdNum !== null
      ? isUnknownBlok
        ? "AND src.Blok IS NULL"
        : `AND src.Blok = @blok AND ${
            isUnknownLocation
              ? "src.IdLokasi IS NULL"
              : "src.IdLokasi = @locationId"
          }`
      : "";

  const bindInputs = (req) => {
    req.input("stockOpnameNo", sql.VarChar, no);
    if (searchTerm) req.input("search", sql.VarChar, `%${searchTerm}%`);
    if (locationIdNum !== null && !isUnknownBlok)
      req.input("blok", sql.VarChar, blokTrim);
    if (typeIdNum !== null) req.input("typeId", sql.Int, typeIdNum);
    if (locationIdNum !== null && !isUnknownLocation)
      req.input("locationId", sql.Int, locationIdNum);
    return req;
  };

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  const dataQuery = `
    SELECT
      src.NoSO, ${selectColumnsSql},
      CASE WHEN EXISTS (
        SELECT 1 FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}
      ) THEN 1 ELSE 0 END AS isScanned,
      (SELECT TOP 1 h.ScannedBlok FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}) AS ScannedBlok,
      (SELECT TOP 1 h.ScannedIdLokasi FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}) AS ScannedIdLokasi,
      (SELECT TOP 1 lk.KodeLokasi FROM dbo.${cfg.hasilTable} h
        INNER JOIN dbo.MstLokasi lk ON lk.Blok = h.ScannedBlok AND lk.IdLokasi = h.ScannedIdLokasi
        WHERE ${scannedMatchSql}) AS ScannedKodeLokasi,
      (SELECT TOP 1 h.Username FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}) AS ScannedByUsername,
      (SELECT TOP 1 h.DateTimeScan FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}) AS ScannedAt,
      (SELECT TOP 1 h.InputSource FROM dbo.${cfg.hasilTable} h WHERE ${scannedMatchSql}) AS InputSource
    FROM dbo.${cfg.snapshotTable} AS src
    WHERE src.NoSO = @stockOpnameNo ${whereType} ${whereLocation} ${whereSearch}
    ORDER BY src.${labelColumn} ASC
    OFFSET ${offset} ROWS FETCH NEXT ${ps} ROWS ONLY;
  `;
  const countQuery = `
    SELECT
      COUNT(*) AS total,
      ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
      SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS totalScanned
    FROM dbo.${cfg.snapshotTable} AS src
    LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
    WHERE src.NoSO = @stockOpnameNo ${whereType} ${whereLocation} ${whereSearch};
  `;

  const [dataRes, countRes] = await Promise.all([
    bindInputs(pool.request()).query(dataQuery),
    bindInputs(pool.request()).query(countQuery),
  ]);

  const total = countRes.recordset?.[0]?.total || 0;

  const rows = (dataRes.recordset || []).map((row) => ({
    ...row,
    isLocationMismatch: row.isScanned
      ? normBlokValue(row.ScannedBlok) !== normBlokValue(row.Blok) ||
        (row.ScannedIdLokasi ?? null) !== (row.IdLokasi ?? null)
      : false,
  }));

  // Kelompokkan label pada halaman ini per jenis, dengan nama jenis
  // di-join dari master jenis kategori ini (mis. MstBonggolan untuk
  // kategori bonggolan) lewat getJenisByKategori — sama seperti dipakai
  // getTypesInStockOpname, jadi konsisten untuk semua kategori.
  const typeMaster = await getJenisByKategori(header.IdKategori);
  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );

  const groupsByTypeId = new Map();
  for (const row of rows) {
    const rowTypeId = row[cfg.jenisColumn] ?? null;
    if (!groupsByTypeId.has(rowTypeId)) {
      groupsByTypeId.set(rowTypeId, {
        typeId: rowTypeId,
        typeName:
          rowTypeId !== null ? (typeNameById.get(rowTypeId) ?? null) : null,
        labelCount: 0,
        ...(showWeight ? { totalWeight: 0 } : { totalPcs: 0 }),
        labels: [],
      });
    }
    const group = groupsByTypeId.get(rowTypeId);
    group.labelCount += 1;
    if (showWeight) {
      group.totalWeight =
        Math.round((group.totalWeight + (row.Berat ?? 0)) * 100) / 100;
    } else {
      group.totalPcs += row[pcsCol] ?? 0;
    }
    group.labels.push(row);
  }

  const data = Array.from(groupsByTypeId.values()).sort((a, b) => {
    const an = a.typeName ?? "";
    const bn = b.typeName ?? "";
    return an < bn ? -1 : an > bn ? 1 : 0;
  });

  return {
    stockOpnameNo: no,
    date: header.Tanggal,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    typeId: typeIdNum,
    blok: locationIdNum !== null ? blokTrim : null,
    locationId: locationIdNum,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data,
    currentPage: p,
    pageSize: ps,
    totalRecords: total,
    totalPages: Math.ceil(total / ps) || 0,
    ...(showWeight
      ? { totalWeight: countRes.recordset?.[0]?.totalWeight ?? 0 }
      : { totalPcs: countRes.recordset?.[0]?.totalPcs ?? 0 }),
    totalScanned: countRes.recordset?.[0]?.totalScanned ?? 0,
  };
}

async function getAllBlok({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  // locationCount dihitung dari snapshot stock opname, bukan dari master lokasi.
  // Ini menjaga daftar blok tetap mengikuti data acuan yang benar-benar
  // ter-snapshot, termasuk lokasi yang belum punya mapping master.
  const res = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
      SELECT
        src.Blok AS blok,
        COUNT(DISTINCT CASE WHEN src.IdLokasi IS NOT NULL THEN src.IdLokasi END)
          + MAX(CASE WHEN src.IdLokasi IS NULL THEN 1 ELSE 0 END) AS locationCount,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo
      GROUP BY src.Blok;
    `);

  // Lokasi yang sedang dikerjakan (masih ada penugasan aktif) per blok —
  // baris di MstUserLokasiAccess untuk NoSO ini selalu berarti "masih berjalan"
  // (lihat catatan di listLokasiByUser).
  const workingRes = await pool
    .request()
    .input("stockOpnameNo", sql.VarChar, no).query(`
      SELECT a.Blok, a.IdLokasi, l.Description AS description, l.KodeLokasi AS kodeLokasi, l.IdLokasiInduk AS idLokasiInduk,
        a.IdUsername, u.Username, u.FName, u.LName
      FROM [dbo].[MstUserLokasiAccess] a
      LEFT JOIN [dbo].[MstUsername] u ON u.IdUsername = a.IdUsername
      LEFT JOIN [dbo].[MstLokasi] l ON l.Blok = a.Blok AND l.IdLokasi = a.IdLokasi
      WHERE a.NoSO = @stockOpnameNo
      ORDER BY a.Blok ASC, a.IdLokasi ASC, u.Username ASC;
    `);

  const workingLocationsByBlok = new Map();
  for (const row of workingRes.recordset || []) {
    const blokKey = row.Blok ?? UNKNOWN_BLOK_CODE;
    if (!workingLocationsByBlok.has(blokKey)) {
      workingLocationsByBlok.set(blokKey, new Map());
    }
    const locMap = workingLocationsByBlok.get(blokKey);
    if (!locMap.has(row.IdLokasi)) {
      locMap.set(row.IdLokasi, {
        lokasi: row.kodeLokasi || `${row.Blok}${row.IdLokasi}`,
        idLokasiInduk: row.idLokasiInduk ?? null,
        description: row.description ?? null,
        users: [],
      });
    }
    locMap.get(row.IdLokasi).users.push({
      idUsername: row.IdUsername,
      username: row.Username,
      fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
    });
  }

  // Blok tidak diketahui: seluruh label tanpa Blok tercatat digabung jadi
  // satu bucket "Lokasi Tidak Diketahui" (IdLokasi tidak relevan tanpa Blok).
  const bloks = (res.recordset || []).map((r) => {
    const blokKey = r.blok ?? UNKNOWN_BLOK_CODE;
    const workingLocations = Array.from(
      workingLocationsByBlok.get(blokKey)?.values() || [],
    );
    return {
      blok: blokKey,
      locationCount: r.blok === null ? 1 : r.locationCount,
      labelCount: r.labelCount,
      scannedCount: r.scannedCount,
      ...(showWeight
        ? { totalWeight: r.totalWeight }
        : { totalPcs: r.totalPcs }),
      workingLocationCount: workingLocations.length,
      workingLocations,
    };
  });

  bloks.sort((a, b) => {
    if (a.blok === UNKNOWN_BLOK_CODE) return 1;
    if (b.blok === UNKNOWN_BLOK_CODE) return -1;
    return a.blok < b.blok ? -1 : a.blok > b.blok ? 1 : 0;
  });

  return {
    stockOpnameNo: no,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data: bloks,
    totalRecords: bloks.length,
  };
}

async function getLocationsInBlok({ stockOpnameNo, blok }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const blokTrim = String(blok || "").trim();
  if (!blokTrim) throw badReq("blok wajib diisi");

  const isUnknownBlok = blokTrim === UNKNOWN_BLOK_CODE;

  // Dipakai FE utk nampilin siapa saja user yang boleh akses tiap lokasi
  // (lihat gating di stock-opname-v2-routes.js pada endpoint .../lokasi/:locationId/label).
  const allowedUsersByLokasi = await listAllowedUsersGroupedByLokasi(
    blokTrim,
    no,
  );
  const getAllowedUsers = (locationId) =>
    allowedUsersByLokasi.get(locationId) || [];

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  // Blok tidak diketahui: seluruh label tanpa Blok tercatat digabung jadi
  // satu bucket "Lokasi Tidak Diketahui" (IdLokasi tidak relevan tanpa Blok).
  if (isUnknownBlok) {
    const summaryRes = await pool
      .request()
      .input("stockOpnameNo", sql.VarChar, no).query(`
        SELECT
          COUNT(*) AS labelCount,
          ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
          SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
        FROM dbo.${cfg.snapshotTable} AS src
        LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
        WHERE src.NoSO = @stockOpnameNo AND src.Blok IS NULL;
      `);

    const summary = summaryRes.recordset?.[0];
    const data =
      summary && summary.labelCount > 0
        ? [
            {
              locationId: UNKNOWN_LOCATION_ID,
              description: UNKNOWN_LOCATION_LABEL,
              labelCount: summary.labelCount,
              scannedCount: summary.scannedCount,
              allowedUsers: getAllowedUsers(UNKNOWN_LOCATION_ID),
              ...(showWeight
                ? { totalWeight: summary.totalWeight }
                : { totalPcs: summary.totalPcs }),
            },
          ]
        : [];

    return {
      stockOpnameNo: no,
      categoryId: header.IdKategori,
      categoryCode,
      categoryName: categoryRow.NamaKategori,
      isComplete: !!header.IsComplete,
      completedAt: header.DateComplete ?? null,
      blok: blokTrim,
      data,
      totalRecords: data.length,
    };
  }

  const locationRes = await pool
    .request()
    .input("stockOpnameNo", sql.VarChar, no)
    .input("blok", sql.VarChar, blokTrim).query(`
      SELECT
        src.IdLokasi AS locationId,
        MAX(l.Description) AS description,
        MAX(l.KodeLokasi) AS kodeLokasi,
        MAX(l.IdLokasiInduk) AS idLokasiInduk,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.MstLokasi AS l
        ON l.Blok = src.Blok
        AND l.IdLokasi = src.IdLokasi
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND src.Blok = @blok
      GROUP BY src.IdLokasi
      ORDER BY src.IdLokasi ASC;
    `);

  const summaryRows = locationRes.recordset || [];
  const data = summaryRows
    .filter((row) => row.locationId !== null)
    .map((row) => ({
      locationId: row.locationId,
      kodeLokasi: row.kodeLokasi ?? null,
      idLokasiInduk: row.idLokasiInduk ?? null,
      description: row.description ?? `Lokasi ${row.locationId}`,
      labelCount: row.labelCount,
      scannedCount: row.scannedCount,
      allowedUsers: getAllowedUsers(row.locationId),
      ...(showWeight
        ? { totalWeight: row.totalWeight }
        : { totalPcs: row.totalPcs }),
    }));

  const unknownLocationSummary =
    summaryRows.find((row) => row.locationId === null) || null;
  if (unknownLocationSummary) {
    data.push({
      locationId: UNKNOWN_LOCATION_ID,
      description: UNKNOWN_LOCATION_LABEL,
      labelCount: unknownLocationSummary.labelCount,
      scannedCount: unknownLocationSummary.scannedCount,
      allowedUsers: getAllowedUsers(UNKNOWN_LOCATION_ID),
      ...(showWeight
        ? { totalWeight: unknownLocationSummary.totalWeight }
        : { totalPcs: unknownLocationSummary.totalPcs }),
    });
  }

  data.sort((a, b) => {
    if (a.locationId === UNKNOWN_LOCATION_ID) return 1;
    if (b.locationId === UNKNOWN_LOCATION_ID) return -1;
    return a.locationId - b.locationId;
  });

  return {
    stockOpnameNo: no,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    blok: blokTrim,
    data,
    totalRecords: data.length,
  };
}

// Bandingkan Blok/IdLokasi case/whitespace-insensitive, konsisten dengan
// normalizer yang sama dipakai modul stock-opname v1.
function normBlokValue(value) {
  return (value ?? "").toString().trim().toUpperCase() || null;
}

// mssql (tedious, useUTC default true) memetakan nilai DATETIME dari SQL
// Server (jam lokal server, mis. GETDATE()) ke FIELD UTC objek Date, bukan
// field lokal — jadi toString()/getter lokal akan salah geser sebesar offset
// timezone proses Node. Pakai getter UTC agar dapat wall-clock yang sama
// persis dengan yang tersimpan di DB (pola sama seperti
// broker-production-service.js normalizeTimeValue).
function formatSqlDateTime(value) {
  if (!(value instanceof Date)) return String(value ?? "");
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${pad(value.getUTCDate())}/${pad(value.getUTCMonth() + 1)}/${value.getUTCFullYear()} ` +
    `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`
  );
}

// Dipakai app scan (field worker): daftar lokasi (lintas blok) pada satu NoSO
// yang jadi tugas user yang login, berdasarkan MstUserLokasiAccess. User
// dengan bypass (super admin / "stockopname:create", lihat
// requireLokasiAccess) melihat seluruh lokasi pada NoSO tsb tanpa filter.
async function getMyLokasiForStockOpname({
  stockOpnameNo,
  idUsername,
  isBypass,
}) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  const locationRes = await pool
    .request()
    .input("stockOpnameNo", sql.VarChar, no).query(`
      SELECT
        src.Blok AS blok,
        src.IdLokasi AS locationId,
        MAX(l.Description) AS description,
        MAX(l.KodeLokasi) AS kodeLokasi,
        MAX(l.IdLokasiInduk) AS idLokasiInduk,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.MstLokasi AS l
        ON l.Blok = src.Blok
        AND l.IdLokasi = src.IdLokasi
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND src.Blok IS NOT NULL AND src.IdLokasi IS NOT NULL
      GROUP BY src.Blok, src.IdLokasi
      ORDER BY src.Blok ASC, src.IdLokasi ASC;
    `);

  let rows = locationRes.recordset || [];

  if (!isBypass) {
    const assigned = await listLokasiByUser(idUsername);
    const allowedKeys = new Set(
      assigned
        .filter((r) => r.NoSO === no)
        .map((r) => `${normBlokValue(r.Blok)}|${r.IdLokasi}`),
    );
    rows = rows.filter((row) =>
      allowedKeys.has(`${normBlokValue(row.blok)}|${row.locationId}`),
    );
  }

  const data = rows.map((row) => ({
    blok: row.blok,
    locationId: row.locationId,
    kodeLokasi: row.kodeLokasi ?? null,
    idLokasiInduk: row.idLokasiInduk ?? null,
    description: row.description ?? `Lokasi ${row.locationId}`,
    labelCount: row.labelCount,
    scannedCount: row.scannedCount,
    ...(showWeight
      ? { totalWeight: row.totalWeight }
      : { totalPcs: row.totalPcs }),
  }));

  return {
    stockOpnameNo: no,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data,
    totalRecords: data.length,
  };
}

// Lokasi milik user (lintas NoSO/kategori), digabung dengan
// labelCount/scannedCount dari NoSO yang tersimpan di masing-masing baris
// assignment MstUserLokasiAccess (bukan auto-resolve "NoSO aktif" —
// assignment sekarang SUDAH menyimpan NoSO-nya sendiri per baris).
// Dipakai FE utk "lokasi tugas saya"
// tanpa perlu tahu NoSO-nya lebih dulu.
async function listMyLokasiWithLabelCount(idUsername) {
  const myLokasi = await listLokasiByUser(idUsername);
  if (!myLokasi.length) return [];

  const pool = await poolPromise;
  const nosoList = [...new Set(myLokasi.map((r) => r.NoSO))];

  const catReq = pool.request();
  nosoList.forEach((noso, i) => catReq.input(`noso${i}`, sql.VarChar, noso));
  const catRes = await catReq.query(`
    SELECT h.NoSO, k.KodeKategori
    FROM [dbo].[StockOpname_h] h
    INNER JOIN [dbo].[MstKategori] k ON k.IdKategori = h.IdKategori
    WHERE h.NoSO IN (${nosoList.map((_, i) => `@noso${i}`).join(", ")});
  `);
  const categoryByNoso = new Map(
    (catRes.recordset || []).map((r) => [
      r.NoSO,
      String(r.KodeKategori || "")
        .trim()
        .toLowerCase(),
    ]),
  );

  const rowsByNoso = new Map();
  for (const loc of myLokasi) {
    if (!rowsByNoso.has(loc.NoSO)) rowsByNoso.set(loc.NoSO, []);
    rowsByNoso.get(loc.NoSO).push(loc);
  }

  const data = [];

  for (const [noso, rowsForNoso] of rowsByNoso) {
    const categoryCode = categoryByNoso.get(noso) || null;
    const cfg = categoryCode && STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];
    const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

    const snapshotByKey = new Map();
    if (cfg) {
      const scannedMatchSql = [
        "h.NoSO = src.NoSO",
        ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
      ].join(" AND ");

      const snapshotRes = await pool
        .request()
        .input("stockOpnameNo", sql.VarChar, noso).query(`
          SELECT
            src.Blok AS blok,
            src.IdLokasi AS locationId,
            COUNT(*) AS labelCount,
            ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
            SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
          FROM dbo.${cfg.snapshotTable} AS src
          LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
          WHERE src.NoSO = @stockOpnameNo AND src.Blok IS NOT NULL AND src.IdLokasi IS NOT NULL
          GROUP BY src.Blok, src.IdLokasi;
        `);

      for (const row of snapshotRes.recordset || []) {
        snapshotByKey.set(`${normBlokValue(row.blok)}|${row.locationId}`, row);
      }
    }

    // Selalu tampilkan NoSO yang di-assign, walau belum/tidak ada label
    // (labelCount 0) di lokasi tsb — supaya user tetap tahu sedang
    // ditugaskan ke NoSO mana, bukan cuma saat ada datanya saja.
    for (const assignedRow of rowsForNoso) {
      const key = `${normBlokValue(assignedRow.Blok)}|${assignedRow.IdLokasi}`;
      const snap = snapshotByKey.get(key);
      data.push({
        stockOpnameNo: noso,
        categoryCode,
        blok: assignedRow.Blok,
        locationId: assignedRow.IdLokasi,
        kodeLokasi: assignedRow.kodeLokasi ?? null,
        description:
          assignedRow.description ?? `Lokasi ${assignedRow.IdLokasi}`,
        labelCount: snap?.labelCount ?? 0,
        scannedCount: snap?.scannedCount ?? 0,
        ...(showWeight
          ? { totalWeight: snap?.totalWeight ?? 0 }
          : { totalPcs: snap?.totalPcs ?? 0 }),
      });
    }
  }

  return data;
}

async function insertStockOpnameHasil({
  stockOpnameNo,
  labelNo,
  blok,
  locationId,
  inputSource,
  ctx,
}) {
  const pool = await poolPromise;
  const { no, header, categoryCode, cfg } = await resolveStockOpnameCategory(
    pool,
    stockOpnameNo,
  );

  if (header.IsComplete) {
    throw conflict(
      `Stock opname ${no} sudah ditandai selesai, tidak bisa insert hasil.`,
    );
  }

  // Input manual (ketikan, bukan scan kamera) terbuka untuk semua user;
  // sumbernya tetap dicatat (InputSource) untuk audit. Client lama yang
  // tidak mengirim inputSource dianggap scan.
  const inputSourceNorm =
    String(inputSource || "scan").trim().toLowerCase() === "manual"
      ? "manual"
      : "scan";

  const rawLabel = String(labelNo || "").trim();
  if (!rawLabel) throw badReq("labelNo wajib diisi");

  // Kategori bahanbaku/bahanbakupakai discan sebagai satu barcode gabungan
  // "NoBahanBaku-NoPallet" (mis. A.2508.0001-3) — konvensi sama dgn
  // label-detail-service.js & stock-opname-service.js (legacy). NoBahanBaku
  // sendiri hanya pakai titik sebagai separator, jadi split by "-" aman.
  const needsPalletNo = cfg.labelColumns.includes("NoPallet");
  let label = rawLabel;
  let palletNoNum = null;
  if (needsPalletNo) {
    const dashIdx = rawLabel.lastIndexOf("-");
    if (dashIdx === -1) {
      throw badReq(
        "Format labelNo salah, wajib NoBahanBaku-NoPallet untuk kategori ini",
      );
    }
    label = rawLabel.slice(0, dashIdx);
    palletNoNum = Number(rawLabel.slice(dashIdx + 1));
    if (!label || !Number.isInteger(palletNoNum)) {
      throw badReq(
        "Format labelNo salah, wajib NoBahanBaku-NoPallet (pallet harus angka)",
      );
    }
  }

  // Lokasi hasil scan opsional: kalau tidak dikirim, dianggap sama dengan acuan
  // (tidak ada koreksi). Kalau dikirim, blok & locationId wajib sepasang —
  // IdLokasi bukan unique sendirian, komposit dengan Blok.
  const blokProvided =
    blok !== undefined && blok !== null && String(blok).trim() !== "";
  const locationIdProvided =
    locationId !== undefined && locationId !== null && locationId !== "";
  if (blokProvided !== locationIdProvided) {
    throw badReq("blok dan locationId wajib dikirim berpasangan");
  }

  let scannedBlokInput = null;
  let scannedLocationIdInput = null;
  if (blokProvided) {
    const blokTrim = String(blok).trim();
    const locationIdNum = Number(locationId);
    if (!Number.isInteger(locationIdNum)) {
      throw badReq("locationId wajib berupa integer valid");
    }
    const isUnknown =
      blokTrim === UNKNOWN_BLOK_CODE || locationIdNum === UNKNOWN_LOCATION_ID;
    scannedBlokInput = isUnknown ? null : blokTrim;
    scannedLocationIdInput = isUnknown ? null : locationIdNum;
  }

  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const labelDisplay = needsPalletNo ? `${label}-${palletNoNum}` : label;

  const labelWhereSql = needsPalletNo
    ? `${cfg.labelColumns[0]} = @label AND NoPallet = @palletNo`
    : `${cfg.labelColumns[0]} = @label`;

  const bindLabel = (req) => {
    req.input("stockOpnameNo", sql.VarChar, no);
    req.input("label", sql.VarChar, label);
    if (needsPalletNo) req.input("palletNo", sql.Int, palletNoNum);
    return req;
  };

  const hasSackCount = cfg.hasilColumns.includes("JmlhSak");
  const hasPieceCount = cfg.hasilColumns.includes(pcsMetricColumn(categoryCode));

  // SackCount/PieceCount/Weight TIDAK diterima dari body — diambil langsung dari baris
  // acuan (StockOpname{Kategori}) yang sudah dibekukan saat generate, supaya "hasil"
  // selalu konsisten dengan apa yang dicatat sistem untuk label tersebut.
  const referenceRes = await bindLabel(pool.request()).query(`
    SELECT ${cfg.hasilColumns.join(", ")}, Blok, IdLokasi FROM dbo.${cfg.snapshotTable}
    WHERE NoSO = @stockOpnameNo AND ${labelWhereSql};
  `);
  const referenceRow = referenceRes.recordset?.[0];
  if (!referenceRow) {
    throw notFound(
      `Label ${labelDisplay} tidak terdaftar di acuan stock opname ini`,
    );
  }

  const dupRes = await bindLabel(pool.request()).query(`
    SELECT Username, ScannedBlok, ScannedIdLokasi, DateTimeScan
    FROM dbo.${cfg.hasilTable} WHERE NoSO = @stockOpnameNo AND ${labelWhereSql};
  `);
  const dupRow = dupRes.recordset?.[0];
  if (dupRow) {
    throw conflict(
      `Label ${labelDisplay} sudah discan sebelumnya oleh ${dupRow.Username} di ${dupRow.ScannedBlok}/${dupRow.ScannedIdLokasi} pada ${formatSqlDateTime(dupRow.DateTimeScan)}`,
    );
  }

  // Default ke lokasi acuan kalau operator tidak mengirim lokasi hasil scan.
  const scannedBlok = blokProvided
    ? scannedBlokInput
    : (referenceRow.Blok ?? null);
  const scannedLocationId = blokProvided
    ? scannedLocationIdInput
    : (referenceRow.IdLokasi ?? null);
  const isLocationMismatch =
    normBlokValue(scannedBlok) !== normBlokValue(referenceRow.Blok) ||
    (scannedLocationId ?? null) !== (referenceRow.IdLokasi ?? null);

  // User harus ditugaskan (MstUserLokasiAccess) ke Blok/Lokasi yang dia scan,
  // kecuali admin (bypassLokasiCheck dari permission "*"/"stockopname:create")
  // atau lokasi hasil scan tidak diketahui (tidak ada Blok/Lokasi konkret utk dicek).
  if (
    !ctx?.bypassLokasiCheck &&
    scannedBlok != null &&
    scannedLocationId != null
  ) {
    const allowed = await isUserAllowedForLokasi({
      blok: scannedBlok,
      idLokasi: scannedLocationId,
      idUsername: ctx?.actorId,
      stockOpnameNo: no,
    });
    if (!allowed) {
      throw forbidden(
        `Anda tidak memiliki akses ke lokasi ${scannedBlok}/${scannedLocationId} untuk ${no}`,
      );
    }
  }

  const insertReq = bindLabel(pool.request());
  insertReq.input("weight", sql.Float, referenceRow.Berat ?? 0);
  insertReq.input("username", sql.VarChar, actorUsername);
  insertReq.input("inputSource", sql.VarChar(10), inputSourceNorm);
  insertReq.input("scannedBlok", sql.VarChar(3), scannedBlok);
  insertReq.input("scannedLocationId", sql.Int, scannedLocationId);
  if (hasSackCount)
    insertReq.input("sackCount", sql.Int, referenceRow.JmlhSak ?? 0);
  if (hasPieceCount)
    insertReq.input("pieceCount", sql.Float, referenceRow[pcsMetricColumn(categoryCode)] ?? 0);

  const valuePlaceholder = {
    [cfg.labelColumns[0]]: "@label",
    NoPallet: "@palletNo",
    JmlhSak: "@sackCount",
    Pcs: "@pieceCount",
    Qty: "@pieceCount",
    Berat: "@weight",
  };
  const hasilColumnsSql = cfg.hasilColumns.join(", ");
  const valuesSql = cfg.hasilColumns
    .map((col) => valuePlaceholder[col])
    .join(", ");

  await insertReq.query(`
    INSERT INTO dbo.${cfg.hasilTable}
      (NoSO, ${hasilColumnsSql}, Username, DateTimeScan, IdDiscrepancy, ScannedBlok, ScannedIdLokasi, InputSource)
    VALUES
      (@stockOpnameNo, ${valuesSql}, @username, GETDATE(), NULL, @scannedBlok, @scannedLocationId, @inputSource);
  `);

  // KodeLokasi tampilan (MstLokasi.KodeLokasi) untuk lokasi acuan & hasil scan.
  const kodeLokasiOf = async (blokVal, idLokasiVal) => {
    if (blokVal == null || idLokasiVal == null) return null;
    const r = await pool
      .request()
      .input("lkBlok", sql.VarChar, blokVal)
      .input("lkId", sql.Int, idLokasiVal).query(`
        SELECT TOP 1 KodeLokasi FROM dbo.MstLokasi
        WHERE Blok = @lkBlok AND IdLokasi = @lkId;
      `);
    return r?.recordset?.[0]?.KodeLokasi ?? null;
  };
  const [referenceKodeLokasi, scannedKodeLokasi, scannedAt] =
    await Promise.all([
      kodeLokasiOf(referenceRow.Blok, referenceRow.IdLokasi),
      kodeLokasiOf(scannedBlok, scannedLocationId),
      (async () => {
        const r = await bindLabel(pool.request()).query(`
          SELECT TOP 1 DateTimeScan FROM dbo.${cfg.hasilTable}
          WHERE NoSO = @stockOpnameNo AND ${labelWhereSql};
        `);
        return r?.recordset?.[0]?.DateTimeScan ?? null;
      })(),
    ]);

  return {
    stockOpnameNo: no,
    categoryCode,
    labelNo: labelDisplay,
    sackCount: hasSackCount ? (referenceRow.JmlhSak ?? 0) : undefined,
    pieceCount: hasPieceCount
      ? (referenceRow[pcsMetricColumn(categoryCode)] ?? 0)
      : undefined,
    // Kategori pcs (furniturewip, barangjadi & barangdagang) dihitung per pcs/qty, bukan berat.
    weight: isPcsMetric(categoryCode)
      ? undefined
      : (referenceRow.Berat ?? 0),
    referenceBlok: referenceRow.Blok ?? null,
    referenceLocationId: referenceRow.IdLokasi ?? null,
    referenceKodeLokasi,
    scannedBlok: scannedBlok ?? UNKNOWN_BLOK_CODE,
    scannedLocationId: scannedLocationId ?? UNKNOWN_LOCATION_ID,
    scannedKodeLokasi,
    scannedAt,
    inputSource: inputSourceNorm,
    isLocationMismatch,
  };
}

// Koreksi scan salah lokasi: hapus baris hasil yang salah, supaya labelnya
// bisa discan ulang (lewat insertStockOpnameHasil biasa) dengan lokasi yang
// benar — otomatis kena validasi lokasi-access. DateTimeScan/Username asli
// dari scan yang salah tidak dipertahankan (tergantikan oleh scan ulang).
async function deleteStockOpnameHasil({ stockOpnameNo, labelNo }) {
  const pool = await poolPromise;
  const { no, header, categoryCode, cfg } = await resolveStockOpnameCategory(
    pool,
    stockOpnameNo,
  );

  if (header.IsComplete) {
    throw conflict(
      `Stock opname ${no} sudah ditandai selesai, tidak bisa menghapus hasil.`,
    );
  }

  const rawLabel = String(labelNo || "").trim();
  if (!rawLabel) throw badReq("labelNo wajib diisi");

  const needsPalletNo = cfg.labelColumns.includes("NoPallet");
  let label = rawLabel;
  let palletNoNum = null;
  if (needsPalletNo) {
    const dashIdx = rawLabel.lastIndexOf("-");
    if (dashIdx === -1) {
      throw badReq(
        "Format labelNo salah, wajib NoBahanBaku-NoPallet untuk kategori ini",
      );
    }
    label = rawLabel.slice(0, dashIdx);
    palletNoNum = Number(rawLabel.slice(dashIdx + 1));
    if (!label || !Number.isInteger(palletNoNum)) {
      throw badReq(
        "Format labelNo salah, wajib NoBahanBaku-NoPallet (pallet harus angka)",
      );
    }
  }

  const labelDisplay = needsPalletNo ? `${label}-${palletNoNum}` : label;
  const labelWhereSql = needsPalletNo
    ? `${cfg.labelColumns[0]} = @label AND NoPallet = @palletNo`
    : `${cfg.labelColumns[0]} = @label`;

  const deleteReq = pool.request();
  deleteReq.input("stockOpnameNo", sql.VarChar, no);
  deleteReq.input("label", sql.VarChar, label);
  if (needsPalletNo) deleteReq.input("palletNo", sql.Int, palletNoNum);

  const result = await deleteReq.query(`
    DELETE FROM dbo.${cfg.hasilTable} WHERE NoSO = @stockOpnameNo AND ${labelWhereSql};
  `);
  if (!result.rowsAffected?.[0]) {
    throw notFound(
      `Label ${labelDisplay} belum pernah discan di stock opname ${no}`,
    );
  }

  return { stockOpnameNo: no, categoryCode, labelNo: labelDisplay };
}

// Dipakai FE utk lihat siapa saja yang sudah scan pada NoSO ini dan berapa
// jumlah label masing-masing — Username diambil dari kolom Username di tabel
// hasil (diisi dari actorUsername token saat insertStockOpnameHasil), bukan
// dari MstUserLokasiAccess (itu penugasan, bukan realisasi scan).
async function getScanUserSummary({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  // Furniture WIP dihitung per pcs, bukan berat.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);

  const res = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
      SELECT
        h.Username AS username,
        u.FName,
        u.LName,
        COUNT(*) AS labelCount,
        MIN(h.DateTimeScan) AS firstScanAt,
        MAX(h.DateTimeScan) AS lastScanAt,
        ${showWeight ? "ROUND(SUM(ISNULL(h.Berat, 0)), 2) AS totalWeight" : `ROUND(SUM(ISNULL(h.${pcsCol}, 0)), 0) AS totalPcs`}
      FROM dbo.${cfg.hasilTable} AS h
      LEFT JOIN dbo.MstUsername AS u ON u.Username = h.Username
      WHERE h.NoSO = @stockOpnameNo
      GROUP BY h.Username, u.FName, u.LName
      ORDER BY labelCount DESC;
    `);

  const rows = res.recordset || [];
  const data = rows.map((row) => ({
    username: row.username,
    fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
    labelCount: row.labelCount,
    firstScanAt: row.firstScanAt,
    lastScanAt: row.lastScanAt,
    ...(showWeight
      ? { totalWeight: row.totalWeight }
      : { totalPcs: row.totalPcs }),
  }));

  return {
    stockOpnameNo: no,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data,
    totalUsers: data.length,
    totalScanned: data.reduce((sum, row) => sum + row.labelCount, 0),
  };
}

// Sumber tanggal pembuatan label untuk laporan cetak — snapshot tidak
// menyimpan tanggal, jadi diambil dari tabel produksi asli (DateCreate).
const LABEL_DATE_SOURCE = {
  bahanbaku: { table: "dbo.BahanBaku_h", keyColumn: "NoBahanBaku" },
  bahanbakupakai: { table: "dbo.BahanBaku_h", keyColumn: "NoBahanBaku" },
  washing: { table: "dbo.Washing_h", keyColumn: "NoWashing" },
  broker: { table: "dbo.Broker_h", keyColumn: "NoBroker" },
  crusher: { table: "dbo.Crusher", keyColumn: "NoCrusher" },
  bonggolan: { table: "dbo.Bonggolan", keyColumn: "NoBonggolan" },
  gilingan: { table: "dbo.Gilingan", keyColumn: "NoGilingan" },
  mixer: { table: "dbo.Mixer_h", keyColumn: "NoMixer" },
  furniturewip: { table: "dbo.FurnitureWIP", keyColumn: "NoFurnitureWIP" },
  barangjadi: { table: "dbo.BarangJadi", keyColumn: "NoBJ" },
  reject: { table: "dbo.RejectV2", keyColumn: "NoReject" },
  barangdagang: {
    table: "dbo.BarangDagang",
    keyColumn: "NoBarangDagang",
    dateColumn: "CreatedAt",
  },
};

function labelDateExpr(categoryCode, labelColumn) {
  const src = LABEL_DATE_SOURCE[categoryCode];
  if (!src) {
    return "CAST(NULL AS datetime) AS LabelDate";
  }
  // BarangDagang tidak punya DateCreate/DateTimeCreate — tanggal pembuatan
  // tersimpan di CreatedAt. Kategori lain tetap pakai DateCreate (dan
  // DateTimeCreate sebagai tie-breaker urutan).
  const dateCol = src.dateColumn || "DateCreate";
  const orderExtra = src.dateColumn
    ? ""
    : ", sdt.DateTimeCreate DESC";
  return `(SELECT TOP 1 CONVERT(datetime, sdt.${dateCol})
     FROM ${src.table} AS sdt
    WHERE sdt.${src.keyColumn} = src.${labelColumn}
    ORDER BY sdt.${dateCol} DESC${orderExtra}) AS LabelDate`;
}

// Dipakai laporan cetak — daftar label yang BELUM discan (src tanpa
// pasangan di tabel hasil), supaya kepala gudang tahu persis label mana
// saja yang masih perlu dicari, bukan cuma angka rekapnya.
async function getUnscannedLabels({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryCode, cfg } = await resolveStockOpnameCategory(
    pool,
    stockOpnameNo,
  );

  // Furniture WIP dihitung per pcs, bukan berat — sama seperti flag
  // showWeight di getCompleteSummary/getTypesInStockOpname.
  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);
  const metricColumn = showWeight ? "Berat" : pcsCol;

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");
  const labelColumnsSql = cfg.labelColumns.map((c) => `src.${c}`).join(", ");

  const res = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
      SELECT ${labelColumnsSql}, src.Blok, src.IdLokasi, src.${cfg.jenisColumn} AS typeId,
        src.${metricColumn} AS metricValue,
        ${labelDateExpr(categoryCode, cfg.labelColumns[0])}
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND h.${cfg.labelColumns[0]} IS NULL
      ORDER BY src.Blok ASC, src.IdLokasi ASC, ${labelColumnsSql} ASC;
    `);

  const typeMaster = await getJenisByKategori(header.IdKategori);
  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );

  // Kategori bahan baku punya label komposit (NoBahanBaku + NoPallet) —
  // sambung dengan "-" persis seperti [SoV2LabelRow.primaryValue] di FE.
  const data = (res.recordset || []).map((row) => ({
    labelNo: cfg.labelColumns.map((c) => row[c]).join("-"),
    labelDate: row.LabelDate ?? null,
    blok: row.Blok ?? UNKNOWN_BLOK_CODE,
    locationId: row.IdLokasi ?? UNKNOWN_LOCATION_ID,
    typeId: row.typeId,
    typeName: typeNameById.get(row.typeId) ?? null,
    ...(showWeight
      ? { weight: row.metricValue ?? 0 }
      : { pcs: row.metricValue ?? 0 }),
  }));

  const totalUnscannedMetric = data.reduce(
    (sum, row) => sum + (showWeight ? row.weight : row.pcs),
    0,
  );

  return {
    stockOpnameNo: no,
    categoryCode,
    data,
    totalRecords: data.length,
    ...(showWeight
      ? { totalUnscannedWeight: Math.round(totalUnscannedMetric * 100) / 100 }
      : { totalUnscannedPcs: totalUnscannedMetric }),
  };
}

// Dipakai laporan cetak — untuk label yang SUDAH discan, bandingkan lokasi
// hasil scan (ScannedBlok/ScannedIdLokasi) dengan lokasi acuan snapshot
// (Blok/IdLokasi). Logic mismatch-nya sama persis dengan yang dipakai
// getStockOpnameSnapshot (isLocationMismatch) & event socket hasilInserted
// — supaya kepala gudang tahu label mana saja yang fisiknya ditemukan di
// lokasi berbeda dari catatan sistem, bukan cuma jumlahnya.
async function getLocationMatchReport({ stockOpnameNo }) {
  const pool = await poolPromise;
  const { no, header, categoryCode, cfg } = await resolveStockOpnameCategory(
    pool,
    stockOpnameNo,
  );

  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);
  const metricColumn = showWeight ? "Berat" : pcsCol;

  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");
  const labelColumnsSql = cfg.labelColumns.map((c) => `src.${c}`).join(", ");

  const res = await pool.request().input("stockOpnameNo", sql.VarChar, no)
    .query(`
      SELECT ${labelColumnsSql}, src.Blok AS RefBlok, src.IdLokasi AS RefIdLokasi,
        src.${cfg.jenisColumn} AS typeId,
        src.${metricColumn} AS metricValue,
        ${labelDateExpr(categoryCode, cfg.labelColumns[0])},
        h.ScannedBlok, h.ScannedIdLokasi, h.DateTimeScan, h.Username,
        u.FName, u.LName
      FROM dbo.${cfg.snapshotTable} AS src
      INNER JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      LEFT JOIN dbo.MstUsername AS u ON u.Username = h.Username
      WHERE src.NoSO = @stockOpnameNo
      ORDER BY src.Blok ASC, src.IdLokasi ASC, ${labelColumnsSql} ASC;
    `);

  const typeMaster = await getJenisByKategori(header.IdKategori);
  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );

  let matchCount = 0;
  const mismatches = [];
  for (const row of res.recordset || []) {
    const isMismatch =
      normBlokValue(row.ScannedBlok) !== normBlokValue(row.RefBlok) ||
      (row.ScannedIdLokasi ?? null) !== (row.RefIdLokasi ?? null);

    if (!isMismatch) {
      matchCount += 1;
      continue;
    }

    mismatches.push({
      labelNo: cfg.labelColumns.map((c) => row[c]).join("-"),
      labelDate: row.LabelDate ?? null,
      typeName: typeNameById.get(row.typeId) ?? null,
      referenceBlok: row.RefBlok ?? UNKNOWN_BLOK_CODE,
      referenceLocationId: row.RefIdLokasi ?? UNKNOWN_LOCATION_ID,
      scannedBlok: row.ScannedBlok ?? UNKNOWN_BLOK_CODE,
      scannedLocationId: row.ScannedIdLokasi ?? UNKNOWN_LOCATION_ID,
      username: row.Username,
      fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
      scannedAt: row.DateTimeScan,
      ...(showWeight
        ? { weight: row.metricValue ?? 0 }
        : { pcs: row.metricValue ?? 0 }),
    });
  }

  return {
    stockOpnameNo: no,
    categoryCode,
    totalScanned: matchCount + mismatches.length,
    matchCount,
    mismatchCount: mismatches.length,
    mismatches,
  };
}

// Laporan cetak — merangkum data yang persis sama dengan
// getCompleteSummary (total/per-jenis/per-blok) + getScanUserSummary
// (per-user), ditambah daftar label yang belum discan lewat
// getUnscannedLabels + kecocokan lokasi scan lewat getLocationMatchReport,
// supaya laporan cetak selalu konsisten dengan yang
// ditampilkan FE lewat dialog "Tandai Selesai" / "Ringkasan Scan".
async function getLaporanStockOpnameData({
  stockOpnameNo,
  includeLabelDate = true,
  unscannedDetailLimit = null,
  mismatchDetailLimit = null,
}) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode, cfg } =
    await resolveStockOpnameCategory(pool, stockOpnameNo);

  if (!header.IsComplete) {
    throw conflict(
      `Stock opname ${no} belum ditandai selesai — laporan hanya tersedia setelah sesi selesai.`,
    );
  }

  const showWeight = !isPcsMetric(categoryCode);
  const pcsCol = pcsMetricColumn(categoryCode);
  const metricColumn = showWeight ? "Berat" : pcsCol;
  const scannedMatchSql = [
    "h.NoSO = src.NoSO",
    ...cfg.labelColumns.map((col) => `h.${col} = src.${col}`),
  ].join(" AND ");
  const labelColumnsSql = cfg.labelColumns.map((c) => `src.${c}`).join(", ");
  const labelDateSql = includeLabelDate
    ? labelDateExpr(categoryCode, cfg.labelColumns[0])
    : "CAST(NULL AS datetime) AS LabelDate";
  const unscannedTopSql = Number.isInteger(unscannedDetailLimit)
    ? "TOP (@unscannedDetailLimit)"
    : "";
  const mismatchTopSql = Number.isInteger(mismatchDetailLimit)
    ? "TOP (@mismatchDetailLimit)"
    : "";
  const normalizedBlock = (expr) =>
    `ISNULL(NULLIF(UPPER(LTRIM(RTRIM(${expr}))), ''), '#NULL#')`;
  const sameLocationSql = `
    ${normalizedBlock("h.ScannedBlok")} = ${normalizedBlock("src.Blok")}
    AND ISNULL(h.ScannedIdLokasi, -2147483648) = ISNULL(src.IdLokasi, -2147483648)
  `;
  const mismatchSql = `NOT (${sameLocationSql})`;

  const reportReq = pool.request().input("stockOpnameNo", sql.VarChar, no);
  if (Number.isInteger(unscannedDetailLimit)) {
    reportReq.input("unscannedDetailLimit", sql.Int, unscannedDetailLimit);
  }
  if (Number.isInteger(mismatchDetailLimit)) {
    reportReq.input("mismatchDetailLimit", sql.Int, mismatchDetailLimit);
  }

  const [typeMaster, reportRes] = await Promise.all([
    getJenisByKategori(header.IdKategori),
    reportReq.query(`
      SELECT
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo;

      SELECT COUNT(DISTINCT IdUsername) AS assignedUsersCount
      FROM dbo.MstUserLokasiAccess
      WHERE NoSO = @stockOpnameNo;

      SELECT
        src.${cfg.jenisColumn} AS typeId,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo
      GROUP BY src.${cfg.jenisColumn};

      SELECT
        src.Blok AS blok,
        COUNT(DISTINCT CASE WHEN src.IdLokasi IS NOT NULL THEN src.IdLokasi END)
          + MAX(CASE WHEN src.IdLokasi IS NULL THEN 1 ELSE 0 END) AS locationCount,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalWeight," : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalPcs,`}
        SUM(CASE WHEN h.${cfg.labelColumns[0]} IS NOT NULL THEN 1 ELSE 0 END) AS scannedCount
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo
      GROUP BY src.Blok;

      SELECT
        h.Username AS username,
        u.FName,
        u.LName,
        COUNT(*) AS labelCount,
        MIN(h.DateTimeScan) AS firstScanAt,
        MAX(h.DateTimeScan) AS lastScanAt,
        ${showWeight ? "ROUND(SUM(ISNULL(h.Berat, 0)), 2) AS totalWeight" : `ROUND(SUM(ISNULL(h.${pcsCol}, 0)), 0) AS totalPcs`}
      FROM dbo.${cfg.hasilTable} AS h
      LEFT JOIN dbo.MstUsername AS u ON u.Username = h.Username
      WHERE h.NoSO = @stockOpnameNo
      GROUP BY h.Username, u.FName, u.LName
      ORDER BY labelCount DESC;

      SELECT
        COUNT(*) AS totalRecords,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalUnscannedMetric" : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalUnscannedMetric`}
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND h.${cfg.labelColumns[0]} IS NULL;

      SELECT
        src.${cfg.jenisColumn} AS typeId,
        COUNT(*) AS labelCount,
        ${showWeight ? "ROUND(SUM(ISNULL(src.Berat, 0)), 2) AS totalMetric" : `ROUND(SUM(ISNULL(src.${pcsCol}, 0)), 0) AS totalMetric`}
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND h.${cfg.labelColumns[0]} IS NULL
      GROUP BY src.${cfg.jenisColumn};

      SELECT ${unscannedTopSql} ${labelColumnsSql}, src.Blok, src.IdLokasi, src.${cfg.jenisColumn} AS typeId,
        src.${metricColumn} AS metricValue,
        ${labelDateSql}
      FROM dbo.${cfg.snapshotTable} AS src
      LEFT JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo AND h.${cfg.labelColumns[0]} IS NULL
      ORDER BY src.Blok ASC, src.IdLokasi ASC, ${labelColumnsSql} ASC;

      SELECT
        COUNT(*) AS totalScanned,
        SUM(CASE WHEN ${sameLocationSql} THEN 1 ELSE 0 END) AS matchCount,
        SUM(CASE WHEN ${sameLocationSql} THEN 0 ELSE 1 END) AS mismatchCount
      FROM dbo.${cfg.snapshotTable} AS src
      INNER JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      WHERE src.NoSO = @stockOpnameNo;

      SELECT ${mismatchTopSql} ${labelColumnsSql}, src.Blok AS RefBlok, src.IdLokasi AS RefIdLokasi,
        src.${cfg.jenisColumn} AS typeId,
        src.${metricColumn} AS metricValue,
        ${labelDateSql},
        h.ScannedBlok, h.ScannedIdLokasi, h.DateTimeScan, h.Username,
        u.FName, u.LName
      FROM dbo.${cfg.snapshotTable} AS src
      INNER JOIN dbo.${cfg.hasilTable} AS h ON ${scannedMatchSql}
      LEFT JOIN dbo.MstUsername AS u ON u.Username = h.Username
      WHERE src.NoSO = @stockOpnameNo AND ${mismatchSql}
      ORDER BY src.Blok ASC, src.IdLokasi ASC, ${labelColumnsSql} ASC;
    `),
  ]);

  const typeNameById = new Map(
    (typeMaster?.jenis || []).map((j) => [j.IdJenis, j.NamaJenis]),
  );
  const [
    totalRows = [],
    assignedRows = [],
    jenisRows = [],
    blokRows = [],
    scanRows = [],
    unscannedTotalRows = [],
    unscannedGroupRows = [],
    unscannedRows = [],
    locationTotalRows = [],
    mismatchRows = [],
  ] = reportRes.recordsets || [];

  const totalRow = totalRows[0] || { labelCount: 0, scannedCount: 0 };
  const labelCount = totalRow.labelCount || 0;
  const scannedCount = totalRow.scannedCount || 0;
  const total = {
    labelCount,
    scannedCount,
    unscannedCount: labelCount - scannedCount,
    ...(showWeight
      ? { totalWeight: totalRow.totalWeight ?? 0 }
      : { totalPcs: totalRow.totalPcs ?? 0 }),
  };

  const summary = {
    stockOpnameNo: no,
    date: header.Tanggal,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    total,
    perJenis: (jenisRows || []).map((row) => ({
      typeId: row.typeId,
      typeName: typeNameById.get(row.typeId) ?? null,
      labelCount: row.labelCount,
      scannedCount: row.scannedCount,
      unscannedCount: row.labelCount - row.scannedCount,
      ...(showWeight
        ? { totalWeight: row.totalWeight }
        : { totalPcs: row.totalPcs }),
    })),
    perBlok: (blokRows || [])
      .map((row) => ({
        blok: row.blok ?? UNKNOWN_BLOK_CODE,
        locationCount: row.blok === null ? 1 : row.locationCount,
        labelCount: row.labelCount,
        scannedCount: row.scannedCount,
        unscannedCount: row.labelCount - row.scannedCount,
        ...(showWeight
          ? { totalWeight: row.totalWeight }
          : { totalPcs: row.totalPcs }),
        workingLocationCount: 0,
        workingLocations: [],
      }))
      .sort((a, b) => {
        if (a.blok === UNKNOWN_BLOK_CODE) return 1;
        if (b.blok === UNKNOWN_BLOK_CODE) return -1;
        return a.blok < b.blok ? -1 : a.blok > b.blok ? 1 : 0;
      }),
    assignedUsersCount: assignedRows[0]?.assignedUsersCount || 0,
  };

  const scanData = (scanRows || []).map((row) => ({
    username: row.username,
    fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
    labelCount: row.labelCount,
    firstScanAt: row.firstScanAt,
    lastScanAt: row.lastScanAt,
    ...(showWeight
      ? { totalWeight: row.totalWeight }
      : { totalPcs: row.totalPcs }),
  }));
  const scanSummary = {
    stockOpnameNo: no,
    categoryId: header.IdKategori,
    categoryCode,
    categoryName: categoryRow.NamaKategori,
    isComplete: !!header.IsComplete,
    completedAt: header.DateComplete ?? null,
    data: scanData,
    totalUsers: scanData.length,
    totalScanned: scanData.reduce((sum, row) => sum + row.labelCount, 0),
  };

  const unscannedData = (unscannedRows || []).map((row) => ({
    labelNo: cfg.labelColumns.map((c) => row[c]).join("-"),
    labelDate: row.LabelDate ?? null,
    blok: row.Blok ?? UNKNOWN_BLOK_CODE,
    locationId: row.IdLokasi ?? UNKNOWN_LOCATION_ID,
    typeId: row.typeId,
    typeName: typeNameById.get(row.typeId) ?? null,
    ...(showWeight
      ? { weight: row.metricValue ?? 0 }
      : { pcs: row.metricValue ?? 0 }),
  }));
  const unscannedTotal = unscannedTotalRows[0] || {};
  const totalUnscannedMetric = unscannedTotal.totalUnscannedMetric ?? 0;
  const unscannedGroups = (unscannedGroupRows || []).map((row) => ({
    typeId: row.typeId,
    typeName: typeNameById.get(row.typeId) ?? null,
    labelCount: row.labelCount,
    ...(showWeight
      ? { totalWeight: row.totalMetric ?? 0 }
      : { totalPcs: row.totalMetric ?? 0 }),
  }));
  const unscannedLabels = {
    stockOpnameNo: no,
    categoryCode,
    data: unscannedData,
    groups: unscannedGroups,
    totalRecords: unscannedTotal.totalRecords ?? unscannedData.length,
    ...(showWeight
      ? { totalUnscannedWeight: Math.round(totalUnscannedMetric * 100) / 100 }
      : { totalUnscannedPcs: totalUnscannedMetric }),
  };

  const mismatches = (mismatchRows || []).map((row) => ({
    labelNo: cfg.labelColumns.map((c) => row[c]).join("-"),
    labelDate: row.LabelDate ?? null,
    typeName: typeNameById.get(row.typeId) ?? null,
    referenceBlok: row.RefBlok ?? UNKNOWN_BLOK_CODE,
    referenceLocationId: row.RefIdLokasi ?? UNKNOWN_LOCATION_ID,
    scannedBlok: row.ScannedBlok ?? UNKNOWN_BLOK_CODE,
    scannedLocationId: row.ScannedIdLokasi ?? UNKNOWN_LOCATION_ID,
    username: row.Username,
    fullName: [row.FName, row.LName].filter(Boolean).join(" ") || null,
    scannedAt: row.DateTimeScan,
    ...(showWeight
      ? { weight: row.metricValue ?? 0 }
      : { pcs: row.metricValue ?? 0 }),
  }));
  const locationTotals = locationTotalRows[0] || {};
  const locationMatch = {
    stockOpnameNo: no,
    categoryCode,
    totalScanned: locationTotals.totalScanned || 0,
    matchCount: locationTotals.matchCount || 0,
    mismatchCount: locationTotals.mismatchCount || mismatches.length,
    mismatches,
  };

  return { summary, scanSummary, unscannedLabels, locationMatch };
}

async function getLaporanStockOpnameHtml({ stockOpnameNo }) {
  // Laporan ini meringkas HASIL AKHIR (selisih & kendala lokasi) — cuma
  // masuk akal dibaca setelah sesi ditandai selesai. Dicek di sini
  // (bukan cuma disembunyikan tombolnya di FE) supaya endpoint tidak bisa
  // diakses langsung selama SO masih berjalan.
  const pool = await poolPromise;
  const { header } = await resolveStockOpnameCategory(pool, stockOpnameNo);
  if (!header.IsComplete) {
    throw conflict(
      `Stock opname ${stockOpnameNo} belum ditandai selesai — laporan hanya tersedia setelah sesi selesai.`,
    );
  }

  const { summary, scanSummary, unscannedLabels, locationMatch } =
    await getLaporanStockOpnameData({
      stockOpnameNo,
      includeLabelDate: true,
    });

  return buildStockOpnameV2ReportHtml({
    summary,
    scanSummary,
    unscannedLabels,
    locationMatch,
  });
}

async function getLaporanStockOpnamePdf({ stockOpnameNo, versi = "stock" }) {
  const { summary, scanSummary, unscannedLabels, locationMatch } =
    await getLaporanStockOpnameData({
      stockOpnameNo,
      includeLabelDate: true,
      unscannedDetailLimit: PDF_UNSCANNED_DETAIL_LIMIT,
      // Versi accounting merangkum per Jenis, jadi semua baris salah lokasi dibutuhkan.
      mismatchDetailLimit: versi === "accounting" ? null : PDF_MISMATCH_DETAIL_LIMIT,
    });

  return generatePdfPdfmake({ summary, scanSummary, unscannedLabels, locationMatch, versi });
}

// Filter bersama untuk daftar & PDF "Label Belum Ditemukan".
function filterUnscanned(data, { search, blok, typeId }) {
  const q = String(search || "").trim().toLowerCase();
  const blokF = blok ? String(blok) : null;
  const typeF = typeId !== undefined && typeId !== null && typeId !== "" ? Number(typeId) : null;
  return data.filter((r) => {
    if (blokF && String(r.blok) !== blokF) return false;
    if (typeF !== null && Number(r.typeId) !== typeF) return false;
    if (q) {
      const hay = `${r.labelNo} ${r.typeName ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// Daftar label belum ditemukan (paging server-side) untuk FE.
async function getBelumDitemukanPage({
  stockOpnameNo,
  page = 1,
  pageSize = 50,
  search,
  blok,
  typeId,
}) {
  const all = await getUnscannedLabels({ stockOpnameNo });
  const isPcs = isPcsMetric(all.categoryCode);
  const metricOf = (r) => Number((isPcs ? r.pcs : r.weight) ?? 0);

  const blokMap = new Map();
  const typeMap = new Map();
  for (const r of all.data) {
    blokMap.set(r.blok, (blokMap.get(r.blok) || 0) + 1);
    const t = typeMap.get(r.typeId) || { typeId: r.typeId, typeName: r.typeName, count: 0 };
    t.count += 1;
    typeMap.set(r.typeId, t);
  }
  const cmp = (a, b) => String(a).localeCompare(String(b), "id", { numeric: true, sensitivity: "base" });

  const filtered = filterUnscanned(all.data, { search, blok, typeId });
  const sorted = filtered.sort(
    (a, b) =>
      cmp(a.blok, b.blok) ||
      Number(a.locationId) - Number(b.locationId) ||
      cmp(a.typeName ?? "", b.typeName ?? "") ||
      cmp(a.labelNo, b.labelNo),
  );
  const size = Math.min(Math.max(Number(pageSize) || 50, 1), 200);
  const pg = Math.max(Number(page) || 1, 1);
  const total = sorted.length;
  const totalMetric = sorted.reduce((s, r) => s + metricOf(r), 0);

  return {
    stockOpnameNo: all.stockOpnameNo,
    categoryCode: all.categoryCode,
    isPcsMetric: isPcs,
    page: pg,
    pageSize: size,
    total,
    totalPages: Math.max(Math.ceil(total / size), 1),
    totalMetric: isPcs ? Math.round(totalMetric) : Math.round(totalMetric * 100) / 100,
    allTotal: all.totalRecords,
    bloks: [...blokMap.entries()]
      .map(([b, count]) => ({ blok: b, count }))
      .sort((a, b) => cmp(a.blok, b.blok)),
    jenis: [...typeMap.values()].sort((a, b) => cmp(a.typeName ?? "", b.typeName ?? "")),
    data: sorted.slice((pg - 1) * size, pg * size),
  };
}

// PDF khusus semua label belum ditemukan, dikelompokkan per Blok/Lokasi.
async function getBelumDitemukanPdf({ stockOpnameNo, search, blok, typeId }) {
  const pool = await poolPromise;
  const { no, header, categoryRow, categoryCode } = await resolveStockOpnameCategory(pool, stockOpnameNo);
  const all = await getUnscannedLabels({ stockOpnameNo: no });
  const rows = filterUnscanned(all.data, { search, blok, typeId });
  const parts = [];
  if (blok) parts.push(`Blok: ${blok === UNKNOWN_BLOK_CODE ? "Tidak diketahui" : blok}`);
  if (typeId !== undefined && typeId !== null && typeId !== "") {
    const hit = all.data.find((r) => Number(r.typeId) === Number(typeId));
    parts.push(`Jenis: ${hit?.typeName ?? typeId}`);
  }
  if (search) parts.push(`Cari: ${search}`);
  return generateBelumDitemukanPdf({
    no,
    categoryName: categoryRow?.NamaKategori || categoryCode,
    tanggal: header.Tanggal,
    isPcsMetric: isPcsMetric(categoryCode),
    rows,
    filterText: parts.join(", "),
  });
}

async function deleteStockOpname({ stockOpnameNo, ctx }) {
  const no = String(stockOpnameNo || "").trim();
  if (!no) throw badReq("stockOpnameNo wajib diisi");

  const actorIdNum = Number(ctx?.actorId);
  if (!Number.isFinite(actorIdNum) || actorIdNum <= 0) {
    throw badReq("ctx.actorId wajib. Controller harus inject dari token.");
  }
  const actorUsername = String(ctx?.actorUsername || "").trim() || "system";
  const requestId = String(ctx?.requestId || "").trim();

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);
  await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

  try {
    await applyAuditContext(new sql.Request(tx), {
      actorId: Math.trunc(actorIdNum),
      actorUsername,
      requestId,
    });

    const headerRes = await new sql.Request(tx).input(
      "stockOpnameNo",
      sql.VarChar,
      no,
    ).query(`
        SELECT TOP 1 NoSO, Tanggal, IdKategori, IsComplete
        FROM dbo.StockOpname_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoSO = @stockOpnameNo;
      `);
    const header = headerRes.recordset?.[0];
    if (!header) throw notFound(`Stock opname tidak ditemukan: ${no}`);
    if (!header.IdKategori) {
      throw badReq(
        `Stock opname ${no} belum punya categoryId (bukan sesi stock-opname-v2)`,
      );
    }

    const categoryRes = await new sql.Request(tx)
      .input("categoryId", sql.Int, header.IdKategori)
      .query(
        `SELECT KodeKategori FROM dbo.MstKategori WHERE IdKategori = @categoryId;`,
      );
    const categoryCode = categoryRes.recordset?.[0]?.KodeKategori
      ? String(categoryRes.recordset[0].KodeKategori).trim().toLowerCase()
      : null;
    if (!categoryCode) {
      throw badReq(
        `MstKategori tidak ditemukan untuk categoryId: ${header.IdKategori}`,
      );
    }

    const cfg = STOCK_OPNAME_SNAPSHOT_CONFIG[categoryCode];
    if (!cfg) throw badReq(`categoryCode tidak dikenali: ${categoryCode}`);

    await assertNotLocked({
      date: header.Tanggal,
      runner: tx,
      action: "menghapus stock opname",
      useLock: true,
    });

    // Hasil scan dulu (FK ke snapshot lewat NoSO + kolom label), baru snapshot acuan, baru header.
    const hasilRes = await new sql.Request(tx).input(
      "stockOpnameNo",
      sql.VarChar,
      no,
    ).query(`
      DELETE FROM dbo.${cfg.hasilTable} WHERE NoSO = @stockOpnameNo;
    `);

    const snapshotRes = await new sql.Request(tx).input(
      "stockOpnameNo",
      sql.VarChar,
      no,
    ).query(`
      DELETE FROM dbo.${cfg.snapshotTable} WHERE NoSO = @stockOpnameNo;
    `);

    await new sql.Request(tx).input("stockOpnameNo", sql.VarChar, no).query(`
      DELETE FROM dbo.StockOpname_h WHERE NoSO = @stockOpnameNo;
    `);

    await tx.commit();

    return {
      stockOpnameNo: no,
      categoryCode,
      deletedHasilCount: hasilRes.rowsAffected?.[0] || 0,
      deletedSnapshotCount: snapshotRes.rowsAffected?.[0] || 0,
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
}

module.exports = {
  getAllKategori,
  getServerTime,
  getAllKategoriWithStatus,
  getStockOpnameRiwayat,
  getAllStockOpnameRiwayat,
  getJenisByKategori,
  previewStockOpnameLabelCount,
  generateStockOpname,
  completeStockOpname,
  getCompleteSummary,
  getTypesInStockOpname,
  getStockOpnameSnapshot,
  insertStockOpnameHasil,
  deleteStockOpnameHasil,
  getScanUserSummary,
  getUnscannedLabels,
  getBelumDitemukanPage,
  getBelumDitemukanPdf,
  getLocationMatchReport,
  getLaporanStockOpnameHtml,
  getLaporanStockOpnamePdf,
  deleteStockOpname,
  getAllBlok,
  getLocationsInBlok,
  getMyLokasiForStockOpname,
  listMyLokasiWithLabelCount,
  listAllUsers,
  listUsersByLokasi,
  listLokasiByUser,
  assignAccess,
  revokeAccess,
  revokeAccessByStockOpname,
  listAllowedUsersGroupedByLokasi,
  isUserAllowedForLokasi,
};
