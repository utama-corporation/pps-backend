// controllers/production-controller.js
const tenggelamProduksiService = require("./tenggelam-production-service");
const {
  getActorId,
  getActorUsername,
  makeRequestId,
} = require("../../../core/utils/http-context");
const {
  toInt,
  toFloat,
  normalizeTime,
  toBit,
  toIntUndef,
  toFloatUndef,
  toBitUndef,
  toStrUndef,
  toJamInt,
} = require("../../../core/utils/parse");

// controller/washingProduksiController.js (misal)
async function getAllProduksi(req, res) {
  // pagination (default 20)
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const pageSizeRaw = parseInt(req.query.pageSize, 10) || 20;
  const pageSize = Math.min(Math.max(pageSizeRaw, 1), 100); // batasi max 100

  // support both ?noProduksi= and ?search=
  const search =
    (typeof req.query.noProduksi === "string" && req.query.noProduksi) ||
    (typeof req.query.search === "string" && req.query.search) ||
    "";

  const idMesinRaw =
    typeof req.query.idMesin === "string" ? req.query.idMesin.trim() : "";
  const tanggalRaw =
    typeof req.query.tanggal === "string" ? req.query.tanggal.trim() : "";
  const shiftRaw =
    typeof req.query.shift === "string" ? req.query.shift.trim() : "";

  let idMesin = null;
  if (idMesinRaw) {
    const parsedIdMesin = Number(idMesinRaw);
    if (!Number.isInteger(parsedIdMesin) || parsedIdMesin <= 0) {
      return res.status(400).json({
        success: false,
        message: "Query param idMesin harus integer positif",
      });
    }
    idMesin = parsedIdMesin;
  }

  const tanggalRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (tanggalRaw && !tanggalRegex.test(tanggalRaw)) {
    return res.status(400).json({
      success: false,
      message: "Query param tanggal harus format YYYY-MM-DD",
    });
  }

  let shift = null;
  if (shiftRaw) {
    const parsedShift = Number(shiftRaw);
    if (!Number.isInteger(parsedShift) || parsedShift <= 0) {
      return res.status(400).json({
        success: false,
        message: "Query param shift harus integer positif",
      });
    }
    shift = parsedShift;
  }

  const complete = toBitUndef(req.query.complete) ?? null;

  try {
    const { data, total } = await tenggelamProduksiService.getAllProduksi(
      page,
      pageSize,
      search,
      idMesin,
      tanggalRaw || null,
      shift,
      complete,
    );

    return res.status(200).json({
      success: true,
      message: "TenggelamProduksi_h retrieved successfully",
      totalData: total,
      data,
      meta: {
        page,
        pageSize,
        totalPages: Math.max(Math.ceil(total / pageSize), 1),
        hasNextPage: page * pageSize < total,
        hasPrevPage: page > 1,
        search, // echo back untuk state di client (sama seperti broker)
        idMesin,
        tanggal: tanggalRaw || null,
        shift,
        complete,
      },
    });
  } catch (error) {
    console.error("Error fetching TenggelamProduksi_h:", error);
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
}

async function getProduksiByDate(req, res) {
  const { username } = req;
  const date = req.params.date; // sudah match regex di route
  console.log(
    "🔍 Fetching TenggelamProduksi_h | Username:",
    username,
    "| date:",
    date,
  );

  try {
    const data = await tenggelamProduksiService.getProduksiByDate(date);

    if (!Array.isArray(data) || data.length === 0) {
      return res.status(200).json({
        success: true,
        message: `Tidak ada data TenggelamProduksi_h untuk tanggal ${date}`,
        totalData: 0,
        data: [],
        meta: { date },
      });
    }

    return res.status(200).json({
      success: true,
      message: `Data TenggelamProduksi_h untuk tanggal ${date} berhasil diambil`,
      totalData: data.length,
      data,
      meta: { date },
    });
  } catch (error) {
    console.error("Error fetching TenggelamProduksi_h:", error);
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
}

async function createProduksi(req, res) {
  // body bisa datang sebagai string (x-www-form-urlencoded) atau JSON
  const body = req.body && typeof req.body === "object" ? req.body : {};

  // ✅ jangan percaya audit fields dari client
  const {
    actorId: _clientActorId,
    actorUsername: _clientActorUsername,
    actor: _clientActor,
    requestId: _clientRequestId,
    ...b
  } = body;

  // ✅ actor wajib (audit)
  const actorId = getActorId(req);
  if (!actorId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized (idUsername missing)",
    });
  }

  // ✅ username untuk business fields / audit actor string
  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";

  // ✅ request id per HTTP request (kalau ada header ikut pakai)
  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);

  const toIntArray = (v) => {
    if (v === undefined || v === null || v === "") return [];
    const raw = Array.isArray(v) ? v : String(v).split(",");
    return [
      ...new Set(
        raw
          .map((x) => Number(String(x).trim()))
          .filter((n) => Number.isFinite(n))
          .map((n) => Math.trunc(n))
          .filter((n) => n > 0),
      ),
    ];
  };
  const operatorIds = toIntArray(
    b.idOperators !== undefined ? b.idOperators : b.idOperator,
  );

  // ✅ payload business (tanpa audit fields)
  const payload = {
    tglProduksi: b.tglProduksi, // 'YYYY-MM-DD'
    idMesin: toInt(b.idMesin), // number
    idOperators: operatorIds, // multi operator for detail table
    idOperator: operatorIds[0] ?? null, // backward compat: header operator utama
    outputJenisId: toInt(b.outputJenisId), // TenggelamProduksi_h.OutputJenisId
    idRegu: toInt(b.idRegu), // TenggelamProduksi_h.IdRegu

    // washing pakai jamKerja
    jamKerja: b.jamKerja, // number atau 'HH:mm-HH:mm'
    shift: toInt(b.shift), // number

    createBy: actorUsername, // controller overwrite dari token

    checkBy1: b.checkBy1 ?? null,
    checkBy2: b.checkBy2 ?? null,
    approveBy: b.approveBy ?? null,
    jmlhAnggota: toInt(b.jmlhAnggota),
    hadir: toInt(b.hadir),
    hourMeter: toFloat(b.hourMeter),
    isBlower: toBit(b.isBlower),

    hourStart: normalizeTime(b.hourStart) ?? null,
    hourEnd: normalizeTime(b.hourEnd) ?? null,
  };

  // optional: validasi cepat agar error 400 rapih (service juga akan validasi)
  const must = [];
  if (!payload.tglProduksi) must.push("tglProduksi");
  if (payload.idMesin == null) must.push("idMesin");
  if (!Array.isArray(payload.idOperators) || payload.idOperators.length === 0) {
    must.push("idOperator");
  }
  if (payload.outputJenisId == null) must.push("outputJenisId");
  if (payload.jamKerja == null) must.push("jamKerja");
  if (payload.shift == null) must.push("shift");
  if (must.length) {
    return res.status(400).json({
      success: false,
      message: `Field wajib: ${must.join(", ")}`,
      error: { fields: must },
    });
  }

  if (b.isBlower !== undefined && payload.isBlower == null) {
    return res.status(400).json({
      success: false,
      message: "Field isBlower harus bernilai 1 atau 0",
      error: { fields: ["isBlower"] },
    });
  }

  try {
    // ✅ Forward audit context ke service
    const ctx = { actorId, actorUsername, requestId };

    // ⚠️ pastikan signature service: (payload, ctx)
    const result = await tenggelamProduksiService.createTenggelamProduksi(
      payload,
      ctx,
    );
    const header = result?.header ?? result;

    return res.status(201).json({
      success: true,
      message: "Created",
      data: header,
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  } catch (err) {
    console.error("[Tenggelam][createProduksi]", err);
    const status = err.statusCode || err.status || 500;

    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: {
        message: err.message,
        details: process.env.NODE_ENV === "development" ? err.stack : undefined,
      },
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  }
}

async function updateProduksi(req, res) {
  const noProduksi = req.params.noProduksi; // dari URL
  if (!noProduksi) {
    return res.status(400).json({
      success: false,
      message: "noProduksi is required in route param",
    });
  }

  // body bisa datang sebagai string (x-www-form-urlencoded) atau JSON
  const body = req.body && typeof req.body === "object" ? req.body : {};

  // ✅ jangan percaya audit fields dari client
  const {
    actorId: _clientActorId,
    actorUsername: _clientActorUsername,
    actor: _clientActor,
    requestId: _clientRequestId,
    ...b
  } = body;

  // ✅ actor wajib (audit)
  const actorId = getActorId(req);
  if (!actorId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized (idUsername missing)",
    });
  }

  // ✅ username untuk business fields / audit actor string
  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";

  // ✅ request id per HTTP request
  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);
  // ===============================
  // payload business (PARTIAL OK)
  // ===============================
  const payload = {
    tglProduksi: b.tglProduksi,

    idMesin: b.idMesin !== undefined ? toInt(b.idMesin) : undefined,
    idOperator: b.idOperator !== undefined ? toInt(b.idOperator) : undefined,
    idOperators: b.idOperators !== undefined ? (Array.isArray(b.idOperators) ? b.idOperators : String(b.idOperators).split(",")).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0) : undefined,
    outputJenisId: b.outputJenisId !== undefined ? toInt(b.outputJenisId) : undefined,
    idRegu: b.idRegu !== undefined ? toInt(b.idRegu) : undefined,

    jamKerja:
      b.jam !== undefined
        ? b.jam
        : b.jamKerja !== undefined
          ? b.jamKerja
          : undefined,

    shift: b.shift !== undefined ? toInt(b.shift) : undefined,

    checkBy1: b.checkBy1 !== undefined ? (b.checkBy1 ?? null) : undefined,
    checkBy2: b.checkBy2 !== undefined ? (b.checkBy2 ?? null) : undefined,
    approveBy: b.approveBy !== undefined ? (b.approveBy ?? null) : undefined,

    jmlhAnggota: b.jmlhAnggota !== undefined ? toInt(b.jmlhAnggota) : undefined,
    hadir: b.hadir !== undefined ? toInt(b.hadir) : undefined,

    hourMeter: b.hourMeter !== undefined ? toFloat(b.hourMeter) : undefined,
    isBlower: b.isBlower !== undefined ? toBitUndef(b.isBlower) : undefined,

    hourStart:
      b.hourStart !== undefined ? normalizeTime(b.hourStart) : undefined,
    hourEnd: b.hourEnd !== undefined ? normalizeTime(b.hourEnd) : undefined,
  };

  // optional: validasi cepat agar error 400 rapih
  const hasAnyField = Object.values(payload).some((v) => v !== undefined);
  if (!hasAnyField) {
    return res.status(400).json({
      success: false,
      message: "No fields to update",
      error: { fields: [] },
    });
  }

  if (b.isBlower !== undefined && payload.isBlower == null) {
    return res.status(400).json({
      success: false,
      message: "Field isBlower harus bernilai 1 atau 0",
      error: { fields: ["isBlower"] },
    });
  }

  try {
    const ctx = { actorId, actorUsername, requestId };

    // ⚠️ signature service: (noProduksi, payload, ctx)
    const result = await tenggelamProduksiService.updateTenggelamProduksi(
      noProduksi,
      payload,
      ctx,
    );

    const header = result?.header ?? result;

    return res.status(200).json({
      success: true,
      message: "Updated",
      data: header,
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  } catch (err) {
    console.error("[Crusher][updateProduksi]", err);
    const status = err.statusCode || err.status || 500;

    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: {
        message: err.message,
        details: process.env.NODE_ENV === "development" ? err.stack : undefined,
      },
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  }
}

async function deleteProduksi(req, res) {
  const noProduksi = req.params.noProduksi;
  if (!noProduksi) {
    return res.status(400).json({
      success: false,
      message: "noProduksi is required in route param",
    });
  }

  // body bisa datang sebagai string (x-www-form-urlencoded) atau JSON
  const body = req.body && typeof req.body === "object" ? req.body : {};

  // ✅ jangan percaya audit fields dari client
  const {
    actorId: _clientActorId,
    actorUsername: _clientActorUsername,
    actor: _clientActor,
    requestId: _clientRequestId,
    ..._b
  } = body;

  // ✅ actor wajib (audit)
  const actorId = getActorId(req);
  if (!actorId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized (idUsername missing)",
    });
  }

  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";

  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);

  try {
    const ctx = { actorId, actorUsername, requestId };

    // ⚠️ pastikan signature service: (noProduksi, ctx)
    const result = await tenggelamProduksiService.deleteTenggelamProduksi(
      noProduksi,
      ctx,
    );

    return res.status(200).json({
      success: true,
      message: "Deleted",
      data: result?.header ?? undefined,
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  } catch (err) {
    console.error("[Tenggelam][deleteProduksi]", err);
    const status = err.statusCode || err.status || 500;

    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: {
        message: err.message,
        details: process.env.NODE_ENV === "development" ? err.stack : undefined,
      },
      meta: {
        audit: { actorId, actorUsername, requestId },
      },
    });
  }
}

