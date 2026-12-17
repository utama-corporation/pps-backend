const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");

// Routes
const authRoutes = require("./modules/auth/auth-routes");
const stockOpnameRoutes = require("./modules/stock-opname/stock-opname-routes");
const stockOpnameV2Routes = require("./modules/stock-opname-v2/stock-opname-v2-routes");
const profileRoutes = require("./modules/profile/profile-routes");
const mstLokasiRoutes = require("./modules/master-lokasi/master-lokasi-routes");
const detailLabelRoutes = require("./modules/label-detail/label-detail-routes");
const labelWashingRoutes = require("./modules/label/washing/washing-routes");
const plasticTypeRoutes = require("./modules/master-plastic/plastic-routes");
const blokRoutes = require("./modules/master-blok/master-blok-routes");
const labelRoutes = require("./modules/label/all/label-routes");
const productionRoutes = require("./modules/production/washing/washing-production-routes");
const productionTenggelamRoutes = require("./modules/production/tenggelam/tenggelam-production-routes");
const bongkarSusunRoutes = require("./modules/bongkar-susun/bongkar-susun-route");
const bongkarSusunV2Routes = require("./modules/bongkar-susun-v2/bongkar-susun-v2-route");
const sortirRejectV2Routes = require("./modules/sortir-reject-v2/sortir-reject-v2-route");
const maxSak = require("./modules/master-max-sak/max-sak-routes");
const bahanBakuRoutes = require("./modules/label/bahan-baku/bahan-baku-route");
const labelBrokerRoutes = require("./modules/label/broker/broker-routes");
const productionBrokerRoutes = require("./modules/production/broker/broker-production-routes");
const labelBonggolanRoutes = require("./modules/label/bonggolan/bonggolan-routes");
const productionInjectRoutes = require("./modules/production/inject/inject-production-routes");
const bonggolanTypeRoutes = require("./modules/jenis-bonggolan/jenis-bonggolan-routes");
const labelCrusherRoutes = require("./modules/label/crusher/crusher-routes");
const productionCrusherRoutes = require("./modules/production/crusher/crusher-production-routes");
const crusherTypeRoutes = require("./modules/master-crusher/master-crusher-routes");
const mstMesinRoutes = require("./modules/master-mesin/master-mesin-routes");
const mstMesinProduksiRoutes = require("./modules/master-mesin-produksi/master-mesin-produksi-routes");
const mstBarangRoutes = require("./modules/master-barang/master-barang-routes");
const mstBahanBakuRoutes = require("./modules/master/bahan-baku/master-bahan-baku-routes");
const mstOperatorRoutes = require("./modules/master-operator/master-operator-routes");
const masterBlokLokasiRoutes = require("./modules/master-blok-lokasi/master-blok-lokasi-routes");
const mstCetakanRoutes = require("./modules/master-cetakan/master-cetakan-route");
const mstFormulaRoutes = require("./modules/master-formula/master-formula-route");
const favoritRoutes = require("./modules/favorit/favorit-routes");
const dashboardHomeRoutes = require("./modules/dashboard-home/dashboard-home-routes");
const myWorkRoutes = require("./modules/my-work/my-work-routes");
const kpiRoutes = require("./modules/kpi/kpi-routes");
const mstWarnaRoutes = require("./modules/master-warna/master-warna-route");
const mstWashingRoutes = require("./modules/master/washing/master-washing-route");
const mstGilinganRoutes = require("./modules/master/gilingan/master-gilingan-route");
const mstBarangJadiRoutes = require("./modules/master/barang-jadi/master-barang-jadi-route");
const spkBarangJadiRoutes = require("./modules/spk-barang-jadi/spk-barang-jadi-route");
const mstBrokerRoutes = require("./modules/master/broker/master-broker-route");
const mstCrusherRoutes = require("./modules/master/crusher/master-crusher-route");
const mstBonggolanRoutes = require("./modules/master/bonggolan/master-bonggolan-route");
const mstMixerRoutes = require("./modules/master/mixer/master-mixer-route");
const mstFurnitureWipRoutes = require("./modules/master/furniture-wip/master-furniture-wip-route");
const mstFurnitureMaterialRoutes = require("./modules/master-furniture-material/master-furniture-material-route");
const checkOverlapRoutes = require("./modules/production/overlap/production-overlap-routes");
const labelGilinganRoutes = require("./modules/label/gilingan/gilingan-routes");
const labelMixerRoutes = require("./modules/label/mixer/mixer-routes");
const productionMixerRoutes = require("./modules/production/mixer/mixer-production-routes");
const mixerTypeRoutes = require("./modules/master-mixer/mixer-type-routes");
const gilinganTypeRoutes = require("./modules/master-gilingan/gilingan-type-routes");
const productionGilinganRoutes = require("./modules/production/gilingan/gilingan-production-routes");
const labelFurnitureWipRoutes = require("./modules/label/furniture-wip/furniture-wip-routes");
const labelBahanPendukungRoutes = require("./modules/label/bahan-pendukung/bahan-pendukung-routes");
const labelBarangDagangRoutes = require("./modules/label/barang-dagang/barang-dagang-routes");
const productionHotStampRoutes = require("./modules/production/hot-stamp/hot-stamp-production-routes");
const productionKeyFittingRoutes = require("./modules/production/key-fitting/key-fitting-production-routes");
const productionSpannerRoutes = require("./modules/production/spanner/spanner-production-routes");
const productionReturnRoutes = require("./modules/production/return/return-production-routes");
const returV3Routes = require("./modules/retur-v3/retur-v3-routes");
const penerimaanBahanBakuRoutes = require("./modules/production/penerimaan-bahan-baku/penerimaan-bahan-baku-route");
const penerimaanBahanPendukungRoutes = require("./modules/production/penerimaan-bahan-pendukung/penerimaan-bahan-pendukung-route");
const penerimaanBarangDagangRoutes = require("./modules/production/penerimaan-barang-dagang/penerimaan-barang-dagang-route");
const furnitureWipTypeRoutes = require("./modules/master-furniture-wip/furniture-wip-type-routes");
const labelPackingRoutes = require("./modules/label/packing/packing-routes");
const productionPackingRoutes = require("./modules/production/packing/packing-production-routes");
const packingTypeRoutes = require("./modules/master-packing/packing-master-routes");
const labelRejectRoutes = require("./modules/label/reject/reject-routes");
const rejectTypeRoutes = require("./modules/master-reject/reject-master-route");
const productionSortirRejectRoutes = require("./modules/production/sortir-reject/sortir-reject-route");
const productionSharedRoutes = require("./modules/production/shared/production-shared-routes");
const bjJualRoutes = require("./modules/bj-jual/bj-jual-route");
const penjualanRoutes = require("./modules/penjualan/penjualan-route");
const mstPembeliRoutes = require("./modules/master/pembeli/master-pembeli-route");
const mstWarehouseRoutes = require("./modules/master/warehouse/master-warehouse-route");
const mstWarehouseGroupRoutes = require("./modules/master/warehouse-group/master-warehouse-group-route");
const mstPrinterRoutes = require("./modules/master/printer/master-printer-route");
const mstReguRoutes = require("./modules/master/regu/master-regu-route");
const mstShiftRoutes = require("./modules/master/shift/master-shift-route");
const mstMaterialRoutes = require("./modules/master/material/master-material-route");
const mstTimPenerimaanBBRoutes = require("./modules/master/tim-penerimaan-bb/master-tim-penerimaan-bb-route");
const mstTimPenerimaanBahanPendukungRoutes = require("./modules/master/tim-penerimaan-bahan-pendukung/master-tim-penerimaan-bahan-pendukung-route");
const mstTimPenerimaanBarangDagangRoutes = require("./modules/master/tim-penerimaan-barang-dagang/master-tim-penerimaan-barang-dagang-route");
const mstBarangDagangRoutes = require("./modules/master-barang-dagang/master-barang-dagang-route");
const mstSupplierRoutes = require("./modules/master/supplier/master-supplier-route");
const mstSupplierManageRoutes = require("./modules/master/supplier/master-supplier-manage-route");
const auditRoutes = require("./modules/audit/audit-route");
const updateRoutes = require("./modules/update/update-routes");
const printLockRoutes = require("./modules/label/print-lock/print-lock-routes");
const mappingRoutes = require("./modules/mapping/mapping-routes");
const goodsTransferRoutes = require("./modules/goods-transfer/goods-transfer-routes");
const masterJenisRoutes = require("./modules/master-jenis/master-jenis-routes");
const masterKategoriRoutes = require("./modules/master-kategori/master-kategori-routes");
const tradeInRoutes = require("./modules/trade-in/trade-in-routes");
const laporanBrokerRoutes = require("./modules/laporan/broker/broker-route");
const laporanBarangJadiRoutes = require("./modules/laporan/barangjadi/barangjadi-route");
const laporanBarangDagangRoutes = require("./modules/laporan/barangdagang/barangdagang-route");
const laporanRoutes = require("./modules/laporan/laporan-route");
const masterPermissionGroupRoutes = require("./modules/master-permission-group/master-permission-group-routes");
const mstUserRoutes = require("./modules/mst-user/mst-user-route");

