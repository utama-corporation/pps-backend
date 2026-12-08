const service = require("./permintaan-sparepart-service");

/** Bungkus handler: galat ber-statusCode dijawab apa adanya, lainnya 500. */
const handle = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    res.json({ success: true, data });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, message: err.message });
    }
    console.error("Error permintaan sparepart:", err);
    res.status(500).json({ success: false, message: "Terjadi kesalahan di server" });
  }
};

exports.retur = handle((req) => service.getReturForRequest(req.params.noRetur));
exports.detail = handle((req) => service.getDetail(req.params.no));
exports.create = handle((req) => service.create(req.body || {}, req.username));
exports.update = handle((req) => service.update(req.params.no, req.body || {}, req.username));
exports.approve = handle((req) => service.approve(req.params.no, req.username));
exports.reject = handle((req) => service.reject(req.params.no, req.body?.catatan, req.username));
exports.serahkan = handle((req) =>
  service.serahkan(req.params.no, req.body?.namaPenerima, req.username),
);
