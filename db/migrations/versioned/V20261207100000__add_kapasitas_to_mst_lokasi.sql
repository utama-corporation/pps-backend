-- ================================================================
-- Migration: Kapasitas opsional per lokasi (MstLokasi)
-- ================================================================
-- KapasitasSatuan: LABEL / PCS / KG. NULL = tanpa batasan (default; semua
-- data lama tetap tanpa batasan). KapasitasMaks wajib > 0 bila satuan diisi.
-- Tahap awal hanya ditampilkan di menu Mapping (isi / batas), belum
-- memblokir penyimpanan label, jadi program web lama tidak terpengaruh.

IF COL_LENGTH('dbo.MstLokasi', 'KapasitasSatuan') IS NULL
    ALTER TABLE [dbo].[MstLokasi] ADD KapasitasSatuan VARCHAR(10) NULL;
GO

IF COL_LENGTH('dbo.MstLokasi', 'KapasitasMaks') IS NULL
    ALTER TABLE [dbo].[MstLokasi] ADD KapasitasMaks DECIMAL(18, 2) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_MstLokasi_Kapasitas')
    ALTER TABLE [dbo].[MstLokasi] ADD CONSTRAINT [CK_MstLokasi_Kapasitas] CHECK (
        (KapasitasSatuan IS NULL AND KapasitasMaks IS NULL)
        OR (KapasitasSatuan IN ('LABEL', 'PCS', 'KG') AND KapasitasMaks > 0)
    );
GO
