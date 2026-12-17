// modules/bongkar-susun-v2/bongkar-susun-v2-service.js
const { sql, poolPromise } = require("../../core/config/db");
const { badReq, conflict } = require("../../core/utils/http-error");
const { formatYMD } = require("../../core/shared/tutup-transaksi-guard");
const { buildBongkarSusunReportHtml } = require("./reports/bongkar-susun-report-pdf");

const {
  detectCategory,
  CREATE_METHOD_BY_CATEGORY,
  LABEL_INFO_METHOD_BY_CATEGORY,
} = require("./bongkar-susun-v2-category-registry");
const getLabelInfoWashingHandler = require("./handlers/get-label-info-washing.handler");
const getLabelInfoBahanBakuHandler = require("./handlers/get-label-info-bahan-baku.handler");
const getLabelInfoBrokerHandler = require("./handlers/get-label-info-broker.handler");
const getLabelInfoCrusherHandler = require("./handlers/get-label-info-crusher.handler");
const getLabelInfoGilinganHandler = require("./handlers/get-label-info-gilingan.handler");
const getLabelInfoFurnitureWipHandler = require("./handlers/get-label-info-furniture-wip.handler");
const getLabelInfoBonggolanHandler = require("./handlers/get-label-info-bonggolan.handler");
const getLabelInfoBarangJadiHandler = require("./handlers/get-label-info-barang-jadi.handler");
const getLabelInfoMixerHandler = require("./handlers/get-label-info-mixer.handler");
const getLabelInfoRejectHandler = require("./handlers/get-label-info-reject.handler");
const getLabelInfoBarangDagangHandler = require("./handlers/get-label-info-barang-dagang.handler");

// Daftar label input barangJadi per transaksi. Label dipakai penuh ada di
// BongkarSusunInputBarangJadi; label dipakai partial HANYA ada di
// BongkarSusunInputBarangJadiPartial (kode partial -> NoBJ lewat
// BarangJadiPartial). Query yang butuh "semua label input" memakai gabungan ini.
const BS_INPUT_BARANG_JADI_LABELS_SQL = `(
  SELECT i.NoBongkarSusun, i.NoBJ
  FROM dbo.BongkarSusunInputBarangJadi i
  UNION
  SELECT l.NoBongkarSusun, p.NoBJ
  FROM dbo.BongkarSusunInputBarangJadiPartial l
  INNER JOIN dbo.BarangJadiPartial p ON p.NoBJPartial = l.NoBJPartial
)`;

// Daftar label input barangDagang per transaksi. Label dipakai penuh ada di
// BongkarSusunInputBarangDagang; label dipakai partial HANYA ada di
// BongkarSusunInputBarangDagangPartial (kode partial -> NoBarangDagang lewat
// BarangDagangPartial). Query yang butuh "semua label input" memakai gabungan ini.
const BS_INPUT_BARANG_DAGANG_LABELS_SQL = `(
  SELECT i.NoBongkarSusun, i.NoBarangDagang
  FROM dbo.BongkarSusunInputBarangDagang i
  UNION
  SELECT l.NoBongkarSusun, p.NoBarangDagang
  FROM dbo.BongkarSusunInputBarangDagangPartial l
  INNER JOIN dbo.BarangDagangPartial p ON p.NoBarangDagangPartial = l.NoBarangDagangPartial
)`;

// GET label info dispatcher
exports.getLabelInfo = async (labelCode) => {
  const code = String(labelCode || "").trim();
  const category = detectCategory(code);

  if (!category) {
    const e = new Error(`Label code tidak dikenali: ${code}`);
    e.statusCode = 400;
    throw e;
  }

  const method = LABEL_INFO_METHOD_BY_CATEGORY[category];
  if (!method) {
    const e = new Error(`Kategori ${category} belum didukung`);
    e.statusCode = 400;
    throw e;
  }

  const handlers = {
    getLabelInfoBahanBaku: getLabelInfoBahanBakuHandler.getLabelInfoBahanBaku,
    getLabelInfoWashing: getLabelInfoWashingHandler.getLabelInfoWashing,
    getLabelInfoBroker: getLabelInfoBrokerHandler.getLabelInfoBroker,
    getLabelInfoCrusher: getLabelInfoCrusherHandler.getLabelInfoCrusher,
    getLabelInfoGilingan: getLabelInfoGilinganHandler.getLabelInfoGilingan,
    getLabelInfoFurnitureWip:
      getLabelInfoFurnitureWipHandler.getLabelInfoFurnitureWip,
    getLabelInfoBarangJadi:
      getLabelInfoBarangJadiHandler.getLabelInfoBarangJadi,
    getLabelInfoBonggolan: getLabelInfoBonggolanHandler.getLabelInfoBonggolan,
    getLabelInfoMixer: getLabelInfoMixerHandler.getLabelInfoMixer,
    getLabelInfoReject: getLabelInfoRejectHandler.getLabelInfoReject,
    getLabelInfoBarangDagang:
      getLabelInfoBarangDagangHandler.getLabelInfoBarangDagang,
  };

  const fn = handlers[method];
  if (typeof fn !== "function") {
    const e = new Error(`Handler ${method} tidak tersedia`);
    e.statusCode = 500;
    throw e;
  }

  return fn(code);
};

