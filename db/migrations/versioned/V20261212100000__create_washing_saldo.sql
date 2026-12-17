-- Saldo Washing: sisa input (input > output) yang terbentuk saat produksi washing dikunci (complete).
-- Saldo ini dipakai sebagai input di Proses Tenggelam.
-- Sisa saldo = BeratSaldo - SUM(TenggelamProduksiInputSaldo.Berat). Boleh negatif bila pemakaian melebihi saldo.

IF OBJECT_ID('dbo.WashingSaldo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.WashingSaldo (
        IdSaldo      INT IDENTITY(1,1) NOT NULL,
        NoProduksi   VARCHAR(50)    NOT NULL,           -- WashingProduksi_h.NoProduksi
        Tanggal      DATE           NOT NULL,           -- TglProduksi
        IdMesin      INT            NULL,
        TotalInput   DECIMAL(18,3)  NOT NULL CONSTRAINT DF_WashingSaldo_TotalInput  DEFAULT (0),
        TotalOutput  DECIMAL(18,3)  NOT NULL CONSTRAINT DF_WashingSaldo_TotalOutput DEFAULT (0),
        BeratSaldo   DECIMAL(18,3)  NOT NULL,           -- TotalInput - TotalOutput (> 0)
        CreatedAt    DATETIME       NOT NULL CONSTRAINT DF_WashingSaldo_CreatedAt DEFAULT (GETDATE()),
        CONSTRAINT PK_WashingSaldo PRIMARY KEY (IdSaldo),
        CONSTRAINT UQ_WashingSaldo_NoProduksi UNIQUE (NoProduksi)
    );
    CREATE INDEX IX_WashingSaldo_Tanggal_IdMesin ON dbo.WashingSaldo (Tanggal, IdMesin);
END
GO

-- Ledger pemakaian saldo oleh produksi Tenggelam
IF OBJECT_ID('dbo.TenggelamProduksiInputSaldo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksiInputSaldo (
        Id          INT IDENTITY(1,1) NOT NULL,
        NoProduksi  VARCHAR(50)    NOT NULL,           -- TenggelamProduksi_h.NoProduksi
        IdSaldo     INT            NOT NULL,
        Berat       DECIMAL(18,3)  NOT NULL,
        CreatedAt   DATETIME       NOT NULL CONSTRAINT DF_TenggelamInputSaldo_CreatedAt DEFAULT (GETDATE()),
        CONSTRAINT PK_TenggelamProduksiInputSaldo PRIMARY KEY (Id),
        CONSTRAINT FK_TenggelamInputSaldo_Saldo FOREIGN KEY (IdSaldo) REFERENCES dbo.WashingSaldo (IdSaldo)
    );
    CREATE INDEX IX_TenggelamInputSaldo_IdSaldo ON dbo.TenggelamProduksiInputSaldo (IdSaldo);
    CREATE INDEX IX_TenggelamInputSaldo_NoProduksi ON dbo.TenggelamProduksiInputSaldo (NoProduksi);
END
GO
