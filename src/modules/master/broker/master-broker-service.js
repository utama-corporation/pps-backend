const { sql, poolPromise } = require("../../../core/config/db");
const { attachLokasiToStok } = require("../../../core/shared/stok-lokasi.helper");

async function getAllActive() {
  const pool = await poolPromise;
  const request = pool.request();

  const query = `
    SELECT TOP (1000)
      IdBroker,
      Nama,
      IdUOM,
      IdForm,
      PicPacking,
      PicContent,
      ItemCode,
      IsEnable,
      IsDiscontinue,
      IsReject,
      IsDisableMinMax
    FROM [dbo].[MstBroker]
    WHERE ISNULL(IsEnable, 1) = 1
    ORDER BY Nama ASC;
  `;

  const result = await request.query(query);
  return result.recordset || [];
}

// Stok sisa per jenis broker (MstBroker), net dari BrokerPartial (sak IsPartial=1
// beratnya dikurangi total yang sudah dipakai sebagian) — sama seperti perhitungan
// di modules/label/broker (getBrokerDetailByNoBroker).
async function getStokProses() {
  const pool = await poolPromise;

  const result = await pool.request().query(`
    WITH EffectiveDetail AS (
      SELECT
        h.IdJenisPlastik,
        h.NoBroker,
        h.DateCreate,
        d.NoSak,
        CASE
          WHEN d.IsPartial = 1 THEN
            d.Berat - ISNULL((
              SELECT SUM(p.Berat)
              FROM dbo.BrokerPartial p
              WHERE p.NoBroker = d.NoBroker
                AND p.NoSak = d.NoSak
            ), 0)
          ELSE d.Berat
        END AS BeratEfektif
      FROM dbo.Broker_h h
      INNER JOIN dbo.Broker_d d
        ON d.NoBroker = h.NoBroker
      WHERE d.DateUsage IS NULL
    )
    SELECT
      m.IdBroker,
      m.Nama,
      ISNULL(agg.LabelSisa, 0) AS LabelSisa,
      ISNULL(agg.SakSisa, 0)   AS SakSisa,
      ISNULL(agg.BeratSisa, 0) AS BeratSisa,
      agg.DateCreateTertua
    FROM dbo.MstBroker m
    LEFT JOIN (
      SELECT
        IdJenisPlastik,
        COUNT(DISTINCT NoBroker) AS LabelSisa,
        COUNT(NoSak) AS SakSisa,
        SUM(ISNULL(BeratEfektif, 0)) AS BeratSisa,
        MIN(DateCreate) AS DateCreateTertua
      FROM EffectiveDetail
      GROUP BY IdJenisPlastik
    ) agg
      ON agg.IdJenisPlastik = m.IdBroker
    WHERE ISNULL(m.IsEnable, 1) = 1
    ORDER BY m.Nama ASC;
  `);

  const items = result.recordset.map((r) => ({
    IdBroker: r.IdBroker,
    Nama: r.Nama,
    LabelSisa: typeof r.LabelSisa === "number" ? r.LabelSisa : parseInt(r.LabelSisa, 10) || 0,
    SakSisa: typeof r.SakSisa === "number" ? r.SakSisa : parseInt(r.SakSisa, 10) || 0,
    BeratSisa: Number(
      (typeof r.BeratSisa === "number" ? r.BeratSisa : parseFloat(r.BeratSisa) || 0).toFixed(2),
    ),
    DateCreateTertua: r.DateCreateTertua,
  }));

  return attachLokasiToStok(items, {
    sql: `
      SELECT
        h.IdJenisPlastik AS IdKey,
        h.Blok,
        h.IdLokasi
      FROM dbo.Broker_h h
      INNER JOIN dbo.Broker_d d ON d.NoBroker = h.NoBroker
      WHERE d.DateUsage IS NULL
        AND ISNULL(NULLIF(h.Blok, ''), '') <> ''
      GROUP BY h.IdJenisPlastik, h.Blok, h.IdLokasi;
    `,
    idOf: (r) => r.IdBroker,
  });
}

async function getLabelByIdBroker(idBroker) {
  const pool = await poolPromise;

  const result = await pool
    .request()
    .input("IdJenisPlastik", sql.Int, idBroker).query(`
      WITH EffectiveDetail AS (
        SELECT
          h.NoBroker,
          h.DateCreate,
          h.Blok,
          h.IdLokasi,
          (SELECT TOP 1 ml.KodeLokasi FROM dbo.MstLokasi ml
            WHERE ml.Blok = h.Blok AND ml.IdLokasi = h.IdLokasi) AS KodeLokasi,
          d.NoSak,
          CASE
            WHEN d.IsPartial = 1 THEN
              d.Berat - ISNULL((
                SELECT SUM(p.Berat)
                FROM dbo.BrokerPartial p
                WHERE p.NoBroker = d.NoBroker
                  AND p.NoSak = d.NoSak
              ), 0)
            ELSE d.Berat
          END AS BeratEfektif
        FROM dbo.Broker_h h
        INNER JOIN dbo.Broker_d d
          ON d.NoBroker = h.NoBroker
        WHERE h.IdJenisPlastik = @IdJenisPlastik
          AND d.DateUsage IS NULL
      )
      SELECT
        NoBroker,
        NoBroker AS Label,
        DateCreate,
        Blok,
        IdLokasi,
        MAX(KodeLokasi) AS KodeLokasi,
        COUNT(NoSak) AS SakSisa,
        SUM(ISNULL(BeratEfektif, 0)) AS BeratSisa
      FROM EffectiveDetail
      GROUP BY NoBroker, DateCreate, Blok, IdLokasi
      ORDER BY DateCreate ASC, NoBroker ASC;
    `);

  return result.recordset.map((r) => ({
    NoBroker: r.NoBroker,
    Label: r.Label,
    ...(r.DateCreate && { DateCreate: r.DateCreate }),
    ...(r.Blok && r.Blok.trim()
      ? { Lokasi: `${(r.KodeLokasi && String(r.KodeLokasi).trim()) || `${r.Blok}${r.IdLokasi ?? ""}`}` }
      : {}),
    SakSisa: typeof r.SakSisa === "number" ? r.SakSisa : parseInt(r.SakSisa, 10) || 0,
    BeratSisa: Number(
      (typeof r.BeratSisa === "number" ? r.BeratSisa : parseFloat(r.BeratSisa) || 0).toFixed(2),
    ),
  }));
}

module.exports = { getAllActive, getStokProses, getLabelByIdBroker };