// â”€â”€â”€ GET list BongkarSusun v2
exports.getAll = async (page = 1, pageSize = 20, search = "") => {
  const pool = await poolPromise;
  const p = Math.max(1, Number(page) || 1);
  const ps = Math.max(1, Math.min(200, Number(pageSize) || 20));
  const offset = (p - 1) * ps;
  const searchTerm = (search || "").trim();

  const whereClause = `WHERE (@search = '' OR h.NoBongkarSusun LIKE '%' + @search + '%')`;

  const countRes = await pool
    .request()
    .input("search", sql.VarChar(100), searchTerm)
    .query(`SELECT COUNT(1) AS total FROM dbo.BongkarSusun_h h ${whereClause}`);

  const total = countRes.recordset?.[0]?.total || 0;
  if (total === 0) return { data: [], total: 0 };

  const dataRes = await pool
    .request()
    .input("search", sql.VarChar(100), searchTerm)
    .input("offset", sql.Int, offset)
    .input("pageSize", sql.Int, ps).query(`
      SELECT
        h.NoBongkarSusun,
        h.Tanggal,
        h.IdUsername,
        u.Username,
        h.Note,
        ISNULL(cat.category, '') AS category,
        ISNULL(cat.inputLabelCount, 0) AS inputLabelCount,
        ISNULL(cat.outputLabelCount, 0) AS outputLabelCount,
        ISNULL(bal.balance, CAST(0 AS bit)) AS balance
      FROM dbo.BongkarSusun_h h
      LEFT JOIN dbo.MstUsername u
        ON u.IdUsername = h.IdUsername
      OUTER APPLY (
        SELECT TOP (1)
          x.category,
          x.inputLabelCount,
          x.outputLabelCount
        FROM (
          SELECT
            'bahanBaku' AS category,
            (
              SELECT COUNT(DISTINCT ib.NoBahanBaku + '-' + CAST(ib.NoPallet AS varchar(20)))
              FROM dbo.BongkarSusunInputBahanBaku ib
              WHERE ib.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT ob.NoBahanBaku + '-' + CAST(ob.NoPallet AS varchar(20)))
              FROM dbo.BongkarSusunOutputBahanBaku ob
              WHERE ob.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            1 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputBahanBaku ib
            WHERE ib.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputBahanBaku ob
            WHERE ob.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'washing' AS category,
            (
              SELECT COUNT(DISTINCT iw.NoWashing)
              FROM dbo.BongkarSusunInputWashing iw
              WHERE iw.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT ow.NoWashing)
              FROM dbo.BongkarSusunOutputWashing ow
              WHERE ow.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            2 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputWashing iw
            WHERE iw.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputWashing ow
            WHERE ow.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'broker' AS category,
            (
              SELECT COUNT(DISTINCT ib.NoBroker)
              FROM dbo.BongkarSusunInputBroker ib
              WHERE ib.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT ob.NoBroker)
              FROM dbo.BongkarSusunOutputBroker ob
              WHERE ob.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            3 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputBroker ib
            WHERE ib.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputBroker ob
            WHERE ob.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'crusher' AS category,
            (
              SELECT COUNT(DISTINCT ic.NoCrusher)
              FROM dbo.BongkarSusunInputCrusher ic
              WHERE ic.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT oc.NoCrusher)
              FROM dbo.BongkarSusunOutputCrusher oc
              WHERE oc.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            4 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputCrusher ic
            WHERE ic.NoBongkarSusun = h.NoBongkarSusun
            )
            OR EXISTS (
              SELECT 1
              FROM dbo.BongkarSusunOutputCrusher oc
              WHERE oc.NoBongkarSusun = h.NoBongkarSusun
            )

          UNION ALL

          SELECT
            'gilingan' AS category,
            (
              SELECT COUNT(DISTINCT ig.NoGilingan)
              FROM dbo.BongkarSusunInputGilingan ig
              WHERE ig.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT og.NoGilingan)
              FROM dbo.BongkarSusunOutputGilingan og
              WHERE og.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            5 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputGilingan ig
            WHERE ig.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputGilingan og
            WHERE og.NoBongkarSusun = h.NoBongkarSusun
            )

          UNION ALL

          SELECT
            'mixer' AS category,
            (
              SELECT COUNT(DISTINCT im.NoMixer)
              FROM dbo.BongkarSusunInputMixer im
              WHERE im.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT om.NoMixer)
              FROM dbo.BongkarSusunOutputMixer om
              WHERE om.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            6 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputMixer im
            WHERE im.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputMixer om
            WHERE om.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'furnitureWip' AS category,
            (
              SELECT COUNT(DISTINCT ifw.NoFurnitureWIP)
              FROM dbo.BongkarSusunInputFurnitureWIP ifw
              WHERE ifw.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT ofw.NoFurnitureWIP)
              FROM dbo.BongkarSusunOutputFurnitureWIP ofw
              WHERE ofw.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            7 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputFurnitureWIP ifw
            WHERE ifw.NoBongkarSusun = h.NoBongkarSusun
            )
            OR EXISTS (
              SELECT 1
              FROM dbo.BongkarSusunOutputFurnitureWIP ofw
              WHERE ofw.NoBongkarSusun = h.NoBongkarSusun
            )

          UNION ALL

          SELECT
            'barangJadi' AS category,
            (
              SELECT COUNT(DISTINCT ibj.NoBJ)
              FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
              WHERE ibj.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT obj.NoBJ)
              FROM dbo.BongkarSusunOutputBarangjadi obj
              WHERE obj.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            8 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
            WHERE ibj.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputBarangjadi obj
            WHERE obj.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'bonggolan' AS category,
            (
              SELECT COUNT(DISTINCT ibg.NoBonggolan)
              FROM dbo.BongkarSusunInputBonggolan ibg
              WHERE ibg.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT obg.NoBonggolan)
              FROM dbo.BongkarSusunOutputBonggolan obg
              WHERE obg.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            9 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputBonggolan ibg
            WHERE ibg.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputBonggolan obg
            WHERE obg.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'barangDagang' AS category,
            (
              SELECT COUNT(DISTINCT ibd.NoBarangDagang)
              FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
              WHERE ibd.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT obd.NoBarangDagang)
              FROM dbo.BongkarSusunOutputBarangDagang obd
              WHERE obd.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            11 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
            WHERE ibd.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputBarangDagang obd
            WHERE obd.NoBongkarSusun = h.NoBongkarSusun
          )

          UNION ALL

          SELECT
            'reject' AS category,
            (
              SELECT COUNT(DISTINCT irj.NoReject)
              FROM dbo.BongkarSusunInputReject irj
              WHERE irj.NoBongkarSusun = h.NoBongkarSusun
            ) AS inputLabelCount,
            (
              SELECT COUNT(DISTINCT orj.NoReject)
              FROM dbo.BongkarSusunOutputReject orj
              WHERE orj.NoBongkarSusun = h.NoBongkarSusun
            ) AS outputLabelCount,
            10 AS priority
          WHERE EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunInputReject irj
            WHERE irj.NoBongkarSusun = h.NoBongkarSusun
          )
          OR EXISTS (
            SELECT 1
            FROM dbo.BongkarSusunOutputReject orj
            WHERE orj.NoBongkarSusun = h.NoBongkarSusun
          )
        ) x
        ORDER BY x.priority
      ) cat
      OUTER APPLY (
        SELECT CASE
          WHEN (
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputBahanBaku  WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputBahanBaku   WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputWashing    WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputWashing      WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputBroker     WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputBroker       WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputCrusher    WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputCrusher      WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputGilingan   WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputGilingan     WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputMixer      WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputMixer        WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputFurnitureWIP WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputFurnitureWIP WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibjx WHERE ibjx.NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputBarangjadi  WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputBonggolan  WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputBonggolan   WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM dbo.BongkarSusunInputReject     WHERE NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputReject      WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END) +
            (CASE WHEN EXISTS(SELECT 1 FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibdx WHERE ibdx.NoBongkarSusun = h.NoBongkarSusun) OR EXISTS(SELECT 1 FROM dbo.BongkarSusunOutputBarangDagang WHERE NoBongkarSusun = h.NoBongkarSusun) THEN 1 ELSE 0 END)
          ) > 1 THEN CAST(0 AS bit)
          WHEN cat.category = 'bahanBaku' THEN
            CASE
              WHEN EXISTS (
                SELECT ph.IdJenisPlastik FROM dbo.BongkarSusunInputBahanBaku ib
                INNER JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = ib.NoBahanBaku AND ph.NoPallet = ib.NoPallet
                WHERE ib.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT ph.IdJenisPlastik FROM dbo.BongkarSusunOutputBahanBaku ob
                INNER JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = ob.NoBahanBaku AND ph.NoPallet = ob.NoPallet
                WHERE ob.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT ph.IdJenisPlastik FROM dbo.BongkarSusunOutputBahanBaku ob
                INNER JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = ob.NoBahanBaku AND ph.NoPallet = ob.NoPallet
                WHERE ob.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT ph.IdJenisPlastik FROM dbo.BongkarSusunInputBahanBaku ib
                INNER JOIN dbo.BahanBakuPallet_h ph ON ph.NoBahanBaku = ib.NoBahanBaku AND ph.NoPallet = ib.NoPallet
                WHERE ib.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunInputBahanBaku ib
                  INNER JOIN dbo.BahanBaku_d d
                    ON d.NoBahanBaku = ib.NoBahanBaku
                   AND d.NoPallet = ib.NoPallet
                   AND d.NoSak = ib.NoSak
                  WHERE ib.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunOutputBahanBaku ob
                  LEFT JOIN dbo.BahanBaku_d d
                    ON d.NoBahanBaku = ob.NoBahanBaku
                   AND d.NoPallet = ob.NoPallet
                   AND d.NoSak = ob.NoSak
                  WHERE ob.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'washing' THEN
            CASE
              WHEN EXISTS (
                SELECT wh.IdJenisPlastik FROM dbo.BongkarSusunInputWashing iw
                INNER JOIN dbo.Washing_h wh ON wh.NoWashing = iw.NoWashing
                WHERE iw.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT wh.IdJenisPlastik FROM dbo.BongkarSusunOutputWashing ow
                INNER JOIN dbo.Washing_h wh ON wh.NoWashing = ow.NoWashing
                WHERE ow.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT wh.IdJenisPlastik FROM dbo.BongkarSusunOutputWashing ow
                INNER JOIN dbo.Washing_h wh ON wh.NoWashing = ow.NoWashing
                WHERE ow.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT wh.IdJenisPlastik FROM dbo.BongkarSusunInputWashing iw
                INNER JOIN dbo.Washing_h wh ON wh.NoWashing = iw.NoWashing
                WHERE iw.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunInputWashing iw
                  INNER JOIN dbo.Washing_d d
                    ON d.NoWashing = iw.NoWashing
                   AND d.NoSak = iw.NoSak
                  WHERE iw.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunOutputWashing ow
                  INNER JOIN dbo.Washing_d d
                    ON d.NoWashing = ow.NoWashing
                   AND d.NoSak = ow.NoSak
                  WHERE ow.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'broker' THEN
            CASE
              WHEN EXISTS (
                SELECT bh.IdJenisPlastik FROM dbo.BongkarSusunInputBroker ib
                INNER JOIN dbo.Broker_h bh ON bh.NoBroker = ib.NoBroker
                WHERE ib.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT bh.IdJenisPlastik FROM dbo.BongkarSusunOutputBroker ob
                INNER JOIN dbo.Broker_h bh ON bh.NoBroker = ob.NoBroker
                WHERE ob.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT bh.IdJenisPlastik FROM dbo.BongkarSusunOutputBroker ob
                INNER JOIN dbo.Broker_h bh ON bh.NoBroker = ob.NoBroker
                WHERE ob.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT bh.IdJenisPlastik FROM dbo.BongkarSusunInputBroker ib
                INNER JOIN dbo.Broker_h bh ON bh.NoBroker = ib.NoBroker
                WHERE ib.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunInputBroker ib
                  INNER JOIN dbo.Broker_d d
                    ON d.NoBroker = ib.NoBroker
                   AND d.NoSak = ib.NoSak
                  WHERE ib.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunOutputBroker ob
                  INNER JOIN dbo.Broker_d d
                    ON d.NoBroker = ob.NoBroker
                   AND d.NoSak = ob.NoSak
                  WHERE ob.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'crusher' THEN
            CASE
              WHEN EXISTS (
                SELECT c.IdCrusher FROM dbo.BongkarSusunInputCrusher ic
                INNER JOIN dbo.Crusher c ON c.NoCrusher = ic.NoCrusher
                WHERE ic.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT c.IdCrusher FROM dbo.BongkarSusunOutputCrusher oc
                INNER JOIN dbo.Crusher c ON c.NoCrusher = oc.NoCrusher
                WHERE oc.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT c.IdCrusher FROM dbo.BongkarSusunOutputCrusher oc
                INNER JOIN dbo.Crusher c ON c.NoCrusher = oc.NoCrusher
                WHERE oc.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT c.IdCrusher FROM dbo.BongkarSusunInputCrusher ic
                INNER JOIN dbo.Crusher c ON c.NoCrusher = ic.NoCrusher
                WHERE ic.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(ISNULL(c.Berat, 0))
                  FROM dbo.BongkarSusunInputCrusher ic
                  INNER JOIN dbo.Crusher c ON c.NoCrusher = ic.NoCrusher
                  WHERE ic.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(c.Berat, 0))
                  FROM dbo.BongkarSusunOutputCrusher oc
                  INNER JOIN dbo.Crusher c ON c.NoCrusher = oc.NoCrusher
                  WHERE oc.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'gilingan' THEN
            CASE
              WHEN EXISTS (
                SELECT g.IdGilingan FROM dbo.BongkarSusunInputGilingan ig
                INNER JOIN dbo.Gilingan g ON g.NoGilingan = ig.NoGilingan
                WHERE ig.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT g.IdGilingan FROM dbo.BongkarSusunOutputGilingan og
                INNER JOIN dbo.Gilingan g ON g.NoGilingan = og.NoGilingan
                WHERE og.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT g.IdGilingan FROM dbo.BongkarSusunOutputGilingan og
                INNER JOIN dbo.Gilingan g ON g.NoGilingan = og.NoGilingan
                WHERE og.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT g.IdGilingan FROM dbo.BongkarSusunInputGilingan ig
                INNER JOIN dbo.Gilingan g ON g.NoGilingan = ig.NoGilingan
                WHERE ig.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(
                    CASE
                      WHEN g.IsPartial = 1 THEN
                        CASE
                          WHEN ISNULL(g.Berat, 0) - ISNULL(gp.TotalPartial, 0) < 0 THEN 0
                          ELSE ISNULL(g.Berat, 0) - ISNULL(gp.TotalPartial, 0)
                        END
                      ELSE ISNULL(g.Berat, 0)
                    END
                  )
                  FROM dbo.BongkarSusunInputGilingan ig
                  INNER JOIN dbo.Gilingan g ON g.NoGilingan = ig.NoGilingan
                  LEFT JOIN (
                    SELECT NoGilingan, SUM(ISNULL(Berat, 0)) AS TotalPartial
                    FROM dbo.GilinganPartial
                    GROUP BY NoGilingan
                  ) gp ON gp.NoGilingan = g.NoGilingan
                  WHERE ig.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(g.Berat, 0))
                  FROM dbo.BongkarSusunOutputGilingan og
                  INNER JOIN dbo.Gilingan g ON g.NoGilingan = og.NoGilingan
                  WHERE og.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'mixer' THEN
            CASE
              WHEN EXISTS (
                SELECT mh.IdMixer FROM dbo.BongkarSusunInputMixer im
                INNER JOIN dbo.Mixer_h mh ON mh.NoMixer = im.NoMixer
                WHERE im.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT mh.IdMixer FROM dbo.BongkarSusunOutputMixer om
                INNER JOIN dbo.Mixer_h mh ON mh.NoMixer = om.NoMixer
                WHERE om.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT mh.IdMixer FROM dbo.BongkarSusunOutputMixer om
                INNER JOIN dbo.Mixer_h mh ON mh.NoMixer = om.NoMixer
                WHERE om.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT mh.IdMixer FROM dbo.BongkarSusunInputMixer im
                INNER JOIN dbo.Mixer_h mh ON mh.NoMixer = im.NoMixer
                WHERE im.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(
                    CASE
                      WHEN bsmp.UsedPartialBerat IS NOT NULL THEN bsmp.UsedPartialBerat
                      WHEN ISNULL(d.Berat, 0) - ISNULL(mp.TotalPartial, 0) < 0 THEN 0
                      ELSE ISNULL(d.Berat, 0) - ISNULL(mp.TotalPartial, 0)
                    END
                  )
                  FROM dbo.BongkarSusunInputMixer im
                  INNER JOIN dbo.Mixer_d d
                    ON d.NoMixer = im.NoMixer
                   AND d.NoSak = im.NoSak
                  LEFT JOIN (
                    SELECT NoMixer, NoSak, SUM(ISNULL(Berat, 0)) AS TotalPartial
                    FROM dbo.MixerPartial
                    GROUP BY NoMixer, NoSak
                  ) mp
                    ON mp.NoMixer = d.NoMixer
                   AND mp.NoSak = d.NoSak
                  LEFT JOIN (
                    SELECT
                      bip.NoBongkarSusun,
                      mp.NoMixer,
                      mp.NoSak,
                      SUM(ISNULL(mp.Berat, 0)) AS UsedPartialBerat
                    FROM dbo.BongkarSusunInputMixerPartial bip
                    INNER JOIN dbo.MixerPartial mp
                      ON mp.NoMixerPartial = bip.NoMixerPartial
                    GROUP BY bip.NoBongkarSusun, mp.NoMixer, mp.NoSak
                  ) bsmp
                    ON bsmp.NoBongkarSusun = im.NoBongkarSusun
                   AND bsmp.NoMixer = im.NoMixer
                   AND bsmp.NoSak = im.NoSak
                  WHERE im.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(d.Berat, 0))
                  FROM dbo.BongkarSusunOutputMixer om
                  INNER JOIN dbo.Mixer_d d
                    ON d.NoMixer = om.NoMixer
                   AND d.NoSak = om.NoSak
                  WHERE om.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'furnitureWip' THEN
            CASE
              WHEN EXISTS (
                SELECT f.IdFurnitureWIP FROM dbo.BongkarSusunInputFurnitureWIP ifw
                INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ifw.NoFurnitureWIP
                WHERE ifw.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT f.IdFurnitureWIP FROM dbo.BongkarSusunOutputFurnitureWIP ofw
                INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ofw.NoFurnitureWIP
                WHERE ofw.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT f.IdFurnitureWIP FROM dbo.BongkarSusunOutputFurnitureWIP ofw
                INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ofw.NoFurnitureWIP
                WHERE ofw.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT f.IdFurnitureWIP FROM dbo.BongkarSusunInputFurnitureWIP ifw
                INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ifw.NoFurnitureWIP
                WHERE ifw.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(
                    CASE
                      WHEN f.IsPartial = 1 THEN
                        CASE
                          -- Untuk input partial furnitureWIP, sumber nilai input transaksi
                          -- harus dari partial yang tertaut ke NoBongkarSusun ini.
                          WHEN bsfp.UsedPartialPcs IS NOT NULL THEN bsfp.UsedPartialPcs
                          WHEN ISNULL(f.Pcs, 0) - ISNULL(fp.TotalPartialPcs, 0) < 0 THEN 0
                          ELSE ISNULL(f.Pcs, 0) - ISNULL(fp.TotalPartialPcs, 0)
                        END
                      ELSE ISNULL(f.Pcs, 0)
                    END
                  )
                  FROM dbo.BongkarSusunInputFurnitureWIP ifw
                  INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ifw.NoFurnitureWIP
                  LEFT JOIN (
                    SELECT NoFurnitureWIP, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
                    FROM dbo.FurnitureWIPPartial
                    GROUP BY NoFurnitureWIP
                  ) fp ON fp.NoFurnitureWIP = f.NoFurnitureWIP
                  LEFT JOIN (
                    SELECT
                      bip.NoBongkarSusun,
                      fwp.NoFurnitureWIP,
                      SUM(ISNULL(fwp.Pcs, 0)) AS UsedPartialPcs
                    FROM dbo.BongkarSusunInputFurnitureWIPPartial bip
                    INNER JOIN dbo.FurnitureWIPPartial fwp
                      ON fwp.NoFurnitureWIPPartial = bip.NoFurnitureWIPPartial
                    GROUP BY bip.NoBongkarSusun, fwp.NoFurnitureWIP
                  ) bsfp
                    ON bsfp.NoBongkarSusun = ifw.NoBongkarSusun
                   AND bsfp.NoFurnitureWIP = ifw.NoFurnitureWIP
                  WHERE ifw.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(f.Pcs, 0))
                  FROM dbo.BongkarSusunOutputFurnitureWIP ofw
                  INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ofw.NoFurnitureWIP
                  WHERE ofw.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'barangJadi' THEN
            CASE
              WHEN EXISTS (
                SELECT b.IdBJ FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
                INNER JOIN dbo.BarangJadi b ON b.NoBJ = ibj.NoBJ
                WHERE ibj.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBJ FROM dbo.BongkarSusunOutputBarangjadi obj
                INNER JOIN dbo.BarangJadi b ON b.NoBJ = obj.NoBJ
                WHERE obj.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT b.IdBJ FROM dbo.BongkarSusunOutputBarangjadi obj
                INNER JOIN dbo.BarangJadi b ON b.NoBJ = obj.NoBJ
                WHERE obj.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBJ FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
                INNER JOIN dbo.BarangJadi b ON b.NoBJ = ibj.NoBJ
                WHERE ibj.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
WHEN ABS(
                ISNULL((
                  SELECT SUM(
                    -- Untuk input parsial barangJadi, sumber nilai input
                    -- transaksi harus dari partial yang tertaut ke
                    -- NoBongkarSusun ini lewat tabel link
                    -- dbo.BongkarSusunInputBarangJadiPartial.
                    COALESCE(
                      bsbp.UsedPartialPcs,
                      CASE
                        WHEN b.IsPartial = 1 THEN
                          CASE
                            WHEN ISNULL(b.Pcs, 0) - ISNULL(bp.TotalPartialPcs, 0) < 0 THEN 0
                            ELSE ISNULL(b.Pcs, 0) - ISNULL(bp.TotalPartialPcs, 0)
                          END
                        ELSE ISNULL(b.Pcs, 0)
                      END
                    )
                  )
                  FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
                  INNER JOIN dbo.Barangjadi b ON b.NoBJ = ibj.NoBJ
                  LEFT JOIN (
                    SELECT NoBJ, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
                    FROM dbo.BarangjadiPartial
                    GROUP BY NoBJ
                  ) bp ON bp.NoBJ = b.NoBJ
                  LEFT JOIN (
                    SELECT
bibj.NoBongkarSusun,
                      bjp.NoBJ,
                      SUM(ISNULL(bjp.Pcs, 0)) AS UsedPartialPcs
                    FROM dbo.BongkarSusunInputBarangJadiPartial bibj
                    INNER JOIN dbo.BarangjadiPartial bjp
                      ON bjp.NoBJPartial = bibj.NoBJPartial
                    GROUP BY bibj.NoBongkarSusun, bjp.NoBJ
                  ) bsbp
                    ON bsbp.NoBongkarSusun = ibj.NoBongkarSusun
                   AND bsbp.NoBJ = ibj.NoBJ
                  WHERE ibj.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(b.Pcs, 0))
                  FROM dbo.BongkarSusunOutputBarangjadi obj
                  INNER JOIN dbo.Barangjadi b ON b.NoBJ = obj.NoBJ
                  WHERE obj.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'barangDagang' THEN
            CASE
              WHEN EXISTS (
                SELECT b.IdBarangDagang FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
                INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = ibd.NoBarangDagang
                WHERE ibd.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBarangDagang FROM dbo.BongkarSusunOutputBarangDagang obd
                INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = obd.NoBarangDagang
                WHERE obd.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT b.IdBarangDagang FROM dbo.BongkarSusunOutputBarangDagang obd
                INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = obd.NoBarangDagang
                WHERE obd.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBarangDagang FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
                INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = ibd.NoBarangDagang
                WHERE ibd.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(
                    -- Qty input = qty partial yang tertaut ke transaksi ini;
                    -- label utuh sekali pakai penuh = sisa qty label.
                    COALESCE(
                      bsbp.UsedPartialQty,
                      CASE
                        WHEN b.IsPartial = 1 THEN
                          CASE
                            WHEN ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0) < 0 THEN 0
                            ELSE ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0)
                          END
                        ELSE ISNULL(b.Qty, 0)
                      END
                    )
                  )
                  FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
                  INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = ibd.NoBarangDagang
                  LEFT JOIN (
                    SELECT NoBarangDagang, SUM(ISNULL(Qty, 0)) AS TotalPartialQty
                    FROM dbo.BarangDagangPartial
                    GROUP BY NoBarangDagang
                  ) bp ON bp.NoBarangDagang = b.NoBarangDagang
                  LEFT JOIN (
                    SELECT
                      bibd.NoBongkarSusun,
                      bdp.NoBarangDagang,
                      SUM(ISNULL(bdp.Qty, 0)) AS UsedPartialQty
                    FROM dbo.BongkarSusunInputBarangDagangPartial bibd
                    INNER JOIN dbo.BarangDagangPartial bdp
                      ON bdp.NoBarangDagangPartial = bibd.NoBarangDagangPartial
                    GROUP BY bibd.NoBongkarSusun, bdp.NoBarangDagang
                  ) bsbp
                    ON bsbp.NoBongkarSusun = ibd.NoBongkarSusun
                   AND bsbp.NoBarangDagang = ibd.NoBarangDagang
                  WHERE ibd.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(b.Qty, 0))
                  FROM dbo.BongkarSusunOutputBarangDagang obd
                  INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = obd.NoBarangDagang
                  WHERE obd.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'bonggolan' THEN
            CASE
              WHEN EXISTS (
                SELECT b.IdBonggolan FROM dbo.BongkarSusunInputBonggolan ibg
                INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = ibg.NoBonggolan
                WHERE ibg.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBonggolan FROM dbo.BongkarSusunOutputBonggolan obg
                INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = obg.NoBonggolan
                WHERE obg.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT b.IdBonggolan FROM dbo.BongkarSusunOutputBonggolan obg
                INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = obg.NoBonggolan
                WHERE obg.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT b.IdBonggolan FROM dbo.BongkarSusunInputBonggolan ibg
                INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = ibg.NoBonggolan
                WHERE ibg.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  SELECT SUM(ISNULL(b.Berat, 0))
                  FROM dbo.BongkarSusunInputBonggolan ibg
                  INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = ibg.NoBonggolan
                  WHERE ibg.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(b.Berat, 0))
                  FROM dbo.BongkarSusunOutputBonggolan obg
                  INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = obg.NoBonggolan
                  WHERE obg.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          WHEN cat.category = 'reject' THEN
            CASE
              WHEN EXISTS (
                SELECT r.IdReject FROM dbo.BongkarSusunInputReject ir
                INNER JOIN dbo.RejectV2 r ON r.NoReject = ir.NoReject
                WHERE ir.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT r.IdReject FROM dbo.BongkarSusunOutputReject orj
                INNER JOIN dbo.RejectV2 r ON r.NoReject = orj.NoReject
                WHERE orj.NoBongkarSusun = h.NoBongkarSusun
              ) OR EXISTS (
                SELECT r.IdReject FROM dbo.BongkarSusunOutputReject orj
                INNER JOIN dbo.RejectV2 r ON r.NoReject = orj.NoReject
                WHERE orj.NoBongkarSusun = h.NoBongkarSusun
                EXCEPT
                SELECT r.IdReject FROM dbo.BongkarSusunInputReject ir
                INNER JOIN dbo.RejectV2 r ON r.NoReject = ir.NoReject
                WHERE ir.NoBongkarSusun = h.NoBongkarSusun
              ) THEN CAST(0 AS bit)
              WHEN ABS(
                ISNULL((
                  -- Berat terpakai = berat partial yang tertaut ke transaksi ini,
                  -- atau sisa berat label (kalau label utuh dipakai penuh).
                  SELECT SUM(
                    CASE
                      WHEN bsrp.UsedPartialBerat IS NOT NULL THEN bsrp.UsedPartialBerat
                      WHEN ISNULL(r.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0) < 0 THEN 0
                      ELSE ISNULL(r.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0)
                    END
                  )
                  FROM dbo.BongkarSusunInputReject ir
                  INNER JOIN dbo.RejectV2 r ON r.NoReject = ir.NoReject
                  LEFT JOIN (
                    SELECT NoReject, SUM(ISNULL(Berat, 0)) AS TotalPartialBerat
                    FROM dbo.RejectV2Partial
                    GROUP BY NoReject
                  ) rp ON rp.NoReject = r.NoReject
                  LEFT JOIN (
                    SELECT
                      bip.NoBongkarSusun,
                      rpp.NoReject,
                      SUM(ISNULL(rpp.Berat, 0)) AS UsedPartialBerat
                    FROM dbo.BongkarSusunInputRejectPartial bip
                    INNER JOIN dbo.RejectV2Partial rpp
                      ON rpp.NoRejectPartial = bip.NoRejectPartial
                    GROUP BY bip.NoBongkarSusun, rpp.NoReject
                  ) bsrp
                    ON bsrp.NoBongkarSusun = ir.NoBongkarSusun
                   AND bsrp.NoReject = ir.NoReject
                  WHERE ir.NoBongkarSusun = h.NoBongkarSusun
                ), 0) -
                ISNULL((
                  SELECT SUM(ISNULL(r.Berat, 0))
                  FROM dbo.BongkarSusunOutputReject orj
                  INNER JOIN dbo.RejectV2 r ON r.NoReject = orj.NoReject
                  WHERE orj.NoBongkarSusun = h.NoBongkarSusun
                ), 0)
              ) < 0.001 THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END
          ELSE CAST(0 AS bit)
        END AS balance
      ) bal
      ${whereClause}
      ORDER BY h.NoBongkarSusun DESC
      OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
    `);

  return { data: dataRes.recordset, total };
};

