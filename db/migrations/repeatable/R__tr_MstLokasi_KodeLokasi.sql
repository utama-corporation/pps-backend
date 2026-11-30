/* ===== [dbo].[tr_MstLokasi_KodeLokasi] ON [dbo].[MstLokasi] ===== */
-- =============================================
-- TRIGGER: tr_MstLokasi_KodeLokasi
-- AFTER INSERT, UPDATE
-- Isi KodeLokasi default = Blok + '-' + IdLokasi HANYA bila kosong, supaya
-- baris baru dari API (createLokasi / mapping) ikut terisi, tapi kode yang
-- sudah diubah user dari menu Mapping tidak ditimpa.
-- =============================================
CREATE OR ALTER TRIGGER [dbo].[tr_MstLokasi_KodeLokasi]
ON [dbo].[MstLokasi]
AFTER INSERT, UPDATE
AS
BEGIN
  SET NOCOUNT ON;

  UPDATE l
  SET l.KodeLokasi = i.Blok + '-' + CAST(i.IdLokasi AS VARCHAR(10))
  FROM [dbo].[MstLokasi] l
  INNER JOIN inserted i
    ON i.Blok = l.Blok
   AND i.IdLokasi = l.IdLokasi
  WHERE LTRIM(RTRIM(ISNULL(l.KodeLokasi, ''))) = '';
END;
GO