async function completeProduksi(req, res) {
  const noProduksi = String(req.params.noProduksi || "").trim();
  if (!noProduksi) {
    return res
      .status(400)
      .json({ success: false, message: "noProduksi wajib" });
  }

  const actorId = getActorId(req);
  if (!actorId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized (idUsername missing)",
    });
  }

  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";
  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);

  try {
    const data = await tenggelamProduksiService.completeTenggelamProduksi(
      noProduksi,
      { actorId, actorUsername, requestId },
    );

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("[tenggelam.completeProduksi]", error);
    const status = error.statusCode || error.status || 500;
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Internal Server Error" : error.message,
    });
  }
}

async function uncompleteProduksi(req, res) {
  const noProduksi = String(req.params.noProduksi || "").trim();
  if (!noProduksi) {
    return res
      .status(400)
      .json({ success: false, message: "noProduksi wajib" });
  }

  const actorId = getActorId(req);
  if (!actorId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized (idUsername missing)",
    });
  }

  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";
  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);

  try {
    const data = await tenggelamProduksiService.uncompleteTenggelamProduksi(
      noProduksi,
      { actorId, actorUsername, requestId },
    );

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("[tenggelam.uncompleteProduksi]", error);
    const status = error.statusCode || error.status || 500;
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Internal Server Error" : error.message,
    });
  }
}

