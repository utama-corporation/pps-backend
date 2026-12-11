-- Daftarkan permission input manual stock opname ke katalog, lalu grant ke
-- grup yang sudah memegang stockopname:create (Allow = 1). Idempoten:
-- aman dijalankan ulang / bila sudah pernah diterapkan manual.
IF NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList
    WHERE NoPermission = 'stockopname:manual-input'
)
    INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
    VALUES ('stockopname:manual-input', 'Manual input stock opname');
GO

INSERT INTO dbo.MstUserGroupPermission (IdUGroup, NoPermission, Allow)
SELECT DISTINCT gp.IdUGroup, 'stockopname:manual-input', 1
FROM dbo.MstUserGroupPermission gp
WHERE gp.NoPermission = 'stockopname:create'
  AND gp.Allow = 1
  AND NOT EXISTS (
      SELECT 1 FROM dbo.MstUserGroupPermission x
      WHERE x.IdUGroup = gp.IdUGroup
        AND x.NoPermission = 'stockopname:manual-input'
  );
GO
