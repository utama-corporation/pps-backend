// services/label-detail-service.js
const { sql, poolPromise } = require('../../core/config/db');
const { formatDate } = require('../../core/utils/date-helper');

function formatBerat(value) {
  if (value == null) return null;
  return parseFloat(parseFloat(value).toFixed(2));
}

// KodeLokasi master untuk (Blok, IdLokasi); null bila lokasi tidak tercatat.
async function lookupKodeLokasi(request, blok, idLokasi) {
  if (!blok || idLokasi == null) return null;
  request.input('lokBlok', sql.VarChar, blok);
  request.input('lokId', sql.Int, idLokasi);
  const r = await request.query(`
    SELECT TOP 1 KodeLokasi FROM MstLokasi
    WHERE Blok = @lokBlok AND IdLokasi = @lokId
  `);
  return r.recordset?.[0]?.KodeLokasi ?? null;
}


async function getDetailByNomorLabel(nomorLabel) {
    const pool = await poolPromise;   // ✅ gunakan pool global
    const request = pool.request();

    // === Label Bahan Baku: format A.XXXX-YY ===
    if (nomorLabel.startsWith('A.') && nomorLabel.includes('-')) {
      const parts = nomorLabel.split('-');
    
      if (parts.length === 2 && parts[0] && parts[1]) {
        const noBahanBaku = parts[0]; // sudah termasuk 'A.'
        const noPallet = parts[1];
    
        if (!/^[\w\d]+$/.test(noPallet)) {
          return null;
        }
    
        request.input('noBahanBaku', sql.VarChar, noBahanBaku);
        request.input('noPallet', sql.Int, parseInt(noPallet));
    
        // Ambil data utama dari header
        const headerResult = await request.query(`
          SELECT
            'bahanbaku' AS LabelType,
            CAST(h.NoBahanBaku AS VARCHAR) + '-' + CAST(h.NoPallet AS VARCHAR) AS NomorLabel,
            jp.Jenis AS NamaJenisPlastik,
            mw.NamaWarehouse,
            h.Blok,
            h.Keterangan,
            h.Moisture,
            h.MeltingIndex,
            h.Elasticity,
            h.Tenggelam
          FROM BahanBakuPallet_h h
          LEFT JOIN MstJenisPlastik jp ON jp.IdJenisPlastik = h.IdJenisPlastik
          LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = h.IdWarehouse
          WHERE h.NoBahanBaku = @noBahanBaku AND h.NoPallet = @noPallet
        `);
    
        // Hitung jumlah sak & total berat langsung di query dengan pengurangan partial
        const detailResult = await request.query(`
          SELECT
            SUM(CASE WHEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) > 0 THEN 1 ELSE 0 END) AS JumlahSak,
            SUM(CASE WHEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) > 0 THEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) ELSE 0 END) AS TotalBerat
          FROM BahanBaku_d bd
          LEFT JOIN (
            SELECT NoBahanBaku, NoPallet, NoSak, SUM(Berat) AS TotalBeratPartial
            FROM BahanBakuPartial
            WHERE NoBahanBaku = @noBahanBaku AND NoPallet = @noPallet
            GROUP BY NoBahanBaku, NoPallet, NoSak
          ) bp
            ON bp.NoBahanBaku = bd.NoBahanBaku
            AND bp.NoPallet = bd.NoPallet
            AND bp.NoSak = bd.NoSak
          WHERE bd.NoBahanBaku = @noBahanBaku
            AND bd.NoPallet = @noPallet
            AND bd.DateUsage IS NULL
        `);
    
        // Ambil DateCreate dari header BahanBaku_h
        const dateResult = await request.query(`
          SELECT TOP 1 DateCreate
          FROM BahanBaku_h
          WHERE NoBahanBaku = @noBahanBaku
        `);
    
        // Ambil IdLokasi dari detail
        const lokasiResult = await request.query(`
          SELECT TOP 1 IdLokasi
          FROM BahanBaku_d
          WHERE NoBahanBaku = @noBahanBaku AND NoPallet = @noPallet
        `);
    
        if (headerResult.recordset.length > 0) {
          const header = headerResult.recordset[0];
          const detail = detailResult.recordset[0] || {};
          const date = dateResult.recordset[0]?.DateCreate;
          const lokasi = lokasiResult.recordset[0]?.IdLokasi;
    
          const kodeLokasi = await lookupKodeLokasi(request, header.Blok, lokasi);
          return {
            ...header,
            JumlahSak: detail.JumlahSak || 0,
            TotalBerat: formatBerat(detail.TotalBerat || 0),
            ...(date && { DateCreate: formatDate(date) }),
            ...(lokasi && { IdLokasi: lokasi }),
            ...(kodeLokasi && { KodeLokasi: kodeLokasi }),
          };
        }
      }
    
      return null;
    }


    // === Label Washing ===
    if (nomorLabel.startsWith('B.')) {
      request.input('noWashing', sql.VarChar, nomorLabel);

      // Ambil data utama dari header
      const headerResult = await request.query(`
        SELECT
          'washing' AS LabelType,
          h.NoWashing AS NomorLabel,
          jp.Jenis AS NamaJenisPlastik,
          mw.NamaWarehouse,
          h.Blok,
          h.DateCreate
        FROM Washing_h h
        LEFT JOIN MstJenisPlastik jp ON jp.IdJenisPlastik = h.IdJenisPlastik
        LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = h.IdWarehouse
        WHERE h.NoWashing = @noWashing
      `);

      // Ambil total berat dan jumlah sak
      const detailResult = await request.query(`
        SELECT COUNT(*) AS JumlahSak, SUM(Berat) AS TotalBerat
        FROM Washing_d
        WHERE NoWashing = @noWashing
      `);

      // Ambil IdLokasi dari Washing_d
      const lokasiResult = await request.query(`
        SELECT TOP 1 IdLokasi
        FROM Washing_d
        WHERE NoWashing = @noWashing
      `);

      if (headerResult.recordset.length > 0) {
        const header = headerResult.recordset[0];
        const detail = detailResult.recordset[0] || {};
        const lokasi = lokasiResult.recordset[0]?.IdLokasi;

        const kodeLokasi = await lookupKodeLokasi(request, header.Blok, lokasi);
        return {
          ...header,
          ...detail,
          TotalBerat: formatBerat(detail.TotalBerat),
          ...(header.DateCreate && { DateCreate: formatDate(header.DateCreate) }),
          ...(lokasi && { IdLokasi: lokasi }),
          ...(kodeLokasi && { KodeLokasi: kodeLokasi }),
        };
      }
    }


    // === Label Broker ===
    if (nomorLabel.startsWith('D.')) {
      request.input('noBroker', sql.VarChar, nomorLabel);
    
      // Ambil data dari header
      const headerResult = await request.query(`
        SELECT
          'broker' AS LabelType,
          h.NoBroker AS NomorLabel,
          jp.Jenis AS NamaJenisPlastik,
          mw.NamaWarehouse,
          h.Blok,
          h.DateCreate
        FROM Broker_h h
        LEFT JOIN MstJenisPlastik jp ON jp.IdJenisPlastik = h.IdJenisPlastik
        LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = h.IdWarehouse
        WHERE h.NoBroker = @noBroker
      `);
    
      // Ambil total berat & jumlah sak setelah dikurangi partial (per NoSak)
      const detailResult = await request.query(`
        SELECT
          SUM(CASE WHEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) > 0 THEN 1 ELSE 0 END) AS JumlahSak,
          SUM(CASE WHEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) > 0 THEN (bd.Berat - ISNULL(bp.TotalBeratPartial, 0)) ELSE 0 END) AS TotalBerat
        FROM Broker_d bd
        LEFT JOIN (
          SELECT NoBroker, NoSak, SUM(Berat) AS TotalBeratPartial
          FROM BrokerPartial
          WHERE NoBroker = @noBroker
          GROUP BY NoBroker, NoSak
        ) bp
          ON bp.NoBroker = bd.NoBroker
          AND bp.NoSak = bd.NoSak
        WHERE bd.NoBroker = @noBroker
          AND bd.DateUsage IS NULL
      `);
    
      // Ambil IdLokasi dari salah satu detail
      const lokasiResult = await request.query(`
        SELECT TOP 1 IdLokasi
        FROM Broker_d
        WHERE NoBroker = @noBroker
      `);
    
      if (headerResult.recordset.length > 0) {
        const header = headerResult.recordset[0];
        const detail = detailResult.recordset[0] || {};
        const lokasi = lokasiResult.recordset[0]?.IdLokasi;
    
        const kodeLokasi = await lookupKodeLokasi(request, header.Blok, lokasi);
        return {
          ...header,
          JumlahSak: detail.JumlahSak || 0,
          TotalBerat: formatBerat(detail.TotalBerat || 0),
          ...(header.DateCreate && { DateCreate: formatDate(header.DateCreate) }),
          ...(lokasi && { IdLokasi: lokasi }),
          ...(kodeLokasi && { KodeLokasi: kodeLokasi }),
        };
      }
    }
    


    // === Label Crusher ===
    if (nomorLabel.startsWith('F.')) {
      request.input('noCrusher', sql.VarChar, nomorLabel);

      const result = await request.query(`
      SELECT
        'crusher' AS LabelType,
        c.NoCrusher AS NomorLabel,
        c.DateCreate,
        c.Berat,
        mw.NamaWarehouse,
        mc.NamaCrusher,
        c.Blok,
        c.IdLokasi,
        ml.KodeLokasi AS KodeLokasi
      FROM Crusher c
      LEFT JOIN MstLokasi ml ON ml.Blok = c.Blok AND ml.IdLokasi = c.IdLokasi
      LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = c.IdWarehouse
      LEFT JOIN MstCrusher mc ON mc.IdCrusher = c.IdCrusher
      WHERE c.NoCrusher = @noCrusher
    `);

      if (result.recordset.length > 0) {
        const data = result.recordset[0];
        return {
          ...data,
          Berat: formatBerat(data.Berat),
          ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
        };
      }
    }


    // === Label Bonggolan ===
    if (nomorLabel.startsWith('M.')) {
      request.input('noBonggolan', sql.VarChar, nomorLabel);

      const result = await request.query(`
      SELECT
        'bonggolan' AS LabelType,
        b.NoBonggolan AS NomorLabel,
        b.DateCreate,
        b.Berat,
        mw.NamaWarehouse,
        mb.NamaBonggolan,
        b.Blok,
        b.IdLokasi,
        ml.KodeLokasi AS KodeLokasi
      FROM Bonggolan b
      LEFT JOIN MstLokasi ml ON ml.Blok = b.Blok AND ml.IdLokasi = b.IdLokasi
      LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = b.IdWarehouse
      LEFT JOIN MstBonggolan mb ON mb.IdBonggolan = b.IdBonggolan
      WHERE b.NoBonggolan = @noBonggolan
    `);

      if (result.recordset.length > 0) {
        const data = result.recordset[0];
        return {
          ...data,
          Berat: formatBerat(data.Berat),
          ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
        };
      }
    }


    // === Label Gilingan ===
    if (nomorLabel.startsWith('V.')) {
      request.input('noGilingan', sql.VarChar, nomorLabel);
    
      const result = await request.query(`
        SELECT
          'gilingan' AS LabelType,
          g.NoGilingan AS NomorLabel,
          g.DateCreate,
          g.Berat - ISNULL(SUM(gp.Berat), 0) AS Berat, -- dikurangi berat partial
          g.IsPartial,
          mw.NamaWarehouse,
          mg.NamaGilingan,
          MAX(g.Blok) AS Blok,
          g.IdLokasi,
          MAX(ml.KodeLokasi) AS KodeLokasi
        FROM Gilingan g
        LEFT JOIN MstLokasi ml ON ml.Blok = g.Blok AND ml.IdLokasi = g.IdLokasi
        LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = g.IdWarehouse
        LEFT JOIN MstGilingan mg ON mg.IdGilingan = g.IdGilingan
        LEFT JOIN GilinganPartial gp ON gp.NoGilingan = g.NoGilingan
        WHERE g.NoGilingan = @noGilingan
        GROUP BY
          g.NoGilingan,
          g.DateCreate,
          g.Berat,
          g.IsPartial,
          mw.NamaWarehouse,
          mg.NamaGilingan,
          g.IdLokasi,
          ml.KodeLokasi
      `);
    
      if (result.recordset.length > 0) {
        const data = result.recordset[0];
        return {
          ...data,
          Berat: formatBerat(data.Berat),
          ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
        };
      }
    }
    


    // === Label Mixer ===
    if (nomorLabel.startsWith('H.')) {
      request.input('noMixer', sql.VarChar, nomorLabel);
    
      // Ambil data dari header
      const headerResult = await request.query(`
        SELECT
          'mixer' AS LabelType,
          h.NoMixer AS NomorLabel,
          jp.Jenis AS NamaMixer,
          mw.NamaWarehouse,
          h.Blok,
          h.DateCreate
        FROM Mixer_h h
        LEFT JOIN MstMixer jp ON jp.IdMixer = h.IdMixer
        LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = h.IdWarehouse
        WHERE h.NoMixer = @noMixer
      `);
    
      // Ambil total berat dan jumlah sak (dikurangi MixerPartial)
      const detailResult = await request.query(`
        SELECT 
          COUNT(d.NoSak) AS JumlahSak,
          SUM(
            ISNULL(d.Berat, 0) - ISNULL(mp.TotalPartial, 0)
          ) AS TotalBerat
        FROM Mixer_d d
        OUTER APPLY (
          SELECT SUM(Berat) AS TotalPartial
          FROM MixerPartial mp
          WHERE mp.NoMixer = d.NoMixer
            AND mp.NoSak = d.NoSak
        ) mp
        WHERE d.NoMixer = @noMixer
          AND d.DateUsage IS NULL
      `);
    
      // Ambil IdLokasi dari salah satu detail
      const lokasiResult = await request.query(`
        SELECT TOP 1 IdLokasi
        FROM Mixer_d
        WHERE NoMixer = @noMixer
      `);
    
      if (headerResult.recordset.length > 0) {
        const header = headerResult.recordset[0];
        const detail = detailResult.recordset[0] || {};
        const lokasi = lokasiResult.recordset[0]?.IdLokasi;
    
        const kodeLokasi = await lookupKodeLokasi(request, header.Blok, lokasi);
        return {
          ...header,
          ...detail,
          TotalBerat: formatBerat(detail.TotalBerat),
          ...(header.DateCreate && { DateCreate: formatDate(header.DateCreate) }),
          ...(lokasi && { IdLokasi: lokasi }),
          ...(kodeLokasi && { KodeLokasi: kodeLokasi }),
        };
      }
    }
    


    // === Label Furniture WIP ===
    if (nomorLabel.startsWith('BB.')) {
      request.input('noFurnitureWIP', sql.VarChar, nomorLabel);

      const result = await request.query(`
      SELECT
        'furniturewip' AS LabelType,
        g.NoFurnitureWIP AS NomorLabel,
        g.DateCreate,
        g.Pcs,
        g.Berat,
        g.IsPartial,
        mw.NamaWarehouse,
        mg.Nama,
        g.Blok,
        g.IdLokasi,
        ml.KodeLokasi AS KodeLokasi
      FROM FurnitureWIP g
      LEFT JOIN MstLokasi ml ON ml.Blok = g.Blok AND ml.IdLokasi = g.IdLokasi
      LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = g.IdWarehouse
      LEFT JOIN MstCabinetWIP mg ON mg.IdCabinetWIP = g.IdFurnitureWIP
      WHERE g.NoFurnitureWIP = @noFurnitureWIP
    `);

      if (result.recordset.length > 0) {
        const data = result.recordset[0];
        return {
          ...data,
          Berat: formatBerat(data.Berat),
          ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
        };
      }
    }

    // === Label Barang Jadi ===
    if (nomorLabel.startsWith('BA.')) {
      request.input('noBJ', sql.VarChar, nomorLabel);

      const result = await request.query(`
                SELECT
                  'barangjadi' AS LabelType,
                  g.NoBJ AS NomorLabel,
                  g.DateCreate,
                  g.Pcs,
                  g.Berat,
                  mw.NamaWarehouse,
                  mg.NamaBJ,
                  g.Blok,
                  g.IdLokasi,
                  ml.KodeLokasi AS KodeLokasi
                FROM BarangJadi g
                LEFT JOIN MstLokasi ml ON ml.Blok = g.Blok AND ml.IdLokasi = g.IdLokasi
                LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = g.IdWarehouse
                LEFT JOIN MstBarangJadi mg ON mg.IdBJ = g.IdBJ
                WHERE g.NoBJ = @noBJ
              `);

      if (result.recordset.length > 0) {
        const data = result.recordset[0];
        return {
          ...data,
          Berat: formatBerat(data.Berat),
          ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
        };
      }
    }

        // === Label Reject ===
        if (nomorLabel.startsWith('BF.')) {
          request.input('noReject', sql.VarChar, nomorLabel);
    
          const result = await request.query(`
                    SELECT
                      'reject' AS LabelType,
                      g.NoReject AS NomorLabel,
                      g.DateCreate,
                      g.Berat,
                      mw.NamaWarehouse,
                      mg.NamaReject,
                      g.Blok,
                      g.IdLokasi,
                      ml.KodeLokasi AS KodeLokasi
                    FROM RejectV2 g
                    LEFT JOIN MstLokasi ml ON ml.Blok = g.Blok AND ml.IdLokasi = g.IdLokasi
                    LEFT JOIN MstWarehouse mw ON mw.IdWarehouse = g.IdWarehouse
                    LEFT JOIN MstReject mg ON mg.IdReject = g.IdReject
                    WHERE g.NoReject = @noReject
                  `);
    
          if (result.recordset.length > 0) {
            const data = result.recordset[0];
            return {
              ...data,
              Berat: formatBerat(data.Berat),
              ...(data.DateCreate && { DateCreate: formatDate(data.DateCreate) }),
            };
          }
        }

    return null;

}

module.exports = { getDetailByNomorLabel };