async function getQcByNoProduksi(req, res) {
  const noProduksi = (req.params.noProduksi || "").trim();
  if (!noProduksi) {
    return res
      .status(400)
      .json({ success: false, message: "noProduksi is required" });
  }
  try {
    const data = await tenggelamProduksiService.getTenggelamQcByNoProduksi(
      noProduksi,
    );
    return res
      .status(200)
      .json({ success: true, message: "QC downtime retrieved", data });
  } catch (err) {
    console.error("[tenggelam.getQcByNoProduksi]", err);
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: { message: err.message },
    });
  }
}

async function createQc(req, res) {
  const noProduksi = (req.params.noProduksi || "").trim();
  const idMesin = toIntUndef(req.body?.idMesin) ?? null;
  const hourStart = normalizeTime(req.body?.hourStart);
  const keterangan = (req.body?.keterangan || "").toString();

  if (!noProduksi) {
    return res
      .status(400)
      .json({ success: false, message: "noProduksi is required" });
  }
  if (!keterangan.trim()) {
    return res
      .status(400)
      .json({ success: false, message: "keterangan downtime wajib diisi" });
  }
  try {
    const data = await tenggelamProduksiService.createTenggelamQc(
      noProduksi,
      idMesin,
      hourStart ?? null,
      keterangan,
    );
    return res.status(201).json({
      success: true,
      message: "QC downtime created",
      data,
    });
  } catch (err) {
    console.error("[tenggelam.createQc]", err);
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: { message: err.message },
    });
  }
}