const app = express();

// 🌍 Global middleware
// strict:false agar body literal `null` dari client lama (POST tanpa body
// yang ter-encode "null") tidak ditolak SyntaxError oleh body-parser.
app.use(express.json({ limit: "10mb", strict: false }));
app.use(bodyParser.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (req.body === null) req.body = {};
  next();
});

// 🩺 Health check
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "OK",
    message: "PPS Backend is healthy!!!",
    version: process.env.npm_package_version || "1.0.0",
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()) + "s",
  });
});
app.use("/api/favorit", favoritRoutes);

app.use("/api/update", updateRoutes);

// 📌 API Routes
app.use("/api/auth", authRoutes);
app.use("/api/", printLockRoutes);
app.use("/api/", stockOpnameRoutes);
app.use("/api/", stockOpnameV2Routes);
app.use("/api/", profileRoutes);
app.use("/api/", mstLokasiRoutes);
app.use("/api/", detailLabelRoutes);
app.use("/api/", bahanBakuRoutes);
app.use("/api/", labelWashingRoutes);
app.use("/api/plastic-type", plasticTypeRoutes);
app.use("/api/blok", blokRoutes);
app.use("/api/mapping", mappingRoutes);
app.use("/api/goods-transfer", goodsTransferRoutes);
app.use("/api", masterJenisRoutes);
app.use("/api", masterKategoriRoutes);
app.use("/api/", labelRoutes);
app.use("/api/production", productionRoutes);
app.use("/api/production", productionTenggelamRoutes);
app.use("/api/bongkar-susun", bongkarSusunRoutes);
app.use("/api/bongkar-susun-v2", bongkarSusunV2Routes);
app.use("/api/sortir-reject-v2", sortirRejectV2Routes);
app.use("/api/max-sak", maxSak);
app.use("/api/", labelBrokerRoutes);
app.use("/api/production", productionBrokerRoutes);
app.use("/api/", labelBonggolanRoutes);
app.use("/api/production", productionInjectRoutes);
app.use("/api/bonggolan-type", bonggolanTypeRoutes);
app.use("/api/", labelCrusherRoutes);
app.use("/api/production", productionCrusherRoutes);
app.use("/api/crusher-type", crusherTypeRoutes);
app.use("/api/mst-mesin", mstMesinRoutes);
app.use("/api/mst-mesin-produksi", mstMesinProduksiRoutes);
app.use("/api/dashboard/home", dashboardHomeRoutes);
app.use("/api/my-work", myWorkRoutes);
app.use("/api/kpi", kpiRoutes);
app.use("/api/scheduler", require("./modules/washing-scheduler/routes"));
app.use(
  "/api/permintaan-sparepart",
  require("./modules/permintaan-sparepart/permintaan-sparepart-routes"),
);
app.use("/api/mst-barang", mstBarangRoutes);
app.use("/api", mstBahanBakuRoutes);
app.use("/api/mst-operator", mstOperatorRoutes);
app.use("/api/mst-blok-lokasi", masterBlokLokasiRoutes);
app.use("/api/mst-supplier", mstSupplierManageRoutes);
app.use("/api/production", checkOverlapRoutes);
app.use("/api/mst-cetakan", mstCetakanRoutes);
app.use("/api/mst-formula", mstFormulaRoutes);
app.use("/api/mst-warna", mstWarnaRoutes);
app.use("/api/mst-washing", mstWashingRoutes);
app.use("/api/mst-gilingan", mstGilinganRoutes);
app.use("/api/mst-barang-jadi", mstBarangJadiRoutes);
app.use("/api/spk-barang-jadi", spkBarangJadiRoutes);
app.use("/api/mst-broker", mstBrokerRoutes);
app.use("/api/mst-crusher", mstCrusherRoutes);
app.use("/api/mst-bonggolan", mstBonggolanRoutes);
app.use("/api/mst-mixer", mstMixerRoutes);
app.use("/api/mst-furniture-wip", mstFurnitureWipRoutes);
app.use("/api/mst-furniture-material", mstFurnitureMaterialRoutes);
app.use("/api/", labelGilinganRoutes);
app.use("/api/", labelMixerRoutes);
app.use("/api/production", productionMixerRoutes);
app.use("/api/mixer-type", mixerTypeRoutes);
app.use("/api/gilingan-type", gilinganTypeRoutes);
app.use("/api/production", productionGilinganRoutes);
app.use("/api/", labelFurnitureWipRoutes);
app.use("/api/", labelBahanPendukungRoutes);
app.use("/api/", labelBarangDagangRoutes);
app.use("/api/production", productionHotStampRoutes);
app.use("/api/production", productionKeyFittingRoutes);
app.use("/api/production", productionSpannerRoutes);
app.use("/api/production", productionReturnRoutes);
app.use("/api/furniture-wip-type", furnitureWipTypeRoutes);
app.use("/api/", labelPackingRoutes);

