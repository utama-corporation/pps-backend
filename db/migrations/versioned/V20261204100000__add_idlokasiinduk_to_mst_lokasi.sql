-- ================================================================
-- Migration: Add IdLokasiInduk to MstLokasi (sublokasi / group lokasi)
-- ================================================================
-- Before: MstLokasi(Blok, IdLokasi, Description, Enable, KodeLokasi)
-- After:  MstLokasi(...) + IdLokasiInduk
--
-- Sublokasi = baris MstLokasi biasa yang menunjuk lokasi induk di BLOK YANG
-- SAMA (Blok, IdLokasiInduk). NULL = lokasi biasa / induk. Label, stock
-- opname, dan program web lama tetap memakai Blok + IdLokasi seperti biasa,
-- jadi kolom ini hanya dibaca menu Mapping (pengelompokan & total induk).
-- Data lama tidak diubah (semua NULL).

ALTER TABLE [dbo].[MstLokasi] ADD IdLokasiInduk INT NULL;
GO
