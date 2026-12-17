// routes: Proses Tenggelam (di-mount di /api/production)
const express = require("express");
const router = express.Router();
const verifyToken = require("../../../core/middleware/verify-token");
const attachPermissions = require("../../../core/middleware/attach-permissions");
const requirePermission = require("../../../core/middleware/require-permission");
const ctl = require("./tenggelam-production-controller");

router.get("/tenggelam", verifyToken, ctl.getAllProduksi);

router.get(
  "/tenggelam/:date(\\d{4}-\\d{2}-\\d{2})",
  verifyToken,
  ctl.getProduksiByDate,
);

// Saldo Washing yang masih tersedia (harus sebelum route /:noProduksi)
router.get("/tenggelam/saldo", verifyToken, ctl.getSaldoTersedia);
router.get("/tenggelam/saldo/detail", verifyToken, ctl.getSaldoDetail);

router.post("/tenggelam", verifyToken, ctl.createProduksi);

router.patch(
  "/tenggelam/:noProduksi/complete",
  verifyToken,
  attachPermissions,
  requirePermission("produksi_tenggelam:lock"),
  ctl.completeProduksi,
);

router.patch(
  "/tenggelam/:noProduksi/uncomplete",
  verifyToken,
  attachPermissions,
  requirePermission("produksi_tenggelam:unlock"),
  ctl.uncompleteProduksi,
);

router.put("/tenggelam/:noProduksi", verifyToken, ctl.updateProduksi);
router.delete("/tenggelam/:noProduksi", verifyToken, ctl.deleteProduksi);

// Input = pemakaian saldo
router.get("/tenggelam/:noProduksi/inputs", verifyToken, ctl.getInputsSaldo);
router.post("/tenggelam/:noProduksi/inputs/saldo", verifyToken, ctl.addInputSaldo);
router.delete(
  "/tenggelam/:noProduksi/inputs/saldo/:id",
  verifyToken,
  ctl.deleteInputSaldo,
);

router.get("/tenggelam/:noProduksi/outputs", verifyToken, ctl.getOutputsByNoProduksi);

// QC downtime
router.get("/tenggelam/:noProduksi/qc", verifyToken, ctl.getQcByNoProduksi);
router.post("/tenggelam/:noProduksi/qc", verifyToken, ctl.createQc);
router.put("/tenggelam/:noProduksi/qc/:id", verifyToken, ctl.updateQc);
router.delete("/tenggelam/:noProduksi/qc/:id", verifyToken, ctl.deleteQc);

router.get("/tenggelam/:noProduksi/report/pdf", verifyToken, ctl.exportReportPdf);

module.exports = router;
