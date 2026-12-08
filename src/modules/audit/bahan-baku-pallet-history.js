const { sql, poolPromise } = require("../../core/config/db");
const { badReq } = require("../../core/utils/http-error");

const isBahanBakuDocument = (documentNo) => /^A\./i.test(documentNo);

async function getBahanBakuPalletHistory(documentNo) {
  const match = /^(A\.\d{1,28})-(\d{1,10})$/i.exec(documentNo);
  const noPallet = Number(match?.[2]);
  if (!match || noPallet < 1 || noPallet > 2147483647) {
    throw badReq("Gunakan nomor Bahan Baku dan nomor palet, misalnya A.0000001234-1.");
  }

  const pool = await poolPromise;
  const snapshots = (column) => `(
    SELECT d.NoBahanBaku, d.NoPallet, d.NoSak, d.TimeCreate, d.Berat,
           d.DateUsage, d.IsLembab, d.IsPartial, d.IdLokasi
    FROM OPENJSON(CASE WHEN ISJSON(a.${column}) = 1 THEN a.${column} END)
    WITH (
      NoBahanBaku varchar(30), NoPallet int, NoSak int, TimeCreate nvarchar(40),
      Berat decimal(18,3), DateUsage nvarchar(40), IsLembab bit,
      IsPartial bit, IdLokasi nvarchar(40)
    ) d
    WHERE d.NoBahanBaku = @NoBahanBaku AND d.NoPallet = @NoPallet
    ORDER BY d.NoSak
    FOR JSON PATH
  )`;

  const { recordset } = await pool.request()
    .input("NoBahanBaku", sql.VarChar(30), match[1].toUpperCase())
    .input("NoPallet", sql.Int, noPallet)
    .input("DocumentNo", sql.VarChar(41), documentNo)
    .query(`
      SELECT a.EventTime AS StartTime, a.EventTime AS EndTime,
             COALESCE(u.Username, a.Actor) AS Actor,
             a.RequestId, CONCAT('AUDIT-', a.AuditId) AS SessionKey,
             @DocumentNo AS DocumentNo,
             CASE a.Action WHEN 'INSERT' THEN 'CREATE'
                           WHEN 'DELETE' THEN 'DELETE'
                           ELSE 'UPDATE' END AS SessionAction,
             snapshots.DetailsOldJson, snapshots.DetailsNewJson
      FROM dbo.AuditTrail a
      LEFT JOIN dbo.MstUsername u ON u.IdUsername = TRY_CONVERT(int, a.Actor)
      CROSS APPLY (SELECT ${snapshots("OldData")} AS DetailsOldJson,
                          ${snapshots("NewData")} AS DetailsNewJson) snapshots
      WHERE a.TableName = 'BahanBaku_d'
        AND a.Action IN ('INSERT', 'UPDATE', 'DELETE')
        AND (NULLIF(snapshots.DetailsOldJson, '[]') IS NOT NULL
          OR NULLIF(snapshots.DetailsNewJson, '[]') IS NOT NULL)
      ORDER BY a.EventTime, a.AuditId;
    `);

  return {
    module: "bahan_baku_pallet",
    prefix: "A",
    pkField: "NoBahanBaku",
    documentNo,
    sessions: recordset,
  };
}

module.exports = { getBahanBakuPalletHistory, isBahanBakuDocument };