// â”€â”€â”€ GET detail satu transaksi

exports.getDetail = async (noBongkarSusun) => {
  const pool = await poolPromise;

  const headerRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        h.NoBongkarSusun,
        h.Tanggal,
        h.IdUsername,
        u.Username,
        h.Note
      FROM dbo.BongkarSusun_h
      h
      LEFT JOIN dbo.MstUsername u
        ON u.IdUsername = h.IdUsername
      WHERE NoBongkarSusun = @NoBongkarSusun
    `);

  if (!headerRes.recordset.length) {
    const e = new Error(`NoBongkarSusun ${noBongkarSusun} tidak ditemukan`);
    e.statusCode = 404;
    throw e;
  }

  // inputs â€” bahanBaku
  const inputsBahanBakuDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      WITH PartialAgg AS (
        SELECT
          NoBahanBaku,
          NoPallet,
          NoSak,
          SUM(ISNULL(Berat, 0)) AS PartialBerat
        FROM dbo.BahanBakuPartial
        GROUP BY NoBahanBaku, NoPallet, NoSak
      )
      SELECT
        ib.NoBahanBaku       AS noBahanBaku,
        ib.NoPallet          AS noPallet,
        'bahanBaku'          AS category,
        ph.IdJenisPlastik    AS idJenis,
        jp.Jenis             AS namaJenis,
        ph.IdWarehouse       AS idWarehouse,
        w.NamaWarehouse      AS namaWarehouse,
        ph.Keterangan        AS keterangan,
        ph.IdStatus          AS idStatus,
        CASE
          WHEN ph.IdStatus = 1 THEN 'PASS'
          WHEN ph.IdStatus = 0 THEN 'HOLD'
          ELSE ''
        END                  AS statusText,
        ph.Moisture          AS moisture,
        ph.MeltingIndex      AS meltingIndex,
        ph.Elasticity        AS elasticity,
        ph.Tenggelam         AS tenggelam,
        ph.Density           AS density,
        ph.Density2          AS density2,
        ph.Density3          AS density3,
        ISNULL(CAST(ph.HasBeenPrinted AS int), 0) AS hasBeenPrinted,
        ph.Blok              AS blok,
        ph.IdLokasi          AS idLokasi,
        d.NoSak              AS noSak,
        CASE
          WHEN d.IsPartial = 1 THEN
            CASE
              WHEN ISNULL(d.Berat, 0) - ISNULL(pa.PartialBerat, 0) < 0 THEN 0
              ELSE ISNULL(d.Berat, 0) - ISNULL(pa.PartialBerat, 0)
            END
          ELSE ISNULL(d.Berat, 0)
        END                  AS beratSak
      FROM dbo.BongkarSusunInputBahanBaku ib
      INNER JOIN dbo.BahanBakuPallet_h ph
        ON ph.NoBahanBaku = ib.NoBahanBaku
       AND ph.NoPallet = ib.NoPallet
      LEFT JOIN dbo.MstJenisPlastik jp
        ON jp.IdJenisPlastik = ph.IdJenisPlastik
      LEFT JOIN dbo.MstWarehouse w
        ON w.IdWarehouse = ph.IdWarehouse
      INNER JOIN dbo.BahanBaku_d d
        ON d.NoBahanBaku = ib.NoBahanBaku
       AND d.NoPallet = ib.NoPallet
       AND d.NoSak = ib.NoSak
      LEFT JOIN PartialAgg pa
        ON pa.NoBahanBaku = d.NoBahanBaku
       AND pa.NoPallet = d.NoPallet
       AND pa.NoSak = d.NoSak
      WHERE ib.NoBongkarSusun = @NoBongkarSusun
      ORDER BY ib.NoBahanBaku, ib.NoPallet, d.NoSak
    `);

  // inputs â€” washing
  const inputsWashingDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bi.NoWashing          AS labelCode,
        'washing'             AS category,
        h.IdJenisPlastik      AS idJenis,
        mw.Nama               AS namaJenis,
        bi.NoSak              AS noSak,
        d.Berat               AS beratSak
      FROM BongkarSusunInputWashing bi
      INNER JOIN Washing_h  h  ON h.NoWashing   = bi.NoWashing
      INNER JOIN MstWashing mw ON mw.IdWashing  = h.IdJenisPlastik
      INNER JOIN Washing_d  d  ON d.NoWashing   = bi.NoWashing
                               AND d.NoSak      = bi.NoSak
      WHERE bi.NoBongkarSusun = @NoBongkarSusun
      ORDER BY bi.NoWashing, bi.NoSak
    `);

  // inputs â€” bonggolan
  const inputsBonggolanRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bi.NoBonggolan        AS labelCode,
        'bonggolan'           AS category,
        b.IdBonggolan         AS idJenis,
        mb.NamaBonggolan      AS namaJenis,
        b.Berat               AS totalBerat
      FROM BongkarSusunInputBonggolan bi
      INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = bi.NoBonggolan
      INNER JOIN dbo.MstBonggolan mb ON mb.IdBonggolan = b.IdBonggolan
      WHERE bi.NoBongkarSusun = @NoBongkarSusun
    `);

  // outputs â€” washing
  const inputsBrokerDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bi.NoBroker           AS labelCode,
        'broker'              AS category,
        h.IdJenisPlastik      AS idJenis,
        mb.Nama               AS namaJenis,
        bi.NoSak              AS noSak,
        d.Berat               AS beratSak
      FROM BongkarSusunInputBroker bi
      INNER JOIN dbo.Broker_h h ON h.NoBroker = bi.NoBroker
      INNER JOIN dbo.MstBroker mb ON mb.IdBroker = h.IdJenisPlastik
      INNER JOIN dbo.Broker_d d
        ON d.NoBroker = bi.NoBroker
       AND d.NoSak = bi.NoSak
      WHERE bi.NoBongkarSusun = @NoBongkarSusun
      ORDER BY bi.NoBroker, bi.NoSak
    `);

  // inputs â€” mixer
  const inputsMixerDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        im.NoMixer            AS labelCode,
        'mixer'               AS category,
        h.IdMixer             AS idJenis,
        mx.Jenis              AS namaJenis,
        im.NoSak              AS noSak,
        CASE
          WHEN bsmp.UsedPartialBerat IS NOT NULL
            THEN bsmp.UsedPartialBerat
          WHEN d.IsPartial = 1 THEN
            CASE
              WHEN ISNULL(d.Berat, 0) - ISNULL(mp.TotalPartial, 0) < 0
                THEN 0
              ELSE ISNULL(d.Berat, 0) - ISNULL(mp.TotalPartial, 0)
            END
          ELSE ISNULL(d.Berat, 0)
        END AS beratSak
      FROM BongkarSusunInputMixer im
      INNER JOIN dbo.Mixer_h h ON h.NoMixer = im.NoMixer
      INNER JOIN dbo.MstMixer mx ON mx.IdMixer = h.IdMixer
      INNER JOIN dbo.Mixer_d d
        ON d.NoMixer = im.NoMixer
       AND d.NoSak = im.NoSak
      LEFT JOIN (
        SELECT NoMixer, NoSak, SUM(ISNULL(Berat, 0)) AS TotalPartial
        FROM dbo.MixerPartial
        GROUP BY NoMixer, NoSak
      ) mp ON mp.NoMixer = d.NoMixer AND mp.NoSak = d.NoSak
      LEFT JOIN (
        SELECT
          bip.NoBongkarSusun,
          mp.NoMixer,
          mp.NoSak,
          SUM(ISNULL(mp.Berat, 0)) AS UsedPartialBerat
        FROM dbo.BongkarSusunInputMixerPartial bip
        INNER JOIN dbo.MixerPartial mp
          ON mp.NoMixerPartial = bip.NoMixerPartial
        GROUP BY bip.NoBongkarSusun, mp.NoMixer, mp.NoSak
      ) bsmp
        ON bsmp.NoBongkarSusun = im.NoBongkarSusun
       AND bsmp.NoMixer = im.NoMixer
       AND bsmp.NoSak = im.NoSak
      WHERE im.NoBongkarSusun = @NoBongkarSusun
      ORDER BY im.NoMixer, im.NoSak
    `);

  // inputs â€” crusher
  const inputsCrusherRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ic.NoCrusher          AS labelCode,
        'crusher'             AS category,
        c.IdCrusher           AS idJenis,
        mc.NamaCrusher        AS namaJenis,
        c.Berat               AS totalBerat
      FROM BongkarSusunInputCrusher ic
      INNER JOIN dbo.Crusher c ON c.NoCrusher = ic.NoCrusher
      INNER JOIN dbo.MstCrusher mc ON mc.IdCrusher = c.IdCrusher
      WHERE ic.NoBongkarSusun = @NoBongkarSusun
    `);

  // inputs â€” gilingan
  const inputsGilinganRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ig.NoGilingan         AS labelCode,
        'gilingan'            AS category,
        g.IdGilingan          AS idJenis,
        mg.NamaGilingan       AS namaJenis,
        CASE
          WHEN g.IsPartial = 1 THEN
            CASE
              WHEN ISNULL(g.Berat, 0) - ISNULL(gp.TotalPartial, 0) < 0
                THEN 0
              ELSE ISNULL(g.Berat, 0) - ISNULL(gp.TotalPartial, 0)
            END
          ELSE ISNULL(g.Berat, 0)
        END AS totalBerat
      FROM BongkarSusunInputGilingan ig
      INNER JOIN dbo.Gilingan g ON g.NoGilingan = ig.NoGilingan
      INNER JOIN dbo.MstGilingan mg ON mg.IdGilingan = g.IdGilingan
      LEFT JOIN (
        SELECT NoGilingan, SUM(ISNULL(Berat, 0)) AS TotalPartial
        FROM dbo.GilinganPartial
        GROUP BY NoGilingan
      ) gp ON gp.NoGilingan = g.NoGilingan
      WHERE ig.NoBongkarSusun = @NoBongkarSusun
    `);

  // inputs â€” reject
  // Berat yang ditampilkan = berat yang benar-benar terpakai siklus ini.
  // Kalau baris input punya baris di BongkarSusunInputRejectPartial, beratnya
  // = SUM(RejectV2Partial.Berat) milik baris itu (label dipakai sebagian).
  // Tanpa baris link (label utuh sekali pakai penuh) = sisa berat label.
  const inputsRejectRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ir.NoReject           AS labelCode,
        'reject'              AS category,
        r.IdReject            AS idJenis,
        mr.NamaReject         AS namaJenis,
        r.DateCreate,
        -- Berat asli label sebelum dipecah, supaya client bisa menampilkan
        -- "20,29 / 27,29 kg" (dipakai / total) seperti barangJadi menampilkan
        -- "9 / 15 pcs".
        ISNULL(r.Berat, 0) AS totalBeratLabel,
        CASE
          WHEN bsrp.UsedPartialBerat IS NOT NULL THEN bsrp.UsedPartialBerat
          WHEN ISNULL(r.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0) < 0
            THEN 0
          ELSE ISNULL(r.Berat, 0) - ISNULL(rp.TotalPartialBerat, 0)
        END AS totalBerat,
        ISNULL(rp.TotalPartialBerat, 0) AS totalPartialBerat,
        -- Tanda input ini hasil konsumsi label yang SUDAH pernah dipecah
        -- atau yang hanya dipakai sebagian. Baris link di
        -- BongkarSusunInputRejectPartial dibuat create handler hanya untuk
        -- kasus itu; label utuh yang sekali pakai penuh tidak punya baris
        -- link (pola yang sama dengan barangJadi / furnitureWip / mixer).
        CAST(CASE WHEN bsrp.NoRejectPartial IS NOT NULL THEN 1 ELSE 0 END AS bit) AS isPartial,
        bsrp.NoRejectPartial AS noPartial,
        ISNULL(CAST(r.HasBeenPrinted AS int), 0) AS hasBeenPrinted
      FROM dbo.BongkarSusunInputReject ir
      INNER JOIN dbo.RejectV2 r ON r.NoReject = ir.NoReject
      LEFT JOIN dbo.MstReject mr ON mr.IdReject = r.IdReject
      LEFT JOIN (
        SELECT NoReject, SUM(ISNULL(Berat, 0)) AS TotalPartialBerat
        FROM dbo.RejectV2Partial
        GROUP BY NoReject
      ) rp ON rp.NoReject = r.NoReject
      LEFT JOIN (
        SELECT
          bip.NoBongkarSusun,
          rpp.NoReject,
          MIN(rpp.NoRejectPartial)      AS NoRejectPartial,
          SUM(ISNULL(rpp.Berat, 0))     AS UsedPartialBerat
        FROM dbo.BongkarSusunInputRejectPartial bip
        INNER JOIN dbo.RejectV2Partial rpp
          ON rpp.NoRejectPartial = bip.NoRejectPartial
        GROUP BY bip.NoBongkarSusun, rpp.NoReject
      ) bsrp
        ON bsrp.NoBongkarSusun = ir.NoBongkarSusun
       AND bsrp.NoReject = ir.NoReject
      WHERE ir.NoBongkarSusun = @NoBongkarSusun
    `);

  // inputs â€” furnitureWip
  const inputsFurnitureWipRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ifw.NoFurnitureWIP    AS labelCode,
        'furnitureWip'        AS category,
        f.IdFurnitureWIP      AS idJenis,
        cw.Nama               AS namaJenis,
        CASE
          WHEN f.IsPartial = 1 THEN
            CASE
              WHEN bsfp.UsedPartialPcs IS NOT NULL
                THEN bsfp.UsedPartialPcs
              WHEN ISNULL(f.Pcs, 0) - ISNULL(fp.TotalPartialPcs, 0) < 0
                THEN 0
              ELSE ISNULL(f.Pcs, 0) - ISNULL(fp.TotalPartialPcs, 0)
            END
          ELSE ISNULL(f.Pcs, 0)
        END AS pcs
      FROM dbo.BongkarSusunInputFurnitureWIP ifw
      INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ifw.NoFurnitureWIP
      INNER JOIN dbo.MstCabinetWIP cw ON cw.IdCabinetWIP = f.IdFurnitureWIP
      LEFT JOIN (
        SELECT NoFurnitureWIP, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
        FROM dbo.FurnitureWIPPartial
        GROUP BY NoFurnitureWIP
      ) fp ON fp.NoFurnitureWIP = f.NoFurnitureWIP
      LEFT JOIN (
        SELECT
          bip.NoBongkarSusun,
          fwp.NoFurnitureWIP,
          SUM(ISNULL(fwp.Pcs, 0)) AS UsedPartialPcs
        FROM dbo.BongkarSusunInputFurnitureWIPPartial bip
        INNER JOIN dbo.FurnitureWIPPartial fwp
          ON fwp.NoFurnitureWIPPartial = bip.NoFurnitureWIPPartial
        GROUP BY bip.NoBongkarSusun, fwp.NoFurnitureWIP
      ) bsfp
        ON bsfp.NoBongkarSusun = ifw.NoBongkarSusun
       AND bsfp.NoFurnitureWIP = ifw.NoFurnitureWIP
      WHERE ifw.NoBongkarSusun = @NoBongkarSusun
    `);

  const inputsBarangJadiRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ibj.NoBJ              AS labelCode,
        'barangJadi'          AS category,
        b.IdBJ                AS idJenis,
        mbj.NamaBJ            AS namaJenis,
        -- Pcs yang benar-benar terpakai siklus ini. Sumbernya = pcs di baris
        -- BarangJadiPartial yang tertaut ke NoBongkarSusun ini lewat
        -- dbo.BongkarSusunInputBarangJadiPartial (pola yang sama dengan
        -- furnitureWip yang memakai BongkarSusunInputFurnitureWIPPartial).
        --
        -- PENTING: fallback "Pcs - SUM(partial)" hanya untuk baris input yang
        -- TIDAK punya baris link, yaitu label utuh yang sekali pakai penuh.
        -- Jangan dipakai untuk baris parsial: create sudah menambahkan baris
        -- BarangJadiPartial berisi pcs yang dipakai, jadi Pcs - SUM(partial)
        -- akan menghasilkan 0 dan pcs-nya hilang.
        COALESCE(
          bsbp.UsedPartialPcs,
          CASE
            WHEN b.IsPartial = 1 THEN
              CASE
                WHEN ISNULL(b.Pcs, 0) - ISNULL(bp.TotalPartialPcs, 0) < 0
                  THEN 0
                ELSE ISNULL(b.Pcs, 0) - ISNULL(bp.TotalPartialPcs, 0)
              END
            ELSE ISNULL(b.Pcs, 0)
          END
        ) AS pcs,
        ISNULL(b.Berat, 0)    AS berat,
        -- Tanda input ini hasil konsumsi label yang SUDAH pernah dipecah.
        -- Baris link di BongkarSusunInputBarangJadiPartial dibuat create
        -- handler hanya untuk kasus itu; label utuh yang sekali pakai penuh
        -- tidak punya baris link.
        CAST(CASE WHEN bsbp.NoBJPartial IS NOT NULL THEN 1 ELSE 0 END AS bit) AS isPartial,
        bsbp.NoBJPartial      AS noPartial,
        -- Pcs asli label, supaya client bisa menampilkan "9 / 15 pcs".
        ISNULL(b.Pcs, 0)      AS totalPcs
      FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} ibj
      INNER JOIN dbo.BarangJadi b ON b.NoBJ = ibj.NoBJ
      INNER JOIN dbo.MstBarangJadi mbj ON mbj.IdBJ = b.IdBJ
      LEFT JOIN (
        SELECT NoBJ, SUM(ISNULL(Pcs, 0)) AS TotalPartialPcs
        FROM dbo.BarangJadiPartial
        GROUP BY NoBJ
      ) bp ON bp.NoBJ = b.NoBJ
      LEFT JOIN (
        SELECT
bibj.NoBongkarSusun,
          bjp.NoBJ,
          MIN(bjp.NoBJPartial)         AS NoBJPartial,
          SUM(ISNULL(bjp.Pcs, 0))      AS UsedPartialPcs
        FROM dbo.BongkarSusunInputBarangJadiPartial bibj
        INNER JOIN dbo.BarangjadiPartial bjp
          ON bjp.NoBJPartial = bibj.NoBJPartial
        GROUP BY bibj.NoBongkarSusun, bjp.NoBJ
      ) bsbp
        ON bsbp.NoBongkarSusun = ibj.NoBongkarSusun
       AND bsbp.NoBJ = ibj.NoBJ
      WHERE ibj.NoBongkarSusun = @NoBongkarSusun
    `);

  const inputsBarangDagangRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ibd.NoBarangDagang    AS labelCode,
        'barangDagang'        AS category,
        b.IdBarangDagang      AS idJenis,
        md.NamaBarangDagang   AS namaJenis,
        -- Qty yang benar-benar terpakai siklus ini: qty di baris
        -- BarangDagangPartial yang tertaut lewat BongkarSusunInputBarangDagangPartial.
        -- Fallback "Qty - SUM(partial)" hanya untuk label utuh sekali pakai
        -- penuh (tanpa baris link).
        COALESCE(
          bsbp.UsedPartialQty,
          CASE
            WHEN b.IsPartial = 1 THEN
              CASE
                WHEN ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0) < 0 THEN 0
                ELSE ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0)
              END
            ELSE ISNULL(b.Qty, 0)
          END
        ) AS pcs,
        CAST(0 AS float)      AS berat,
        CAST(CASE WHEN bsbp.NoBarangDagangPartial IS NOT NULL THEN 1 ELSE 0 END AS bit) AS isPartial,
        bsbp.NoBarangDagangPartial AS noPartial,
        ISNULL(b.Qty, 0)      AS totalPcs
      FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} ibd
      INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = ibd.NoBarangDagang
      LEFT JOIN dbo.MstBarangDagang md ON md.IdBarangDagang = b.IdBarangDagang
      LEFT JOIN (
        SELECT NoBarangDagang, SUM(ISNULL(Qty, 0)) AS TotalPartialQty
        FROM dbo.BarangDagangPartial
        GROUP BY NoBarangDagang
      ) bp ON bp.NoBarangDagang = b.NoBarangDagang
      LEFT JOIN (
        SELECT
          bibd.NoBongkarSusun,
          bdp.NoBarangDagang,
          MIN(bdp.NoBarangDagangPartial) AS NoBarangDagangPartial,
          SUM(ISNULL(bdp.Qty, 0))        AS UsedPartialQty
        FROM dbo.BongkarSusunInputBarangDagangPartial bibd
        INNER JOIN dbo.BarangDagangPartial bdp
          ON bdp.NoBarangDagangPartial = bibd.NoBarangDagangPartial
        GROUP BY bibd.NoBongkarSusun, bdp.NoBarangDagang
      ) bsbp
        ON bsbp.NoBongkarSusun = ibd.NoBongkarSusun
       AND bsbp.NoBarangDagang = ibd.NoBarangDagang
      WHERE ibd.NoBongkarSusun = @NoBongkarSusun
    `);

  const outputsBarangDagangRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        obd.NoBarangDagang    AS labelCode,
        'barangDagang'        AS category,
        b.IdBarangDagang      AS idJenis,
        md.NamaBarangDagang   AS namaJenis,
        ISNULL(b.Qty, 0)      AS pcs,
        CAST(0 AS float)      AS berat,
        ISNULL(CAST(b.HasBeenPrinted AS int), 0) AS printCount
      FROM dbo.BongkarSusunOutputBarangDagang obd
      INNER JOIN dbo.BarangDagang b ON b.NoBarangDagang = obd.NoBarangDagang
      LEFT JOIN dbo.MstBarangDagang md ON md.IdBarangDagang = b.IdBarangDagang
      WHERE obd.NoBongkarSusun = @NoBongkarSusun
    `);

  const outputsWashingDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bo.NoWashing          AS labelCode,
        'washing'             AS category,
        h.IdJenisPlastik      AS idJenis,
        mw.Nama               AS namaJenis,
        bo.NoSak              AS noSak,
        d.Berat               AS beratSak,
        ISNULL(CAST(h.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputWashing bo
      INNER JOIN Washing_h  h  ON h.NoWashing   = bo.NoWashing
      INNER JOIN MstWashing mw ON mw.IdWashing  = h.IdJenisPlastik
      INNER JOIN Washing_d  d  ON d.NoWashing   = bo.NoWashing
                               AND d.NoSak      = bo.NoSak
      WHERE bo.NoBongkarSusun = @NoBongkarSusun
      ORDER BY bo.NoWashing, bo.NoSak
    `);

  const outputsBahanBakuDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ob.NoBahanBaku       AS noBahanBaku,
        ob.NoPallet          AS noPallet,
        'bahanBaku'          AS category,
        ph.IdJenisPlastik    AS idJenis,
        jp.Jenis             AS namaJenis,
        ph.IdWarehouse       AS idWarehouse,
        w.NamaWarehouse      AS namaWarehouse,
        ph.Keterangan        AS keterangan,
        ph.IdStatus          AS idStatus,
        CASE
          WHEN ph.IdStatus = 1 THEN 'PASS'
          WHEN ph.IdStatus = 0 THEN 'HOLD'
          ELSE ''
        END                  AS statusText,
        ph.Moisture          AS moisture,
        ph.MeltingIndex      AS meltingIndex,
        ph.Elasticity        AS elasticity,
        ph.Tenggelam         AS tenggelam,
        ph.Density           AS density,
        ph.Density2          AS density2,
        ph.Density3          AS density3,
        ISNULL(CAST(ph.HasBeenPrinted AS int), 0) AS hasBeenPrinted,
        ph.Blok              AS blok,
        ph.IdLokasi          AS idLokasi,
        ISNULL(d.NoSak, ob.NoSak) AS noSak,
        ISNULL(d.Berat, 0)   AS beratSak
      FROM dbo.BongkarSusunOutputBahanBaku ob
      LEFT JOIN dbo.BahanBakuPallet_h ph
        ON ph.NoBahanBaku = ob.NoBahanBaku
       AND ph.NoPallet = ob.NoPallet
      LEFT JOIN dbo.MstJenisPlastik jp
        ON jp.IdJenisPlastik = ph.IdJenisPlastik
      LEFT JOIN dbo.MstWarehouse w
        ON w.IdWarehouse = ph.IdWarehouse
      LEFT JOIN dbo.BahanBaku_d d
        ON d.NoBahanBaku = ob.NoBahanBaku
       AND d.NoPallet = ob.NoPallet
       AND d.NoSak = ob.NoSak
      WHERE ob.NoBongkarSusun = @NoBongkarSusun
      ORDER BY ob.NoBahanBaku, ob.NoPallet, ob.NoSak
    `);

  // outputs â€” bonggolan
  const outputsBonggolanRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bo.NoBonggolan        AS labelCode,
        'bonggolan'           AS category,
        b.IdBonggolan         AS idJenis,
        mb.NamaBonggolan      AS namaJenis,
        b.Berat               AS totalBerat,
        ISNULL(CAST(b.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputBonggolan bo
      INNER JOIN dbo.Bonggolan b ON b.NoBonggolan = bo.NoBonggolan
      INNER JOIN dbo.MstBonggolan mb ON mb.IdBonggolan = b.IdBonggolan
      WHERE bo.NoBongkarSusun = @NoBongkarSusun
    `);

  // outputs â€” crusher
  const outputsCrusherRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        oc.NoCrusher          AS labelCode,
        'crusher'             AS category,
        c.IdCrusher           AS idJenis,
        mc.NamaCrusher        AS namaJenis,
        c.Berat               AS totalBerat,
        ISNULL(CAST(c.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputCrusher oc
      INNER JOIN dbo.Crusher c ON c.NoCrusher = oc.NoCrusher
      INNER JOIN dbo.MstCrusher mc ON mc.IdCrusher = c.IdCrusher
      WHERE oc.NoBongkarSusun = @NoBongkarSusun
    `);

  // outputs â€” gilingan
  const outputsGilinganRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        og.NoGilingan         AS labelCode,
        'gilingan'            AS category,
        g.IdGilingan          AS idJenis,
        mg.NamaGilingan       AS namaJenis,
        ISNULL(g.Berat, 0) AS totalBerat,
        ISNULL(CAST(g.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputGilingan og
      INNER JOIN dbo.Gilingan g ON g.NoGilingan = og.NoGilingan
      INNER JOIN dbo.MstGilingan mg ON mg.IdGilingan = g.IdGilingan
      WHERE og.NoBongkarSusun = @NoBongkarSusun
    `);

  // outputs â€” reject
  const outputsRejectRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        orj.NoReject          AS labelCode,
        'reject'             AS category,
        r.IdReject           AS idJenis,
        mr.NamaReject        AS namaJenis,
        ISNULL(r.Berat, 0) AS totalBerat,
        ISNULL(CAST(r.HasBeenPrinted AS int), 0) AS printCount
      FROM dbo.BongkarSusunOutputReject orj
      INNER JOIN dbo.RejectV2 r ON r.NoReject = orj.NoReject
      LEFT JOIN dbo.MstReject mr ON mr.IdReject = r.IdReject
      WHERE orj.NoBongkarSusun = @NoBongkarSusun
    `);

  // outputs â€” furnitureWip
  const outputsFurnitureWipRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        ofw.NoFurnitureWIP    AS labelCode,
        'furnitureWip'        AS category,
        f.IdFurnitureWIP      AS idJenis,
        cw.Nama               AS namaJenis,
        ISNULL(f.Pcs, 0) AS pcs,
        ISNULL(CAST(f.HasBeenPrinted AS int), 0) AS printCount
      FROM dbo.BongkarSusunOutputFurnitureWIP ofw
      INNER JOIN dbo.FurnitureWIP f ON f.NoFurnitureWIP = ofw.NoFurnitureWIP
      INNER JOIN dbo.MstCabinetWIP cw ON cw.IdCabinetWIP = f.IdFurnitureWIP
      WHERE ofw.NoBongkarSusun = @NoBongkarSusun
    `);

  const outputsBarangJadiRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        obj.NoBJ              AS labelCode,
        'barangJadi'          AS category,
        b.IdBJ                AS idJenis,
        mbj.NamaBJ            AS namaJenis,
        ISNULL(b.Pcs, 0)      AS pcs,
        ISNULL(b.Berat, 0)    AS berat,
        ISNULL(CAST(b.HasBeenPrinted AS int), 0) AS printCount
      FROM dbo.BongkarSusunOutputBarangjadi obj
      INNER JOIN dbo.BarangJadi b ON b.NoBJ = obj.NoBJ
      INNER JOIN dbo.MstBarangJadi mbj ON mbj.IdBJ = b.IdBJ
      WHERE obj.NoBongkarSusun = @NoBongkarSusun
    `);

  const outputsBrokerDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        bo.NoBroker           AS labelCode,
        'broker'              AS category,
        h.IdJenisPlastik      AS idJenis,
        mb.Nama               AS namaJenis,
        bo.NoSak              AS noSak,
        d.Berat               AS beratSak,
        ISNULL(CAST(h.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputBroker bo
      INNER JOIN dbo.Broker_h h ON h.NoBroker = bo.NoBroker
      INNER JOIN dbo.MstBroker mb ON mb.IdBroker = h.IdJenisPlastik
      INNER JOIN dbo.Broker_d d
        ON d.NoBroker = bo.NoBroker
       AND d.NoSak = bo.NoSak
      WHERE bo.NoBongkarSusun = @NoBongkarSusun
      ORDER BY bo.NoBroker, bo.NoSak
    `);

  // outputs â€” mixer
  const outputsMixerDetailRes = await pool
    .request()
    .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun).query(`
      SELECT
        om.NoMixer            AS labelCode,
        'mixer'               AS category,
        h.IdMixer             AS idJenis,
        mx.Jenis              AS namaJenis,
        om.NoSak              AS noSak,
        ISNULL(d.Berat, 0) AS beratSak,
        ISNULL(CAST(h.HasBeenPrinted AS int), 0) AS printCount
      FROM BongkarSusunOutputMixer om
      INNER JOIN dbo.Mixer_h h ON h.NoMixer = om.NoMixer
      INNER JOIN dbo.MstMixer mx ON mx.IdMixer = h.IdMixer
      INNER JOIN dbo.Mixer_d d
        ON d.NoMixer = om.NoMixer
       AND d.NoSak = om.NoSak
      WHERE om.NoBongkarSusun = @NoBongkarSusun
      ORDER BY om.NoMixer, om.NoSak
    `);

  const groupBahanBakuRows = (rows) => {
    const grouped = new Map();

    for (const row of rows) {
      const key = `${row.noBahanBaku}-${row.noPallet}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          labelCode: key,
          category: row.category,
          noBahanBaku: row.noBahanBaku,
          noPallet: row.noPallet,
          idJenis: row.idJenis,
          namaJenis: row.namaJenis,
          idWarehouse: row.idWarehouse,
          namaWarehouse: row.namaWarehouse,
          keterangan: row.keterangan,
          idStatus: row.idStatus,
          statusText: row.statusText,
          moisture: row.moisture,
          meltingIndex: row.meltingIndex,
          elasticity: row.elasticity,
          tenggelam: row.tenggelam,
          density: row.density,
          density2: row.density2,
          density3: row.density3,
          hasBeenPrinted: row.hasBeenPrinted,
          printCount: row.hasBeenPrinted ?? 0,
          blok: row.blok,
          idLokasi: row.idLokasi,
          jumlahSak: 0,
          totalBerat: 0,
          saks: [],
        });
      }

      const item = grouped.get(key);
      item.saks.push({
        noSak: row.noSak,
        berat: row.beratSak,
      });
      item.jumlahSak += 1;
      item.totalBerat += Number(row.beratSak || 0);
    }

    return Array.from(grouped.values());
  };

  const groupBrokerRows = (rows) => {
    const grouped = new Map();

    for (const row of rows) {
      const key = row.labelCode;
      if (!grouped.has(key)) {
        grouped.set(key, {
          labelCode: row.labelCode,
          category: row.category,
          idJenis: row.idJenis,
          namaJenis: row.namaJenis,
          printCount: row.printCount ?? 0,
          jumlahSak: 0,
          totalBerat: 0,
          saks: [],
        });
      }

      const item = grouped.get(key);
      item.saks.push({
        noSak: row.noSak,
        berat: row.beratSak,
      });
      item.jumlahSak += 1;
      item.totalBerat += Number(row.beratSak || 0);
    }

    return Array.from(grouped.values());
  };

  const inputsBahanBakuRes = groupBahanBakuRows(
    inputsBahanBakuDetailRes.recordset || [],
  );
  const inputsBrokerRes = groupBrokerRows(
    inputsBrokerDetailRes.recordset || [],
  );
  const inputsWashingRes = groupBrokerRows(
    inputsWashingDetailRes.recordset || [],
  );
  const inputsMixerRes = groupBrokerRows(inputsMixerDetailRes.recordset || []);
  const outputsWashingRes = groupBrokerRows(
    outputsWashingDetailRes.recordset || [],
  );
  const outputsBahanBakuRes = groupBahanBakuRows(
    outputsBahanBakuDetailRes.recordset || [],
  );
  const outputsBrokerRes = groupBrokerRows(
    outputsBrokerDetailRes.recordset || [],
  );
  const outputsMixerRes = groupBrokerRows(
    outputsMixerDetailRes.recordset || [],
  );

  return {
    header: headerRes.recordset[0],
    inputs: [
      ...inputsBahanBakuRes,
      ...inputsWashingRes,
      ...inputsBonggolanRes.recordset,
      ...inputsBrokerRes,
      ...inputsMixerRes,
      ...inputsCrusherRes.recordset,
      ...inputsGilinganRes.recordset,
      ...inputsFurnitureWipRes.recordset,
      ...inputsBarangJadiRes.recordset,
      ...inputsBarangDagangRes.recordset,
      ...inputsRejectRes.recordset,
    ],
    outputs: [
      ...outputsBahanBakuRes,
      ...outputsWashingRes,
      ...outputsBonggolanRes.recordset,
      ...outputsBrokerRes,
      ...outputsMixerRes,
      ...outputsCrusherRes.recordset,
      ...outputsGilinganRes.recordset,
      ...outputsFurnitureWipRes.recordset,
      ...outputsBarangJadiRes.recordset,
      ...outputsBarangDagangRes.recordset,
      ...outputsRejectRes.recordset,
    ],
  };
};

// create handlers
const createWashingHandler = require("./handlers/create-washing.handler");
const createBahanBakuHandler = require("./handlers/create-bahan-baku.handler");
const createBrokerHandler = require("./handlers/create-broker.handler");
const createCrusherHandler = require("./handlers/create-crusher.handler");
const createGilinganHandler = require("./handlers/create-gilingan.handler");
const createFurnitureWipHandler = require("./handlers/create-furniture-wip.handler");
const createBarangJadiHandler = require("./handlers/create-barang-jadi.handler");
const createBonggolanHandler = require("./handlers/create-bonggolan.handler");
const createMixerHandler = require("./handlers/create-mixer.handler");
const createRejectHandler = require("./handlers/create-reject.handler");
const createBarangDagangHandler = require("./handlers/create-barang-dagang.handler");
exports.deleteBongkarSusun = async (noBongkarSusun, ctx) => {
  const { actorId, requestId } = ctx;
  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    // Cek header exist + lock
    const headerRes = await new sql.Request(tx).input(
      "NoBongkarSusun",
      sql.VarChar(50),
      noBongkarSusun,
    ).query(`
        SELECT NoBongkarSusun FROM dbo.BongkarSusun_h WITH (UPDLOCK, HOLDLOCK)
        WHERE NoBongkarSusun = @NoBongkarSusun
      `);

    if (!headerRes.recordset.length) {
      const e = new Error(`NoBongkarSusun ${noBongkarSusun} tidak ditemukan`);
      e.statusCode = 404;
      throw e;
    }

    // Guard output label: kategori yang output-nya tidak bisa dihapus
    // (washing / crusher / bahan baku) menolak delete. Barang jadi, furniture
    // WIP & mixer dikecualikan — ketiganya punya jalur delete sendiri yang
    // menghapus label output, mengosongkan DateUsage input, dan mengembalikan
    // baris partial milik transaksi ini (lihat blok delete masing-masing).
    const outputGuard = await new sql.Request(tx).input(
      "NoBongkarSusun",
      sql.VarChar(50),
      noBongkarSusun,
    ).query(`
        SELECT CASE WHEN
          EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputWashing      WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
          OR EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputBroker    WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
          OR EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputCrusher   WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
          OR EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputGilingan  WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
          OR EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputBonggolan  WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
          OR EXISTS (SELECT 1 FROM dbo.BongkarSusunOutputBahanBaku  WITH (NOLOCK) WHERE NoBongkarSusun = @NoBongkarSusun)
        THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS HasOutput;
      `);

    const hasOutput = outputGuard.recordset?.[0]?.HasOutput === true;
    if (hasOutput) {
      throw conflict(
        "Tidak bisa hapus: transaksi ini sudah menerbitkan label/output",
      );
    }

    // Kembalikan DateUsage input washing ke NULL
    const inputsWashingRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT DISTINCT NoWashing FROM dbo.BongkarSusunInputWashing WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsWashingRes.recordset.length > 0) {
      const inputCodesJson = JSON.stringify(
        inputsWashingRes.recordset.map((r) => ({ code: r.NoWashing })),
      );
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inputCodesJson,
      ).query(`
          UPDATE dbo.Washing_d SET DateUsage = NULL
          WHERE NoWashing IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputWashing WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Handle output & input gilingan
    const outputsGilinganRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoGilingan FROM dbo.BongkarSusunOutputGilingan WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsGilinganRes.recordset.length > 0) {
      const outputGilinganCodes = outputsGilinganRes.recordset.map(
        (r) => r.NoGilingan,
      );
      const outGilinganJson = JSON.stringify(
        outputGilinganCodes.map((c) => ({ code: c })),
      );

      const usedGilingan = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outGilinganJson,
      ).query(`
          SELECT TOP 1 NoGilingan FROM dbo.Gilingan
          WHERE NoGilingan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedGilingan.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output gilingan sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputGilingan WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outGilinganJson,
      ).query(`
          DELETE FROM dbo.Gilingan
          WHERE NoGilingan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    // Handle output & input bonggolan
    const outputsBonggolanRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBonggolan FROM dbo.BongkarSusunOutputBonggolan WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsBonggolanRes.recordset.length > 0) {
      const outputBonggolanCodes = outputsBonggolanRes.recordset.map(
        (r) => r.NoBonggolan,
      );
      const outBonggolanJson = JSON.stringify(
        outputBonggolanCodes.map((c) => ({ code: c })),
      );

      const usedBonggolan = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBonggolanJson,
      ).query(`
          SELECT TOP 1 NoBonggolan FROM dbo.Bonggolan
          WHERE NoBonggolan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedBonggolan.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output bonggolan sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputBonggolan WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBonggolanJson,
      ).query(`
          DELETE FROM dbo.Bonggolan
          WHERE NoBonggolan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    // Kembalikan DateUsage input bonggolan ke NULL
    const inputsBonggolanRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBonggolan FROM dbo.BongkarSusunInputBonggolan WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsBonggolanRes.recordset.length > 0) {
      const inBonggolanJson = JSON.stringify(
        inputsBonggolanRes.recordset.map((r) => ({ code: r.NoBonggolan })),
      );
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inBonggolanJson,
      ).query(`
          UPDATE dbo.Bonggolan SET DateUsage = NULL
          WHERE NoBonggolan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBonggolan WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    const inputsGilinganRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoGilingan FROM dbo.BongkarSusunInputGilingan WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsGilinganRes.recordset.length > 0) {
      const inGilinganJson = JSON.stringify(
        inputsGilinganRes.recordset.map((r) => ({ code: r.NoGilingan })),
      );
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inGilinganJson,
      ).query(`
          UPDATE dbo.Gilingan SET DateUsage = NULL
          WHERE NoGilingan IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputGilingan WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    const outputsMixerRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT DISTINCT NoMixer FROM dbo.BongkarSusunOutputMixer WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsMixerRes.recordset.length > 0) {
      const outputMixerCodes = outputsMixerRes.recordset.map((r) => r.NoMixer);
      const outMixerJson = JSON.stringify(
        outputMixerCodes.map((c) => ({ code: c })),
      );

      const usedMixer = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outMixerJson,
      ).query(`
          SELECT TOP 1 NoMixer FROM dbo.Mixer_d
          WHERE NoMixer IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedMixer.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output mixer sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputMixer WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outMixerJson,
      ).query(`
          DELETE FROM dbo.Mixer_d
          WHERE NoMixer IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outMixerJson,
      ).query(`
          DELETE FROM dbo.Mixer_h
          WHERE NoMixer IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsMixerRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoMixer, NoSak FROM dbo.BongkarSusunInputMixer WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsMixerRes.recordset.length > 0) {
      const inMixerJson = JSON.stringify(
        inputsMixerRes.recordset.map((r) => ({
          noMixer: r.NoMixer,
          noSak: r.NoSak,
        })),
      );
      await new sql.Request(tx).input(
        "PairsJson",
        sql.NVarChar(sql.MAX),
        inMixerJson,
      ).query(`
          UPDATE d
          SET DateUsage = NULL
          FROM dbo.Mixer_d d
          INNER JOIN OPENJSON(@PairsJson)
          WITH (
            noMixer varchar(50) '$.noMixer',
            noSak int '$.noSak'
          ) j
            ON j.noMixer = d.NoMixer
           AND j.noSak = d.NoSak
        `);
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputMixer WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Kembalikan berat yang dicatat sebagai partial oleh transaksi ini.
    // BongkarSusunInputMixerPartial adalah backlink ke MixerPartial yang
    // dibuat create handler, jadi hanya baris milik bongkar-susun ini yang
    // terhapus — partial dari modul lain tetap utuh. Link dihapus duluan
    // supaya aman kalau ada FK ke MixerPartial.
    const linkMixerPartialRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoMixerPartial FROM dbo.BongkarSusunInputMixerPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
      );
    const mixerPartialCodes = linkMixerPartialRes.recordset.map(
      (r) => r.NoMixerPartial,
    );
    if (mixerPartialCodes.length > 0) {
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputMixerPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        JSON.stringify(mixerPartialCodes.map((c) => ({ code: c }))),
      ).query(`
          DELETE FROM dbo.MixerPartial
          WHERE NoMixerPartial IN (
            SELECT j.code FROM OPENJSON(@CodesJson)
            WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const outputsFurnitureWipRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoFurnitureWIP FROM dbo.BongkarSusunOutputFurnitureWIP WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsFurnitureWipRes.recordset.length > 0) {
      const outputFurnitureWipCodes = outputsFurnitureWipRes.recordset.map(
        (r) => r.NoFurnitureWIP,
      );
      const outFurnitureWipJson = JSON.stringify(
        outputFurnitureWipCodes.map((c) => ({ code: c })),
      );

      const usedFurnitureWip = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outFurnitureWipJson,
      ).query(`
          SELECT TOP 1 NoFurnitureWIP FROM dbo.FurnitureWIP
          WHERE NoFurnitureWIP IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedFurnitureWip.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output furnitureWip sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputFurnitureWIP WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outFurnitureWipJson,
      ).query(`
          DELETE FROM dbo.FurnitureWIP
          WHERE NoFurnitureWIP IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsFurnitureWipRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoFurnitureWIP FROM dbo.BongkarSusunInputFurnitureWIP WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsFurnitureWipRes.recordset.length > 0) {
      const inFurnitureWipJson = JSON.stringify(
        inputsFurnitureWipRes.recordset.map((r) => ({
          code: r.NoFurnitureWIP,
        })),
      );

      // Kembalikan pcs yang dicatat sebagai partial oleh transaksi ini.
      // BongkarSusunInputFurnitureWIPPartial adalah backlink ke
      // FurnitureWIPPartial yang dibuat create handler, jadi hanya baris
      // milik bongkar-susun ini yang terhapus — partial dari modul lain
      // (penjualan/inject) tetap utuh dan sisa pcs parent tetap benar.
      // Link dihapus duluan supaya aman kalau ada FK ke FurnitureWIPPartial.
      const linkFurnitureWipPartialRes = await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `SELECT NoFurnitureWIPPartial FROM dbo.BongkarSusunInputFurnitureWIPPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
      const furnitureWipPartialCodes = linkFurnitureWipPartialRes.recordset.map(
        (r) => r.NoFurnitureWIPPartial,
      );
      if (furnitureWipPartialCodes.length > 0) {
        await new sql.Request(tx)
          .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
          .query(
            `DELETE FROM dbo.BongkarSusunInputFurnitureWIPPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
          );

        await new sql.Request(tx).input(
          "CodesJson",
          sql.NVarChar(sql.MAX),
          JSON.stringify(
            furnitureWipPartialCodes.map((c) => ({ code: c })),
          ),
        ).query(`
            DELETE FROM dbo.FurnitureWIPPartial
            WHERE NoFurnitureWIPPartial IN (
              SELECT j.code FROM OPENJSON(@CodesJson)
              WITH (code varchar(50) '$.code') AS j
            )
          `);
      }

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inFurnitureWipJson,
      ).query(`
          UPDATE dbo.FurnitureWIP SET DateUsage = NULL
          WHERE NoFurnitureWIP IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      // IsPartial diturunkan ke 0 kalau tidak ada partial lain tersisa
      // untuk label itu, supaya label tidak dilaporkan "sudah pernah
      // dipecah" padahal sudah utuh lagi — konvensi sama dgn hapus barangJadi.
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inFurnitureWipJson,
      ).query(`
          UPDATE f
          SET f.IsPartial = CAST(CASE
                WHEN EXISTS (
                  SELECT 1 FROM dbo.FurnitureWIPPartial fp
                  WHERE fp.NoFurnitureWIP = f.NoFurnitureWIP
                ) THEN 1 ELSE 0 END AS bit)
          FROM dbo.FurnitureWIP f
          WHERE f.NoFurnitureWIP IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputFurnitureWIP WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    const outputsBarangJadiRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBJ FROM dbo.BongkarSusunOutputBarangjadi WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsBarangJadiRes.recordset.length > 0) {
      const outputBarangJadiCodes = outputsBarangJadiRes.recordset.map(
        (r) => r.NoBJ,
      );
      const outBarangJadiJson = JSON.stringify(
        outputBarangJadiCodes.map((c) => ({ code: c })),
      );

      const usedBarangJadi = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBarangJadiJson,
      ).query(`
          SELECT TOP 1 NoBJ FROM dbo.BarangJadi
          WHERE NoBJ IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedBarangJadi.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output barangJadi sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputBarangjadi WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBarangJadiJson,
      ).query(`
          DELETE FROM dbo.BarangJadi
          WHERE NoBJ IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsBarangJadiRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBJ FROM ${BS_INPUT_BARANG_JADI_LABELS_SQL} x WHERE x.NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsBarangJadiRes.recordset.length > 0) {
      // Kembalikan pcs yang dicatat sebagai partial oleh transaksi ini.
      // Baris di dbo.BongkarSusunInputBarangJadiPartial adalah backlink ke
      // BarangJadiPartial yang dibuat create handler, jadi hanya baris milik
      // bongkar-susun ini yang terhapus — partial dari penjualan/retur-v3
      // (yang tidak tercatat di sini) tetap utuh dan sisa pcs parent tetap
      // benar.
      //
// Kumpulkan kode partial milik transaksi ini DULU, sebelum baris link
      // dihapus: ada FK BongkarSusunInputBarangjadiPartial.NoBJPartial ->
      // BarangJadiPartial.NoBJPartial (NO ACTION), jadi baris link wajib dihapus
      // lebih dulu. Karena tabel input tidak lagi menyimpan NoPartial, kode
      // partialnya harus disalin ke memori sebelum link dibuang.
      const linkPartialsRes = await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `SELECT NoBJPartial FROM dbo.BongkarSusunInputBarangjadiPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
      const linkPartials = (linkPartialsRes.recordset || []).map(
        (r) => r.NoBJPartial,
      );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBarangjadiPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      if (linkPartials.length > 0) {
        const partialJson = JSON.stringify(linkPartials.map((c) => ({ code: c })));
        await new sql.Request(tx)
          .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
          .input("CodesJson", sql.NVarChar(sql.MAX), partialJson)
          .query(`
            DELETE FROM dbo.BarangJadiPartial
            WHERE NoBJPartial IN (
              SELECT j.code FROM OPENJSON(@CodesJson)
              WITH (code varchar(50) '$.code') AS j
            )
          `);
      }

      // Sisakan lagi label yang sebelumnya dipecah: tanpa partial di atas,
      // Pcs parent = sisa sebenarnya lagi. IsPartial diturunkan ke 0 kalau
      // tidak ada partial lain tersisa untuk label itu, supaya label tidak
      // dilaporkan "sudah pernah dipecah" padahal sudah utuh lagi.
      const inBarangJadiJson = JSON.stringify(
        inputsBarangJadiRes.recordset.map((r) => ({ code: r.NoBJ })),
      );
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inBarangJadiJson,
      ).query(`
          UPDATE dbo.BarangJadi SET DateUsage = NULL
          WHERE NoBJ IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inBarangJadiJson,
      ).query(`
          UPDATE b
          SET b.IsPartial = CAST(CASE
                WHEN EXISTS (
                  SELECT 1 FROM dbo.BarangJadiPartial bp
                  WHERE bp.NoBJ = b.NoBJ
                ) THEN 1 ELSE 0 END AS bit)
          FROM dbo.BarangJadi b
          WHERE b.NoBJ IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBarangJadi WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Handle output & input barangDagang
    const outputsBarangDagangRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBarangDagang FROM dbo.BongkarSusunOutputBarangDagang WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsBarangDagangRes.recordset.length > 0) {
      const outBarangDagangJson = JSON.stringify(
        outputsBarangDagangRes.recordset.map((r) => ({ code: r.NoBarangDagang })),
      );

      const usedBarangDagang = await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), outBarangDagangJson)
        .query(`
          SELECT TOP 1 b.NoBarangDagang
          FROM dbo.BarangDagang b
          WHERE b.NoBarangDagang IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND (
            b.DateUsage IS NOT NULL
            OR EXISTS (SELECT 1 FROM dbo.BarangDagangPartial bp WHERE bp.NoBarangDagang = b.NoBarangDagang)
            OR EXISTS (SELECT 1 FROM dbo.BongkarSusunInputBarangDagang x WHERE x.NoBarangDagang = b.NoBarangDagang)
          )
        `);
      if (usedBarangDagang.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output barangDagang sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputBarangDagang WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), outBarangDagangJson)
        .query(`
          DELETE FROM dbo.BarangDagang
          WHERE NoBarangDagang IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsBarangDagangRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBarangDagang FROM ${BS_INPUT_BARANG_DAGANG_LABELS_SQL} x WHERE x.NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsBarangDagangRes.recordset.length > 0) {
      // Kode partial milik transaksi ini disalin ke memori DULU sebelum baris
      // link dihapus (urutan delete sama dengan barangJadi / reject).
      const linkPartialsRes = await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `SELECT NoBarangDagangPartial FROM dbo.BongkarSusunInputBarangDagangPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
      const linkPartials = (linkPartialsRes.recordset || []).map(
        (r) => r.NoBarangDagangPartial,
      );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBarangDagangPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      if (linkPartials.length > 0) {
        await new sql.Request(tx)
          .input(
            "CodesJson",
            sql.NVarChar(sql.MAX),
            JSON.stringify(linkPartials.map((c) => ({ code: c }))),
          )
          .query(`
            DELETE FROM dbo.BarangDagangPartial
            WHERE NoBarangDagangPartial IN (
              SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
            )
          `);
      }

      // Label input dikembalikan ke "belum terpakai"; IsPartial diturunkan lagi
      // bila tidak ada partial lain tersisa.
      const inBarangDagangJson = JSON.stringify(
        inputsBarangDagangRes.recordset.map((r) => ({ code: r.NoBarangDagang })),
      );
      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), inBarangDagangJson)
        .query(`
          UPDATE dbo.BarangDagang SET DateUsage = NULL
          WHERE NoBarangDagang IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), inBarangDagangJson)
        .query(`
          UPDATE b
          SET b.IsPartial = CAST(CASE
                WHEN EXISTS (
                  SELECT 1 FROM dbo.BarangDagangPartial bp
                  WHERE bp.NoBarangDagang = b.NoBarangDagang
                ) THEN 1 ELSE 0 END AS bit)
          FROM dbo.BarangDagang b
          WHERE b.NoBarangDagang IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBarangDagang WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Handle output & input broker
    const outputsBrokerRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBroker FROM dbo.BongkarSusunOutputBroker WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsBrokerRes.recordset.length > 0) {
      const outputBrokerCodes = outputsBrokerRes.recordset.map(
        (r) => r.NoBroker,
      );
      const outBrokerJson = JSON.stringify(
        outputBrokerCodes.map((c) => ({ code: c })),
      );

      const usedBroker = await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBrokerJson,
      ).query(`
          SELECT TOP 1 NoBroker FROM dbo.Broker_d
          WHERE NoBroker IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NOT NULL
        `);
      if (usedBroker.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output broker sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputBroker WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBrokerJson,
      ).query(`
          DELETE FROM dbo.Broker_d
          WHERE NoBroker IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        outBrokerJson,
      ).query(`
          DELETE FROM dbo.Broker_h
          WHERE NoBroker IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsBrokerRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoBroker FROM dbo.BongkarSusunInputBroker WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsBrokerRes.recordset.length > 0) {
      const inBrokerJson = JSON.stringify(
        inputsBrokerRes.recordset.map((r) => ({ code: r.NoBroker })),
      );
      await new sql.Request(tx).input(
        "CodesJson",
        sql.NVarChar(sql.MAX),
        inBrokerJson,
      ).query(`
          UPDATE dbo.Broker_d SET DateUsage = NULL
          WHERE NoBroker IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputBroker WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Handle output & input reject.
    // Label output reject dibuat sendiri oleh transaksi ini (prefix BF. baru,
    // DateUsage NULL, tanpa partial), jadi boleh dihapus — kecuali sudah
    // dipakai proses lain (sudah DateUsage / sudah dipecah / sudah jadi
    // input bongkar-susun lain).
    const outputsRejectRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoReject FROM dbo.BongkarSusunOutputReject WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (outputsRejectRes.recordset.length > 0) {
      const outRejectJson = JSON.stringify(
        outputsRejectRes.recordset.map((r) => ({ code: r.NoReject })),
      );

      const usedReject = await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), outRejectJson)
        .query(`
          SELECT TOP 1 r.NoReject
          FROM dbo.RejectV2 r
          WHERE r.NoReject IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
          AND (
            r.DateUsage IS NOT NULL
            OR EXISTS (SELECT 1 FROM dbo.RejectV2Partial rp WHERE rp.NoReject = r.NoReject)
            OR EXISTS (SELECT 1 FROM dbo.BongkarSusunInputReject x WHERE x.NoReject = r.NoReject)
          )
        `);
      if (usedReject.recordset.length > 0)
        throw conflict(
          "Tidak bisa hapus: label output reject sudah digunakan di proses lain",
        );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunOutputReject WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), outRejectJson)
        .query(`
          DELETE FROM dbo.RejectV2
          WHERE NoReject IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);
    }

    const inputsRejectRes = await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT NoReject FROM dbo.BongkarSusunInputReject WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    if (inputsRejectRes.recordset.length > 0) {
      // Kembalikan berat yang dicatat sebagai partial oleh transaksi ini.
      // Kode partial disalin ke memori dulu sebelum baris link dihapus
      // (pola sama dgn barangJadi / furnitureWIP / mixer).
      const linkPartialsRes = await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `SELECT NoRejectPartial FROM dbo.BongkarSusunInputRejectPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
      const linkPartials = (linkPartialsRes.recordset || []).map(
        (r) => r.NoRejectPartial,
      );

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputRejectPartial WHERE NoBongkarSusun = @NoBongkarSusun`,
        );

      if (linkPartials.length > 0) {
        await new sql.Request(tx)
          .input(
            "CodesJson",
            sql.NVarChar(sql.MAX),
            JSON.stringify(linkPartials.map((c) => ({ code: c }))),
          )
          .query(`
            DELETE FROM dbo.RejectV2Partial
            WHERE NoRejectPartial IN (
              SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
            )
          `);
      }

      // Label input dikembalikan ke status "belum terpakai". IsPartial
      // diturunkan ulang supaya label yang tadinya sudah utuh lagi tidak
      // tetap dilaporkan "pernah dipecah".
      const inRejectJson = JSON.stringify(
        inputsRejectRes.recordset.map((r) => ({ code: r.NoReject })),
      );
      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), inRejectJson)
        .query(`
          UPDATE dbo.RejectV2 SET DateUsage = NULL
          WHERE NoReject IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("CodesJson", sql.NVarChar(sql.MAX), inRejectJson)
        .query(`
          UPDATE r
          SET r.IsPartial = CAST(CASE
                WHEN EXISTS (
                  SELECT 1 FROM dbo.RejectV2Partial rp
                  WHERE rp.NoReject = r.NoReject
                ) THEN 1 ELSE 0 END AS bit)
          FROM dbo.RejectV2 r
          WHERE r.NoReject IN (
            SELECT j.code FROM OPENJSON(@CodesJson) WITH (code varchar(50) '$.code') AS j
          )
        `);

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .query(
          `DELETE FROM dbo.BongkarSusunInputReject WHERE NoBongkarSusun = @NoBongkarSusun`,
        );
    }

    // Hapus header
    await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .query(
        `DELETE FROM dbo.BongkarSusun_h WHERE NoBongkarSusun = @NoBongkarSusun`,
      );

    await tx.commit();

    return { success: true, noBongkarSusun, audit: { actorId, requestId } };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    if (e.number === 547) {
      e.statusCode = 409;
      e.message = "Gagal hapus karena constraint referensi (FK).";
    }
    throw e;
  }
};

