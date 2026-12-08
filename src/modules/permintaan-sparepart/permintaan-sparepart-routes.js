// Permintaan sparepart retur. NoPermintaan berisi "/" (SPRT/12/26/0001),
// jadi klien mengirimnya ter-encode (%2F) di path.
const express = require("express");
const verifyToken = require("../../core/middleware/verify-token");
const attachPermissions = require("../../core/middleware/attach-permissions");
const requirePermission = require("../../core/middleware/require-permission");
const ctrl = require("./permintaan-sparepart-controller");

const REQUEST = "sparepart:request";
const APPROVE = "sparepart:approve";

/** Lolos bila punya salah satu izin (atau wildcard). */
const requireAny = (perms) => (req, res, next) => {
  const p = req.userPermissions;
  if (p && (p.has("*") || perms.some((x) => p.has(x)))) return next();
  return res.status(403).json({ success: false, message: "Forbidden: insufficient permission", required: perms });
};

const router = express.Router();
router.use(verifyToken, attachPermissions);

router.get("/retur/:noRetur", requireAny([REQUEST, APPROVE]), ctrl.retur);
router.get("/:no", requireAny([REQUEST, APPROVE]), ctrl.detail);
router.post("/", requirePermission(REQUEST), ctrl.create);
router.put("/:no", requirePermission(REQUEST), ctrl.update);
router.post("/:no/approve", requirePermission(APPROVE), ctrl.approve);
router.post("/:no/reject", requirePermission(APPROVE), ctrl.reject);
router.post("/:no/serahkan", requirePermission(APPROVE), ctrl.serahkan);

module.exports = router;
