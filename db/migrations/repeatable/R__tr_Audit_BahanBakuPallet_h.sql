/* ===== [dbo].[tr_Audit_BahanBakuPallet_h] ON [dbo].[BahanBakuPallet_h] ===== */
CREATE OR ALTER TRIGGER [dbo].[tr_Audit_BahanBakuPallet_h]
ON [dbo].[BahanBakuPallet_h]
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
  SET NOCOUNT ON;

  DECLARE @actor nvarchar(128) =
    COALESCE(
      CONVERT(nvarchar(128), TRY_CONVERT(int, SESSION_CONTEXT(N'actor_id'))),
      CAST(SESSION_CONTEXT(N'actor') AS nvarchar(128)),
      SUSER_SNAME()
    );

  DECLARE @rid nvarchar(64) =
    CAST(SESSION_CONTEXT(N'request_id') AS nvarchar(64));

  /* INSERT */
  INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
  SELECT
    'INSERT',
    'BahanBakuPallet_h',
    @actor,
    @rid,
    CONCAT('{"NoBahanBaku":"', i.NoBahanBaku, '","NoPallet":', i.NoPallet, '}'),
    NULL,
    (
      SELECT i.NoBahanBaku,
        i.NoPallet,
        i.IdJenisPlastik,
        i.IdWarehouse,
        i.Keterangan,
        i.IdStatus,
        i.Moisture,
        i.MeltingIndex,
        i.Elasticity,
        i.Tenggelam,
        i.Density,
        i.Density2,
        i.Density3,
        i.Blok,
        i.IdLokasi,
        i.HasBeenPrinted
      FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
    )
  FROM inserted i
  LEFT JOIN deleted d ON d.NoBahanBaku = i.NoBahanBaku AND d.NoPallet = i.NoPallet
  WHERE d.NoBahanBaku IS NULL;

  /* UPDATE */
  INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
  SELECT
    'UPDATE',
    'BahanBakuPallet_h',
    @actor,
    @rid,
    CONCAT('{"NoBahanBaku":"', i.NoBahanBaku, '","NoPallet":', i.NoPallet, '}'),
    (
      SELECT d.NoBahanBaku,
        d.NoPallet,
        d.IdJenisPlastik,
        d.IdWarehouse,
        d.Keterangan,
        d.IdStatus,
        d.Moisture,
        d.MeltingIndex,
        d.Elasticity,
        d.Tenggelam,
        d.Density,
        d.Density2,
        d.Density3,
        d.Blok,
        d.IdLokasi,
        d.HasBeenPrinted
      FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
    ),
    (
      SELECT i.NoBahanBaku,
        i.NoPallet,
        i.IdJenisPlastik,
        i.IdWarehouse,
        i.Keterangan,
        i.IdStatus,
        i.Moisture,
        i.MeltingIndex,
        i.Elasticity,
        i.Tenggelam,
        i.Density,
        i.Density2,
        i.Density3,
        i.Blok,
        i.IdLokasi,
        i.HasBeenPrinted
      FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
    )
  FROM inserted i
  JOIN deleted d ON d.NoBahanBaku = i.NoBahanBaku AND d.NoPallet = i.NoPallet;

  /* DELETE */
  INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
  SELECT
    'DELETE',
    'BahanBakuPallet_h',
    @actor,
    @rid,
    CONCAT('{"NoBahanBaku":"', d.NoBahanBaku, '","NoPallet":', d.NoPallet, '}'),
    (
      SELECT d.NoBahanBaku,
        d.NoPallet,
        d.IdJenisPlastik,
        d.IdWarehouse,
        d.Keterangan,
        d.IdStatus,
        d.Moisture,
        d.MeltingIndex,
        d.Elasticity,
        d.Tenggelam,
        d.Density,
        d.Density2,
        d.Density3,
        d.Blok,
        d.IdLokasi,
        d.HasBeenPrinted
      FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
    ),
    NULL
  FROM deleted d
  LEFT JOIN inserted i ON i.NoBahanBaku = d.NoBahanBaku AND i.NoPallet = d.NoPallet
  WHERE i.NoBahanBaku IS NULL;
END;
GO