async function updateQc(req, res) {
  const id = (req.params.id || "").trim();
  const keterangan = (req.body?.keterangan || "").toString();

  if (!keterangan.trim()) {
    return res
      .status(400)
      .json({ success: false, message: "keterangan downtime wajib diisi" });
  }
  try {
    const data = await tenggelamProduksiService.updateTenggelamQc(id, keterangan);
    return res
      .status(200)
      .json({ success: true, message: "QC downtime updated", data });
  } catch (err) {
    console.error("[tenggelam.updateQc]", err);
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: { message: err.message },
    });
  }
}

async function deleteQc(req, res) {
  const id = (req.params.id || "").trim();
  try {
    const data = await tenggelamProduksiService.deleteTenggelamQc(id);
    return res
      .status(200)
      .json({ success: true, message: "QC downtime deleted", data });
  } catch (err) {
    console.error("[tenggelam.deleteQc]", err);
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message:
        status === 500 ? "Internal Server Error" : err.message || "Error",
      error: { message: err.message },
    });
  }
}

const {
  buildWashingV22Main,
  renderWashingReportPdf,
} = require("../washing/washing-report-pdf");

// ====================== OUTPUT & SALDO ======================
function sendErr(res, tag, err) {
  console.error(tag, err);
  const status = err.statusCode || err.status || 500;
  return res.status(status).json({
    success: false,
    message: status === 500 ? "Internal Server Error" : err.message || "Error",
  });
}