exports.createBongkarSusunByCategory = async (category, payload, ctx) => {
  const method = CREATE_METHOD_BY_CATEGORY[category];
  if (!method || typeof exports[method] !== "function") {
    const e = new Error(`Kategori ${category} belum didukung`);
    e.statusCode = 400;
    throw e;
  }
  return exports[method](payload, ctx);
};



function getSatuan(kategori) {
  const key = String(kategori || "").trim().toUpperCase();
  if (key === "FURNITUREWIP" || key === "BARANGJADI" || key === "BARANGDAGANG") return "Pcs";
  return "Kg";
}

function toNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function normalizeRow(row) {
  const nama = String(row.Nama || "").trim();
  const kategori = String(row.Kategori || "").trim().toUpperCase();
  const satuan = getSatuan(kategori);

  const jmlInput = toNumber(row.JmlInput);
  const jmlOutput = toNumber(row.JmlOutput);
  const nilaiInput = toNumber(row.NilaiInput);
  const nilaiOutput = toNumber(row.NilaiOutput);
  const jumlahSakInput = toNumber(row.JumlahSakInput);
  const jumlahSakOutput = toNumber(row.JumlahSakOutput);

  return {
    NoBongkarSusun: row.NoBongkarSusun,
    Tanggal: row.Tanggal ? formatYMD(row.Tanggal) : null,
    ItemID: row.ItemID,
    Nama: nama,
    Kategori: kategori,

    JmlInput: jmlInput,
    JmlOutput: jmlOutput,
    NilaiInput: nilaiInput,
    NilaiOutput: nilaiOutput,
    JumlahSakInput: jumlahSakInput,
    JumlahSakOutput: jumlahSakOutput,

    JenisInput: jmlInput > 0 || nilaiInput > 0 ? nama : "",
    JenisOutput: jmlOutput > 0 || nilaiOutput > 0 ? nama : "",
    JumlahInput: nilaiInput,
    JumlahOutput: nilaiOutput,
    Satuan: satuan,
  };
}