app.use("/api/production", productionPackingRoutes);
app.use("/api/packing-type", packingTypeRoutes);
app.use("/api/", labelRejectRoutes);
app.use("/api/reject-type", rejectTypeRoutes);
app.use("/api/production", productionSortirRejectRoutes);
app.use("/api/production", productionSharedRoutes);
app.use("/api/bj-jual", bjJualRoutes);
app.use("/api/penjualan", penjualanRoutes);
app.use("/api/mst", mstPembeliRoutes);
app.use("/api/mst", mstWarehouseRoutes);
app.use("/api/mst", mstWarehouseGroupRoutes);
app.use("/api/mst", mstReguRoutes);
app.use("/api/mst", mstShiftRoutes);
app.use("/api/mst", mstMaterialRoutes);
app.use("/api/mst", mstTimPenerimaanBBRoutes);
app.use("/api/mst", mstTimPenerimaanBahanPendukungRoutes);
app.use("/api/mst", mstTimPenerimaanBarangDagangRoutes);
app.use("/api/mst-barang-dagang", mstBarangDagangRoutes);
app.use("/api/mst", mstSupplierRoutes);
app.use("/api/penerimaan-bahan-baku", penerimaanBahanBakuRoutes);
app.use("/api/penerimaan-bahan-pendukung", penerimaanBahanPendukungRoutes);
app.use("/api/penerimaan-barang-dagang", penerimaanBarangDagangRoutes);
app.use("/api", mstPrinterRoutes);
app.use("/api/audit", auditRoutes);
app.use("/api/trade-in", tradeInRoutes);
app.use("/api/retur-v3", returV3Routes);
app.use("/api/laporan/broker", laporanBrokerRoutes);
app.use("/api/laporan/barang-jadi", laporanBarangJadiRoutes);
app.use("/api/laporan/barang-dagang", laporanBarangDagangRoutes);
app.use("/api/laporan", laporanRoutes);
app.use("/api/master-permission-group", masterPermissionGroupRoutes);
app.use("/api/mst-user", mstUserRoutes);

// ❌ Error handling
app.use((err, req, res, next) => {
  console.error("❌ Error:", err.stack);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
  });
});

// 🚫 404 handler
app.use("*", (req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

module.exports = app;
