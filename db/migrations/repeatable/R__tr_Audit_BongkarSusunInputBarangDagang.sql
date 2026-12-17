SET ANSI_NULLS ON;
GO
SET QUOTED_IDENTIFIER ON;
GO

/* ===== [dbo].[tr_Audit_BongkarSusunInputBarangDagang] ON [dbo].[BongkarSusunInputBarangDagang] =====
   AFTER INSERT, UPDATE, DELETE
   Action: CONSUME_FULL / UNCONSUME_FULL / UPDATE
   GROUPING: 1 row audit per (NoBongkarSusun, NoBarangDagang) per statement
   PK JSON: { NoBongkarSusun, NoBarangDagang }
   NewData/OldData: array of {NoBongkarSusun, NoBarangDagang, Qty}
   NOTE:
   - Table hanya punya 2 kolom, jadi untuk "Qty" kita enrichment dari dbo.BarangDagang.
     Qty di sini adalah qty asli label; qty yang benar-benar terpakai
     siklus ini ada di BarangDagangPartial yang ditautkan lewat
     dbo.BongkarSusunInputBarangDagangPartial (pola yang sama dengan mixer/furnitureWip).
*/
CREATE OR ALTER TRIGGER [dbo].[tr_Audit_BongkarSusunInputBarangDagang]
ON [dbo].[BongkarSusunInputBarangDagang]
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

  /* =========================================================
     1) INSERT-only rows => CONSUME_FULL (GROUPED)
     ========================================================= */
  ;WITH insOnly AS (
    SELECT i.*
    FROM inserted i
    LEFT JOIN deleted d
      ON d.NoBongkarSusun = i.NoBongkarSusun
     AND d.NoBarangDagang       = i.NoBarangDagang
    WHERE d.NoBongkarSusun IS NULL
  ),
  insEnriched AS (
    SELECT
      x.NoBongkarSusun,
      x.NoBarangDagang,
      r.Qty
    FROM insOnly x
    LEFT JOIN dbo.BarangDagang r
      ON r.NoBarangDagang = x.NoBarangDagang
  ),
  g AS (
    SELECT DISTINCT NoBongkarSusun, NoBarangDagang
    FROM insEnriched
  )
  INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
  SELECT
    'CONSUME_FULL',
    'BongkarSusunInputBarangDagang',
    @actor,
    @rid,
    (SELECT gg.NoBongkarSusun, gg.NoBarangDagang FOR JSON PATH, WITHOUT_ARRAY_WRAPPER),
    NULL,
    (
      SELECT
        e.NoBongkarSusun,
        e.NoBarangDagang,
        CAST(e.Qty AS decimal(18,3)) AS Qty
      FROM insEnriched e
      WHERE e.NoBongkarSusun = gg.NoBongkarSusun
        AND e.NoBarangDagang        = gg.NoBarangDagang
      FOR JSON PATH
    )
  FROM g gg;

  /* =========================================================
     2) DELETE-only rows => UNCONSUME_FULL (GROUPED)
     ========================================================= */
  ;WITH delOnly AS (
    SELECT d.*
    FROM deleted d
    LEFT JOIN inserted i
      ON i.NoBongkarSusun = d.NoBongkarSusun
     AND i.NoBarangDagang       = d.NoBarangDagang
    WHERE i.NoBongkarSusun IS NULL
  ),
  delEnriched AS (
    SELECT
      x.NoBongkarSusun,
      x.NoBarangDagang,
      r.Qty
    FROM delOnly x
    LEFT JOIN dbo.BarangDagang r
      ON r.NoBarangDagang = x.NoBarangDagang
  ),
  g AS (
    SELECT DISTINCT NoBongkarSusun, NoBarangDagang
    FROM delEnriched
  )
  INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
  SELECT
    'UNCONSUME_FULL',
    'BongkarSusunInputBarangDagang',
    @actor,
    @rid,
    (SELECT gg.NoBongkarSusun, gg.NoBarangDagang FOR JSON PATH, WITHOUT_ARRAY_WRAPPER),
    (
      SELECT
        e.NoBongkarSusun,
        e.NoBarangDagang,
        CAST(e.Qty AS decimal(18,3)) AS Qty
      FROM delEnriched e
      WHERE e.NoBongkarSusun = gg.NoBongkarSusun
        AND e.NoBarangDagang        = gg.NoBarangDagang
      FOR JSON PATH
    ),
    NULL
  FROM g gg;

  /* =========================================================
     3) UPDATE rows => UPDATE (GROUPED)
     ========================================================= */
  IF EXISTS (SELECT 1 FROM inserted) AND EXISTS (SELECT 1 FROM deleted)
  BEGIN
    ;WITH upd AS (
      SELECT i.NoBongkarSusun, i.NoBarangDagang
      FROM inserted i
      JOIN deleted d
        ON d.NoBongkarSusun = i.NoBongkarSusun
       AND d.NoBarangDagang       = i.NoBarangDagang
    ),
    g AS (
      SELECT DISTINCT NoBongkarSusun, NoBarangDagang
      FROM upd
    )
    INSERT dbo.AuditTrail(Action, TableName, Actor, RequestId, PK, OldData, NewData)
    SELECT
      'UPDATE',
      'BongkarSusunInputBarangDagang',
      @actor,
      @rid,
      (SELECT gg.NoBongkarSusun, gg.NoBarangDagang FOR JSON PATH, WITHOUT_ARRAY_WRAPPER),

      (
        SELECT
          d.NoBongkarSusun,
          d.NoBarangDagang,
          CAST(r.Qty AS decimal(18,3)) AS Qty
        FROM deleted d
        LEFT JOIN dbo.BarangDagang r
          ON r.NoBarangDagang = d.NoBarangDagang
        WHERE d.NoBongkarSusun = gg.NoBongkarSusun
          AND d.NoBarangDagang        = gg.NoBarangDagang
        FOR JSON PATH
      ),

      (
        SELECT
          i.NoBongkarSusun,
          i.NoBarangDagang,
          CAST(r.Qty AS decimal(18,3)) AS Qty
        FROM inserted i
        LEFT JOIN dbo.BarangDagang r
          ON r.NoBarangDagang = i.NoBarangDagang
        WHERE i.NoBongkarSusun = gg.NoBongkarSusun
          AND i.NoBarangDagang        = gg.NoBarangDagang
        FOR JSON PATH
      )
    FROM g gg;
  END
END;
GO