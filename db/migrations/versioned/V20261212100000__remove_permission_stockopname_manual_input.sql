-- Input manual stock opname kini terbuka untuk semua user (backend tidak lagi
-- memeriksa izin; sumber input tetap dicatat di kolom InputSource). Hapus
-- izin stockopname:manual-input dari grup dan katalog. Idempoten.
-- Jalankan SETELAH backend tanpa gate izin ter-deploy, supaya grup yang
-- sekarang memegang izin ini tidak sempat terblokir.
DELETE FROM dbo.MstUserGroupPermission WHERE NoPermission = 'stockopname:manual-input';
DELETE FROM dbo.MstPermissionList WHERE NoPermission = 'stockopname:manual-input';