function getReportQuery() {
  return `
;WITH DataLabel AS
(
    /* =========================
       BAHAN BAKU INPUT
    ========================= */
    SELECT
        A.NoBongkarSusun,
        'INPUT' AS Tipe,
        'BAHANBAKU' AS Kategori,
        ISNULL(E.IdJenisPlastik, 0) AS ItemID,
        F.Nama,
        CONCAT('BB|', A.NoBahanBaku, '|', A.NoPallet, '|', A.NoSak) AS LabelKey,
        CONCAT('BB|', A.NoBahanBaku, '|', A.NoPallet, '|', A.NoSak) AS SakKey,
        ISNULL(D.Berat, 0) AS Nilai
    FROM BongkarSusunInputBahanBaku A
    LEFT JOIN BahanBaku_d D 
        ON D.NoBahanBaku = A.NoBahanBaku 
       AND D.NoPallet = A.NoPallet 
       AND D.NoSak = A.NoSak
    LEFT JOIN BahanBakuPallet_h E 
        ON E.NoBahanBaku = A.NoBahanBaku 
       AND E.NoPallet = A.NoPallet
    LEFT JOIN MstBahanBaku F 
        ON F.IdBB = E.IdJenisPlastik

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'BAHANBAKU',
        ISNULL(E.IdJenisPlastik, 0),
        F.Nama,
        CONCAT('BB|', A.NoBahanBaku, '|', A.NoPallet, '|', A.NoSak),
        CONCAT('BB|', A.NoBahanBaku, '|', A.NoPallet, '|', A.NoSak),
        ISNULL(D.Berat, 0)
    FROM BongkarSusunOutputBahanBaku A
    LEFT JOIN BahanBaku_d D 
        ON D.NoBahanBaku = A.NoBahanBaku 
       AND D.NoPallet = A.NoPallet 
       AND D.NoSak = A.NoSak
    LEFT JOIN BahanBakuPallet_h E 
        ON E.NoBahanBaku = A.NoBahanBaku 
       AND E.NoPallet = A.NoPallet
    LEFT JOIN MstBahanBaku F 
        ON F.IdBB = E.IdJenisPlastik


    /* =========================
       WASHING
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'WASHING',
        ISNULL(D.IdJenisPlastik, 0),
        E.Nama,
        CONCAT('W|', A.NoWashing, '|', A.NoSak),
        CONCAT('W|', A.NoWashing, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunInputWashing A
    LEFT JOIN Washing_d C 
        ON C.NoWashing = A.NoWashing 
       AND C.NoSak = A.NoSak
    LEFT JOIN Washing_h D 
        ON D.NoWashing = A.NoWashing
    LEFT JOIN MstWashing E 
        ON E.IdWashing = D.IdJenisPlastik

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'WASHING',
        ISNULL(D.IdJenisPlastik, 0),
        E.Nama,
        CONCAT('W|', A.NoWashing, '|', A.NoSak),
        CONCAT('W|', A.NoWashing, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunOutputWashing A
    LEFT JOIN Washing_d C 
        ON C.NoWashing = A.NoWashing 
       AND C.NoSak = A.NoSak
    LEFT JOIN Washing_h D 
        ON D.NoWashing = A.NoWashing
    LEFT JOIN MstWashing E 
        ON E.IdWashing = D.IdJenisPlastik


    /* =========================
       BROKER
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BROKER',
        ISNULL(D.IdJenisPlastik, 0),
        E.Nama,
        CONCAT('BR|', A.NoBroker, '|', A.NoSak),
        CONCAT('BR|', A.NoBroker, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunInputBroker A
    LEFT JOIN Broker_d C 
        ON C.NoBroker = A.NoBroker 
       AND C.NoSak = A.NoSak
    LEFT JOIN Broker_h D 
        ON D.NoBroker = A.NoBroker
    LEFT JOIN MstBroker E 
        ON E.IdBroker = D.IdJenisPlastik

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'BROKER',
        ISNULL(D.IdJenisPlastik, 0),
        E.Nama,
        CONCAT('BR|', A.NoBroker, '|', A.NoSak),
        CONCAT('BR|', A.NoBroker, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunOutputBroker A
    LEFT JOIN Broker_d C 
        ON C.NoBroker = A.NoBroker 
       AND C.NoSak = A.NoSak
    LEFT JOIN Broker_h D 
        ON D.NoBroker = A.NoBroker
    LEFT JOIN MstBroker E 
        ON E.IdBroker = D.IdJenisPlastik


    /* =========================
       MIXER INPUT NORMAL
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'MIXER',
        ISNULL(D.IdMixer, 0),
        E.Jenis AS Nama,
        CONCAT('MX|', A.NoMixer, '|', A.NoSak),
        CONCAT('MX|', A.NoMixer, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunInputMixer A
    LEFT JOIN Mixer_d C 
        ON C.NoMixer = A.NoMixer 
       AND C.NoSak = A.NoSak
    LEFT JOIN Mixer_h D 
        ON D.NoMixer = A.NoMixer
    LEFT JOIN MstMixer E 
        ON E.IdMixer = D.IdMixer

    UNION ALL

    SELECT
        C.NoBongkarSusun,
        'INPUT',
        'MIXER',
        ISNULL(F.IdMixer, 0),
        G.Jenis AS Nama,
        CONCAT('MXP|', A.NoMixerPartial),
        CONCAT('MX|', A.NoMixer, '|', A.NoSak),
        ISNULL(A.Berat, 0)
    FROM MixerPartial A
    INNER JOIN BongkarSusunInputMixerPartial C 
        ON C.NoMixerPartial = A.NoMixerPartial
    INNER JOIN Mixer_h F 
        ON F.NoMixer = A.NoMixer
    INNER JOIN MstMixer G 
        ON G.IdMixer = F.IdMixer

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'MIXER',
        ISNULL(D.IdMixer, 0),
        E.Jenis AS Nama,
        CONCAT('MX|', A.NoMixer, '|', A.NoSak),
        CONCAT('MX|', A.NoMixer, '|', A.NoSak),
        ISNULL(C.Berat, 0)
    FROM BongkarSusunOutputMixer A
    LEFT JOIN Mixer_d C 
        ON C.NoMixer = A.NoMixer 
       AND C.NoSak = A.NoSak
    LEFT JOIN Mixer_h D 
        ON D.NoMixer = A.NoMixer
    LEFT JOIN MstMixer E 
        ON E.IdMixer = D.IdMixer


    /* =========================
       BONGGOLAN
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BONGGOLAN',
        ISNULL(B.IdBonggolan, 0),
        C.NamaBonggolan AS Nama,
        CONCAT('BGN|', A.NoBonggolan),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunInputBonggolan A
    LEFT JOIN Bonggolan B 
        ON B.NoBonggolan = A.NoBonggolan
    LEFT JOIN MstBonggolan C 
        ON C.IdBonggolan = B.IdBonggolan

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'BONGGOLAN',
        ISNULL(B.IdBonggolan, 0),
        C.NamaBonggolan AS Nama,
        CONCAT('BGN|', A.NoBonggolan),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunOutputBonggolan A
    LEFT JOIN Bonggolan B 
        ON B.NoBonggolan = A.NoBonggolan
    LEFT JOIN MstBonggolan C 
        ON C.IdBonggolan = B.IdBonggolan


    /* =========================
       CRUSHER
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'CRUSHER',
        ISNULL(B.IdCrusher, 0),
        C.NamaCrusher AS Nama,
        CONCAT('CR|', A.NoCrusher),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunInputCrusher A
    LEFT JOIN Crusher B 
        ON B.NoCrusher = A.NoCrusher
    LEFT JOIN MstCrusher C 
        ON C.IdCrusher = B.IdCrusher

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'CRUSHER',
        ISNULL(B.IdCrusher, 0),
        C.NamaCrusher AS Nama,
        CONCAT('CR|', A.NoCrusher),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunOutputCrusher A
    LEFT JOIN Crusher B 
        ON B.NoCrusher = A.NoCrusher
    LEFT JOIN MstCrusher C 
        ON C.IdCrusher = B.IdCrusher


    /* =========================
       GILINGAN
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'GILINGAN',
        ISNULL(B.IdGilingan, 0),
        C.NamaGilingan AS Nama,
        CONCAT('GL|', A.NoGilingan),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunInputGilingan A
    LEFT JOIN Gilingan B 
        ON B.NoGilingan = A.NoGilingan
    LEFT JOIN MstGilingan C 
        ON C.IdGilingan = B.IdGilingan

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'GILINGAN',
        ISNULL(B.IdGilingan, 0),
        C.NamaGilingan AS Nama,
        CONCAT('GL|', A.NoGilingan),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunOutputGilingan A
    LEFT JOIN Gilingan B 
        ON B.NoGilingan = A.NoGilingan
    LEFT JOIN MstGilingan C 
        ON C.IdGilingan = B.IdGilingan


    /* =========================
       REJECT
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'REJECT',
        ISNULL(B.IdReject, 0),
        C.NamaReject AS Nama,
        CONCAT('RJ|', A.NoReject),
        NULL,
        COALESCE(
            -- Berat terpakai siklus ini = RejectV2Partial milik transaksi ini
            -- (label dipakai sebagian); tanpa baris link = sisa berat label.
            (
                SELECT SUM(ISNULL(rpp.Berat, 0))
                FROM dbo.BongkarSusunInputRejectPartial bip
                INNER JOIN dbo.RejectV2Partial rpp
                    ON rpp.NoRejectPartial = bip.NoRejectPartial
                WHERE bip.NoBongkarSusun = A.NoBongkarSusun
                  AND rpp.NoReject = A.NoReject
            ),
            CASE
                WHEN ISNULL(B.Berat, 0) - ISNULL(D.TotalPartialBerat, 0) < 0
                    THEN 0
                ELSE ISNULL(B.Berat, 0) - ISNULL(D.TotalPartialBerat, 0)
            END
        )
    FROM BongkarSusunInputReject A
    LEFT JOIN RejectV2 B
        ON B.NoReject = A.NoReject
    LEFT JOIN MstReject C
        ON C.IdReject = B.IdReject
    LEFT JOIN (
        SELECT NoReject, SUM(ISNULL(Berat, 0)) AS TotalPartialBerat
        FROM RejectV2Partial
        GROUP BY NoReject
    ) D
        ON D.NoReject = B.NoReject

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'REJECT',
        ISNULL(B.IdReject, 0),
        C.NamaReject AS Nama,
        CONCAT('RJ|', A.NoReject),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunOutputReject A
    LEFT JOIN RejectV2 B
        ON B.NoReject = A.NoReject
    LEFT JOIN MstReject C
        ON C.IdReject = B.IdReject


    /* =========================
       FURNITURE WIP
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'FURNITUREWIP',
        ISNULL(B.IDFurnitureWIP, 0),
        C.Nama,
        CONCAT('FWIP|', A.NoFurnitureWIP),
        NULL,
        ISNULL(B.Pcs, 0)
    FROM BongkarSusunInputFurnitureWIP A
    LEFT JOIN FurnitureWIP B 
        ON B.NoFurnitureWIP = A.NoFurnitureWIP
    LEFT JOIN MstCabinetWIP C 
        ON C.IdCabinetWIP = B.IDFurnitureWIP
    WHERE ISNULL(B.IsPartial, 0) <> 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'FURNITUREWIP',
        ISNULL(F.IDFurnitureWIP, 0),
        G.Nama,
        CONCAT('FWIPP|', A.NoFurnitureWIPPartial),
        NULL,
        ISNULL(E.Pcs, 0)
    FROM BongkarSusunInputFurnitureWIPPartial A
    INNER JOIN FurnitureWIPPartial E 
        ON E.NoFurnitureWIPPartial = A.NoFurnitureWIPPartial
    INNER JOIN FurnitureWIP F 
        ON F.NoFurnitureWIP = E.NoFurnitureWIP
    INNER JOIN MstCabinetWIP G 
        ON G.IdCabinetWIP = F.IDFurnitureWIP
    WHERE ISNULL(F.IsPartial, 0) = 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'FURNITUREWIP',
        ISNULL(B.IDFurnitureWIP, 0),
        C.Nama,
        CONCAT('FWIP|', A.NoFurnitureWIP),
        NULL,
        ISNULL(B.Pcs, 0)
    FROM BongkarSusunOutputFurnitureWIP A
    LEFT JOIN FurnitureWIP B 
        ON B.NoFurnitureWIP = A.NoFurnitureWIP
    LEFT JOIN MstCabinetWIP C 
        ON C.IdCabinetWIP = B.IDFurnitureWIP


    /* =========================
       BARANG JADI
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BARANGJADI',
        ISNULL(B.IdBJ, 0),
        C.NamaBJ AS Nama,
        CONCAT('BJ|', A.NoBJ),
        NULL,
        -- Label utuh: pcs terpakai = Pcs asli label. Baris input yang punya
        -- baris di BongkarSusunInputBarangJadiPartial punya block sendiri
        -- di bawah (pola yang sama dengan FURNITURE WIP).
        ISNULL(B.Pcs, 0)
    FROM BongkarSusunInputBarangJadi A
    LEFT JOIN BarangJadi B
        ON B.NoBJ = A.NoBJ
    LEFT JOIN MstBarangJadi C
        ON C.IdBJ = B.IdBJ
    WHERE ISNULL(B.IsPartial, 0) <> 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BARANGJADI',
        ISNULL(B.IdBJ, 0),
        C.NamaBJ AS Nama,
        CONCAT('BJ|', E.NoBJ),
        NULL,
        -- Label yang sudah pernah dipecah: pcs terpakai = pcs di baris
        -- BarangJadiPartial yang tertaut lewat tabel link.
        ISNULL(E.Pcs, 0)
    FROM BongkarSusunInputBarangJadiPartial A
    INNER JOIN BarangJadiPartial E
        ON E.NoBJPartial = A.NoBJPartial
    INNER JOIN BarangJadi B
        ON B.NoBJ = E.NoBJ
    INNER JOIN MstBarangJadi C
        ON C.IdBJ = B.IdBJ
    WHERE ISNULL(B.IsPartial, 0) = 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'BARANGJADI',
        ISNULL(B.IdBJ, 0),
        C.NamaBJ AS Nama,
        CONCAT('BJ|', A.NoBJ),
        NULL,
        ISNULL(B.Pcs, 0)
    FROM BongkarSusunOutputBarangJadi A
    LEFT JOIN BarangJadi B 
        ON B.NoBJ = A.NoBJ
    LEFT JOIN MstBarangJadi C 
        ON C.IdBJ = B.IdBJ

    UNION ALL

    /* =========================
       REJECT (label utuh)
    ========================= */
    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'REJECT',
        ISNULL(B.IdReject, 0),
        C.NamaReject AS Nama,
        CONCAT('RJ|', B.NoReject),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunInputReject A
    LEFT JOIN RejectV2 B 
        ON B.NoReject = A.NoReject
    LEFT JOIN MstReject C 
        ON C.IdReject = B.IdReject
    WHERE ISNULL(B.IsPartial, 0) <> 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'REJECT',
        ISNULL(F.IdReject, 0),
        G.NamaReject AS Nama,
        CONCAT('RJP|', E.NoRejectPartial),
        NULL,
        ISNULL(E.Berat, 0)
    FROM BongkarSusunInputRejectPartial A
    INNER JOIN RejectV2Partial E
        ON E.NoRejectPartial = A.NoRejectPartial
    INNER JOIN RejectV2 F
        ON F.NoReject = E.NoReject
    INNER JOIN MstReject G
        ON G.IdReject = F.IdReject
    WHERE ISNULL(F.IsPartial, 0) = 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'REJECT',
        ISNULL(B.IdReject, 0),
        C.NamaReject AS Nama,
        CONCAT('RJ|', B.NoReject),
        NULL,
        ISNULL(B.Berat, 0)
    FROM BongkarSusunOutputReject A
    LEFT JOIN RejectV2 B 
        ON B.NoReject = A.NoReject
    LEFT JOIN MstReject C 
        ON C.IdReject = B.IdReject

    /* =========================
       BARANG DAGANG
    ========================= */
    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BARANGDAGANG',
        ISNULL(B.IdBarangDagang, 0),
        C.NamaBarangDagang AS Nama,
        CONCAT('BD|', A.NoBarangDagang),
        NULL,
        ISNULL(B.Qty, 0)
    FROM BongkarSusunInputBarangDagang A
    LEFT JOIN BarangDagang B
        ON B.NoBarangDagang = A.NoBarangDagang
    LEFT JOIN MstBarangDagang C
        ON C.IdBarangDagang = B.IdBarangDagang
    WHERE ISNULL(B.IsPartial, 0) <> 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'INPUT',
        'BARANGDAGANG',
        ISNULL(B.IdBarangDagang, 0),
        C.NamaBarangDagang AS Nama,
        CONCAT('BD|', E.NoBarangDagang),
        NULL,
        ISNULL(E.Qty, 0)
    FROM BongkarSusunInputBarangDagangPartial A
    INNER JOIN BarangDagangPartial E
        ON E.NoBarangDagangPartial = A.NoBarangDagangPartial
    INNER JOIN BarangDagang B
        ON B.NoBarangDagang = E.NoBarangDagang
    LEFT JOIN MstBarangDagang C
        ON C.IdBarangDagang = B.IdBarangDagang
    WHERE ISNULL(B.IsPartial, 0) = 1

    UNION ALL

    SELECT
        A.NoBongkarSusun,
        'OUTPUT',
        'BARANGDAGANG',
        ISNULL(B.IdBarangDagang, 0),
        C.NamaBarangDagang AS Nama,
        CONCAT('BD|', A.NoBarangDagang),
        NULL,
        ISNULL(B.Qty, 0)
    FROM BongkarSusunOutputBarangDagang A
    LEFT JOIN BarangDagang B
        ON B.NoBarangDagang = A.NoBarangDagang
    LEFT JOIN MstBarangDagang C
        ON C.IdBarangDagang = B.IdBarangDagang
)

SELECT
    D.NoBongkarSusun,
    H.Tanggal,
    D.ItemID,
    D.Nama,
    D.Kategori,

    COUNT(DISTINCT CASE WHEN D.Tipe = 'INPUT'  THEN D.LabelKey END) AS JmlInput,
    COUNT(DISTINCT CASE WHEN D.Tipe = 'OUTPUT' THEN D.LabelKey END) AS JmlOutput,

    SUM(CASE WHEN D.Tipe = 'INPUT'  THEN D.Nilai ELSE 0 END) AS NilaiInput,
    SUM(CASE WHEN D.Tipe = 'OUTPUT' THEN D.Nilai ELSE 0 END) AS NilaiOutput,

    COUNT(DISTINCT CASE WHEN D.Tipe = 'INPUT'  THEN D.SakKey END) AS JumlahSakInput,
    COUNT(DISTINCT CASE WHEN D.Tipe = 'OUTPUT' THEN D.SakKey END) AS JumlahSakOutput

FROM DataLabel D
LEFT JOIN BongkarSusun_h H 
    ON H.NoBongkarSusun = D.NoBongkarSusun
WHERE H.Tanggal >= @StartDate
  AND H.Tanggal < DATEADD(DAY, 1, @EndDate)
GROUP BY
    D.NoBongkarSusun,
    H.Tanggal,
    D.ItemID,
    D.Nama,
    D.Kategori
ORDER BY
    H.Tanggal,
    D.NoBongkarSusun,
    D.Kategori,
    D.Nama;
  `;
}