function auditCtx(req, res) {
  const actorId = getActorId(req);
  if (!actorId) return null;
  const actorUsername =
    getActorUsername(req) || req.username || req.user?.username || "system";
  const requestId = String(makeRequestId(req) || "").trim();
  if (requestId) res.setHeader("x-request-id", requestId);
  return { actorId, actorUsername, requestId };
}

async function getOutputsByNoProduksi(req, res) {
  try {
    const data = await tenggelamProduksiService.fetchOutputs(
      String(req.params.noProduksi || "").trim(),
    );
    return res.status(200).json({ success: true, message: "Outputs retrieved", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.getOutputs]", err);
  }
}

// GET /tenggelam/saldo -> saldo tersedia per jenis (?semua=1 ikut yang minus)
async function getSaldoTersedia(req, res) {
  try {
    const data = await tenggelamProduksiService.getSaldoTersedia({
      semua: req.query.semua === "1",
    });
    return res.status(200).json({ success: true, message: "Saldo retrieved", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.getSaldoTersedia]", err);
  }
}

// GET /tenggelam/saldo/detail?kategori=&idJenis= -> asal & pemakaian saldo
async function getSaldoDetail(req, res) {
  try {
    const data = await tenggelamProduksiService.getSaldoDetail(
      req.query.kategori,
      req.query.idJenis,
    );
    return res.status(200).json({ success: true, message: "Detail saldo retrieved", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.getSaldoDetail]", err);
  }
}

async function getInputsSaldo(req, res) {
  try {
    const data = await tenggelamProduksiService.getInputsSaldo(req.params.noProduksi);
    return res.status(200).json({ success: true, message: "Inputs retrieved", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.getInputsSaldo]", err);
  }
}

async function addInputSaldo(req, res) {
  const ctx = auditCtx(req, res);
  if (!ctx) {
    return res.status(401).json({ success: false, message: "Unauthorized (idUsername missing)" });
  }
  try {
    const data = await tenggelamProduksiService.addInputSaldo(
      req.params.noProduksi,
      req.body?.items,
      ctx,
    );
    return res.status(200).json({ success: true, message: "Saldo dipakai", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.addInputSaldo]", err);
  }
}

async function deleteInputSaldo(req, res) {
  const ctx = auditCtx(req, res);
  if (!ctx) {
    return res.status(401).json({ success: false, message: "Unauthorized (idUsername missing)" });
  }
  try {
    const data = await tenggelamProduksiService.deleteInputSaldo(
      req.params.noProduksi,
      req.params.id,
      ctx,
    );
    return res.status(200).json({ success: true, message: "Pemakaian saldo dihapus", data });
  } catch (err) {
    return sendErr(res, "[tenggelam.deleteInputSaldo]", err);
  }
}

async function exportReportPdf(req, res) {
  const noProduksi = String(req.params.noProduksi || "").trim();
  try {
    const rows = await tenggelamProduksiService.fetchLaporanRows(noProduksi);
    const pdf = await renderWashingReportPdf({
      main: buildWashingV22Main(rows, noProduksi),
      downtime: [],
      by: req.username || "",
      title: "Laporan Harian Hasil Produksi Tenggelam",
      hasilLabel: "Hasil Tenggelam",
    });
    const safeName = noProduksi.replace(/[^A-Za-z0-9_-]+/g, "-") || "laporan";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="Laporan-Tenggelam-${safeName}.pdf"`,
    );
    res.setHeader("Content-Length", pdf.length);
    return res.end(pdf);
  } catch (err) {
    return sendErr(res, "[tenggelam.exportReportPdf]", err);
  }
}

module.exports = {
  exportReportPdf,
  getAllProduksi,
  getProduksiByDate,
  createProduksi,
  updateProduksi,
  deleteProduksi,
  completeProduksi,
  uncompleteProduksi,
  getOutputsByNoProduksi,
  getSaldoTersedia,
  getSaldoDetail,
  getInputsSaldo,
  addInputSaldo,
  deleteInputSaldo,
  getQcByNoProduksi,
  createQc,
  updateQc,
  deleteQc,
};
