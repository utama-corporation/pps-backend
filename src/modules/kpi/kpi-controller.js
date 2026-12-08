const service = require("./kpi-service");

const pad2 = (n) => String(n).padStart(2, "0");
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const validYmd = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return Number.isFinite(+d) && d.toISOString().slice(0, 10) === s;
};

exports.kpi = async (req, res) => {
  const hasCustom = req.query.from !== undefined || req.query.to !== undefined;
  let from;
  let to;
  let tanggal = String(req.query.tanggal ?? "").trim() || today();
  if (hasCustom) {
    from = String(req.query.from ?? "").trim();
    to = String(req.query.to ?? "").trim();
    const days =
      validYmd(from) && validYmd(to)
        ? Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1
        : NaN;
    if (!validYmd(from) || !validYmd(to) || from > to || !(days >= 1 && days <= 366)) {
      return res.status(400).json({
        success: false,
        message:
          "Parameter from/to harus berupa tanggal valid (YYYY-MM-DD) dengan from <= to dan rentang maksimal 366 hari.",
      });
    }
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
    return res
      .status(400)
      .json({ success: false, message: "Parameter tanggal wajib berformat YYYY-MM-DD." });
  }
  try {
    const data = await service.getKpi({ tanggal, from, to, permissions: req.userPermissions });
    if (!data) {
      return res.status(400).json({ success: false, message: "Tanggal tidak valid." });
    }
    res.json({ success: true, data });
  } catch (err) {
    console.error("Error kpi:", err);
    res.status(500).json({ success: false, message: "Terjadi kesalahan di server" });
  }
};
