-- Beri akses kunci / buka kunci Proses Tenggelam ke user group yang sama dengan Washing.
INSERT INTO dbo.MstUserGroupPermission (IdUGroup, NoPermission, Allow)
SELECT g.IdUGroup, REPLACE(g.NoPermission, 'produksi_washing:', 'produksi_tenggelam:'), g.Allow
FROM dbo.MstUserGroupPermission g
WHERE g.NoPermission IN ('produksi_washing:lock', 'produksi_washing:unlock')
  AND NOT EXISTS (
    SELECT 1 FROM dbo.MstUserGroupPermission x
    WHERE x.IdUGroup = g.IdUGroup
      AND x.NoPermission = REPLACE(g.NoPermission, 'produksi_washing:', 'produksi_tenggelam:')
  );
GO
