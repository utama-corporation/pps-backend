-- ================================================================
-- Migration: Add KodeLokasi to MstLokasi
-- ================================================================
-- Before: MstLokasi(Blok, IdLokasi, Description, Enable)
-- After:  MstLokasi(...) + KodeLokasi (kode tampilan lokasi di Mapping)
--         default '<Blok><IdLokasi>' (sama seperti kode yang sudah dipakai),
--         contoh: Blok='A', IdLokasi=10 -> 'A10'; Blok='PL1', IdLokasi=1 -> 'PL11'.
-- Kode boleh diubah user dari menu Mapping; trigger
-- [dbo].[tr_MstLokasi_KodeLokasi] (db/migrations/repeatable) hanya mengisi
-- default bila kosong. Kode unik (indeks terfilter, NULL diabaikan).

-- 1. Tambah kolom (NULL dulu karena diisi setelahnya)
ALTER TABLE [dbo].[MstLokasi] ADD KodeLokasi VARCHAR(30) NULL;
GO

-- 2. Backfill seluruh data lama
UPDATE [dbo].[MstLokasi]
SET KodeLokasi = Blok + CAST(IdLokasi AS VARCHAR(10))
WHERE KodeLokasi IS NULL;
GO

-- 3. Kode tidak boleh dipakai dua lokasi
CREATE UNIQUE NONCLUSTERED INDEX UX_MstLokasi_KodeLokasi
ON [dbo].[MstLokasi] (KodeLokasi)
WHERE KodeLokasi IS NOT NULL;
GO
