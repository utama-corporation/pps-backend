/* ===== [dbo].[tr_Audit_BongkarSusunOutputBarangDagang]
         ON [dbo].[BongkarSusunOutputBarangDagang] ===== */
-- =============================================
-- TRIGGER: tr_Audit_BongkarSusunOutputBarangDagang
-- PK     : NoBarangDagang + NoBongkarSusun
-- MODE   : AGGREGATED
-- EXTRA  : Join BarangDagang untuk ambil Qty
-- =============================================
CREATE OR ALTER TRIGGER [dbo].[tr_Audit_BongkarSusunOutputBarangDagang]
ON [dbo].[BongkarSusunOutputBarangDagang]
AFTER INSERT, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @actor NVARCHAR(128) =
        COALESCE(
            CONVERT(NVARCHAR(128), TRY_CONVERT(INT, SESSION_CONTEXT(N'actor_id'))),
            CAST(SESSION_CONTEXT(N'actor') AS NVARCHAR(128)),
            SUSER_SNAME()
        );

    DECLARE @rid NVARCHAR(64) =
        CAST(SESSION_CONTEXT(N'request_id') AS NVARCHAR(64));

    /* =========================================================
       PRODUCE (INSERT ONLY, AGGREGATED)
       ========================================================= */
    IF EXISTS (SELECT 1 FROM inserted)
       AND NOT EXISTS (SELECT 1 FROM deleted)
    BEGIN
        INSERT dbo.AuditTrail
            (Action, TableName, Actor, RequestId, PK, OldData, NewData)
        SELECT
            'PRODUCE',
            'BongkarSusunOutputBarangDagang',
            @actor,
            @rid,
            (
                SELECT
                    i.NoBarangDagang,
                    i.NoBongkarSusun
                FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
            ),
            NULL,
            (
                SELECT
                    i.NoBarangDagang,
                    i.NoBongkarSusun,
                    CAST(r.Qty AS decimal(18,3)) AS Qty
                FROM inserted i
                LEFT JOIN dbo.BarangDagang r
                       ON r.NoBarangDagang = i.NoBarangDagang
                FOR JSON PATH
            )
        FROM inserted i
        GROUP BY i.NoBarangDagang, i.NoBongkarSusun;
    END;

    /* =========================================================
       UNPRODUCE (DELETE ONLY, AGGREGATED)
       ========================================================= */
    IF EXISTS (SELECT 1 FROM deleted)
       AND NOT EXISTS (SELECT 1 FROM inserted)
    BEGIN
        INSERT dbo.AuditTrail
            (Action, TableName, Actor, RequestId, PK, OldData, NewData)
        SELECT
            'UNPRODUCE',
            'BongkarSusunOutputBarangDagang',
            @actor,
            @rid,
            (
                SELECT
                    d.NoBarangDagang,
                    d.NoBongkarSusun
                FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
            ),
            (
                SELECT
                    d.NoBarangDagang,
                    d.NoBongkarSusun,
                    CAST(r.Qty AS decimal(18,3)) AS Qty
                FROM deleted d
                LEFT JOIN dbo.BarangDagang r
                       ON r.NoBarangDagang = d.NoBarangDagang
                FOR JSON PATH
            ),
            NULL
        FROM deleted d
        GROUP BY d.NoBarangDagang, d.NoBongkarSusun;
    END;
END;
GO