-- Saldo Washing disimpan per jenis input, dan Tenggelam memakai saldo per jenis (bukan per produksi).
-- Sisa per jenis = SUM(WashingSaldo.BeratSaldo) - SUM(TenggelamProduksiInputSaldo.Berat)
-- Kategori: 'bb' (MstBahanBaku), 'washing' (MstWashing), 'gilingan' (MstGilingan).
-- Struktur lama belum dipakai, jadi tabel dibuat ulang. Saldo lama terbentuk lagi lewat Buka Kunci -> Kunci.

IF OBJECT_ID('dbo.WashingSaldo', 'U') IS NOT NULL AND COL_LENGTH('dbo.WashingSaldo', 'IdJenis') IS NULL
BEGIN
    IF EXISTS (SELECT 1 FROM dbo.TenggelamProduksiInputSaldo)
        THROW 50000, 'TenggelamProduksiInputSaldo sudah berisi data; migrasi dibatalkan.', 1;

    DROP TABLE dbo.TenggelamProduksiInputSaldo;
    DROP TABLE dbo.WashingSaldo;
END
GO

IF OBJECT_ID('dbo.WashingSaldo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.WashingSaldo (
        IdSaldo      INT IDENTITY(1,1) NOT NULL,
        NoProduksi   VARCHAR(50)    NOT NULL,           -- WashingProduksi_h.NoProduksi
        Tanggal      DATE           NOT NULL,           -- TglProduksi
        IdMesin      INT            NULL,
        Kategori     VARCHAR(20)    NOT NULL,           -- sumber jenis input
        IdJenis      INT            NOT NULL,
        NamaJenis    NVARCHAR(200)  NULL,
        TotalInput   DECIMAL(18,3)  NOT NULL,           -- total input produksi (semua jenis)
        TotalOutput  DECIMAL(18,3)  NOT NULL,           -- total output produksi
        BeratSaldo   DECIMAL(18,3)  NOT NULL,           -- porsi sisa input untuk jenis ini
        CreatedAt    DATETIME       NOT NULL CONSTRAINT DF_WashingSaldo_CreatedAt DEFAULT (GETDATE()),
        CONSTRAINT PK_WashingSaldo PRIMARY KEY (IdSaldo),
        CONSTRAINT UQ_WashingSaldo_Produksi_Jenis UNIQUE (NoProduksi, Kategori, IdJenis)
    );
    CREATE INDEX IX_WashingSaldo_Jenis ON dbo.WashingSaldo (Kategori, IdJenis);
END
GO

IF OBJECT_ID('dbo.TenggelamProduksiInputSaldo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksiInputSaldo (
        Id          INT IDENTITY(1,1) NOT NULL,
        NoProduksi  VARCHAR(50)    NOT NULL,           -- TenggelamProduksi_h.NoProduksi
        Kategori    VARCHAR(20)    NOT NULL,
        IdJenis     INT            NOT NULL,
        Berat       DECIMAL(18,3)  NOT NULL,
        CreatedAt   DATETIME       NOT NULL CONSTRAINT DF_TenggelamInputSaldo_CreatedAt DEFAULT (GETDATE()),
        CONSTRAINT PK_TenggelamProduksiInputSaldo PRIMARY KEY (Id)
    );
    CREATE INDEX IX_TenggelamInputSaldo_Jenis ON dbo.TenggelamProduksiInputSaldo (Kategori, IdJenis);
    CREATE INDEX IX_TenggelamInputSaldo_NoProduksi ON dbo.TenggelamProduksiInputSaldo (NoProduksi);
END
GO
