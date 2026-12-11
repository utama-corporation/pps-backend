-- Daftarkan permission input manual stock opname ke katalog saja.
-- SENGAJA tanpa grant otomatis: permission diberikan manual per grup
-- lewat Master Permission (hanya orang/role tertentu yang boleh input
-- manual). Idempoten: aman dijalankan ulang / diterapkan manual.
IF NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList
    WHERE NoPermission = 'stockopname:manual-input'
)
    INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
    VALUES ('stockopname:manual-input', 'Manual input stock opname');
GO
