const service = require("./dashboard-home-service");

const validYmd = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return Number.isFinite(+d) && d.toISOString().slice(0, 10) === s;
};

exports.home = async (req, res) => {
  const hasCustom = req.query.from !== undefined || req.query.to !== undefined;
  const range = Number.parseInt(req.query.range ?? "7", 10);
  if (hasCustom) {
    const { from, to } = req.query;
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
  } else if (!service.RANGES.includes(range)) {
    return res.status(400).json({
      success: false,
      message: `Parameter range harus salah satu dari ${service.RANGES.join(", ")}.`,
    });
  }
  try {
    const data = await service.getHome({
      permissions: req.userPermissions,
      range,
      ...(hasCustom ? { from: req.query.from, to: req.query.to } : {}),
    });
    res.json({ success: true, data });
  } catch (err) {
    console.error("Error dashboard home:", err);
    res.status(500).json({ success: false, message: "Terjadi kesalahan di server" });
  }
};