exports.getLaporanBongkarSusun = async ({ startDate, endDate } = {}) => {
  const start = String(startDate || "").trim();
  const end = String(endDate || "").trim();

  if (!start) throw badReq("startDate wajib diisi");
  if (!end) throw badReq("endDate wajib diisi");

  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("StartDate", sql.Date, start)
    .input("EndDate", sql.Date, end)
    .query(getReportQuery());

  return (result.recordset || []).map(normalizeRow);
};

exports.getLaporanBongkarSusunHtml = async ({ startDate, endDate } = {}) => {
  const rows = await exports.getLaporanBongkarSusun({ startDate, endDate });
  return buildBongkarSusunReportHtml({ startDate, endDate, rows });
};

let browserPromise;

async function getBrowser() {
  if (!browserPromise) {
    const pptr = require("puppeteer");
    browserPromise = pptr.launch({
      headless: "shell",
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }
  return browserPromise;
}

process.on("SIGINT", async () => {
  if (browserPromise) { const b = await browserPromise; await b.close(); browserPromise = null; }
});
process.on("SIGTERM", async () => {
  if (browserPromise) { const b = await browserPromise; await b.close(); browserPromise = null; }
});

exports.getLaporanBongkarSusunPdf = async ({ startDate, endDate } = {}) => {
  const html = await exports.getLaporanBongkarSusunHtml({ startDate, endDate });

  const browser = await getBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1240, height: 877 });

  try {
    await page.goto("about:blank", { waitUntil: "domcontentloaded" });
    await page.evaluate((h) => { document.open(); document.write(h); document.close(); }, html);

    return await page.pdf({
      format: "A4",
      landscape: true,
      printBackground: true,
      margin: {
        top: "8mm",
        right: "8mm",
        bottom: "8mm",
        left: "8mm",
      },
    });
  } finally {
    await page.close();
  }
};


exports.createBongkarSusunWashing =
  createWashingHandler.createBongkarSusunWashing;
exports.createBongkarSusunBahanBaku =
  createBahanBakuHandler.createBongkarSusunBahanBaku;
exports.createBongkarSusunBroker = createBrokerHandler.createBongkarSusunBroker;
exports.createBongkarSusunCrusher =
  createCrusherHandler.createBongkarSusunCrusher;
exports.createBongkarSusunGilingan =
  createGilinganHandler.createBongkarSusunGilingan;
exports.createBongkarSusunFurnitureWip =
  createFurnitureWipHandler.createBongkarSusunFurnitureWip;
exports.createBongkarSusunBarangJadi =
  createBarangJadiHandler.createBongkarSusunBarangJadi;
exports.createBongkarSusunBonggolan =
  createBonggolanHandler.createBongkarSusunBonggolan;
exports.createBongkarSusunMixer = createMixerHandler.createBongkarSusunMixer;
exports.createBongkarSusunReject = createRejectHandler.createBongkarSusunReject;
exports.createBongkarSusunBarangDagang =
  createBarangDagangHandler.createBongkarSusunBarangDagang;
