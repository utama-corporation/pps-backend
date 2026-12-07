-- ================================================================
-- Migration: permission antrian My Work "Retur Diganti"
-- Pemberian ke user group dilakukan lewat UI Master Permission Group.
-- Idempotent: aman dijalankan ulang (NOT EXISTS guard).
-- ================================================================
INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
SELECT v.NoPermission, v.Permission
FROM (VALUES
    ('retur:view_diganti', 'Lihat Retur Diganti di My Work')
) AS v(NoPermission, Permission)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList p WHERE p.NoPermission = v.NoPermission
);
GO
