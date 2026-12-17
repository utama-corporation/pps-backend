-- Modul Proses Tenggelam (sub Washing). Header/operator/QC/output mengikuti struktur Washing.
-- Input Tenggelam hanya dari saldo Washing (lihat TenggelamProduksiInputSaldo di V20261212100000).

IF OBJECT_ID('dbo.TenggelamProduksi_h', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksi_h (
        NoProduksi          VARCHAR(50)   NOT NULL,
        TglProduksi         DATE          NOT NULL,
        IdMesin             INT           NOT NULL,
        IdOperator          INT           NULL,
        OutputJenisId       INT           NULL,
        JamKerja            INT           NULL,
        Shift               INT           NULL,
        CreateBy            VARCHAR(100)  NULL,
        CheckBy1            VARCHAR(100)  NULL,
        CheckBy2            VARCHAR(100)  NULL,
        ApproveBy           VARCHAR(100)  NULL,
        JmlhAnggota         INT           NULL,
        Hadir               INT           NULL,
        HourMeter           DECIMAL(18,2) NULL,
        IsBlower            BIT           NULL,
        HourStart           TIME(7)       NULL,
        HourEnd             TIME(7)       NULL,
        IdRegu              INT           NULL,
        IsComplete          BIT           NOT NULL CONSTRAINT DF_TenggelamProduksi_h_IsComplete DEFAULT (0),
        SCVerifiedBy        INT           NULL,
        SCVerifiedAt        DATETIME2     NULL,
        PCVerifiedBy        INT           NULL,
        PCVerifiedAt        DATETIME2     NULL,
        DeptHeadVerifiedBy  INT           NULL,
        DeptHeadVerifiedAt  DATETIME2     NULL,
        CONSTRAINT PK_TenggelamProduksi_h PRIMARY KEY (NoProduksi)
    );
    CREATE INDEX IX_TenggelamProduksi_h_Tgl_Mesin ON dbo.TenggelamProduksi_h (TglProduksi, IdMesin);
END
GO

IF OBJECT_ID('dbo.TenggelamProduksiOperator_d', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksiOperator_d (
        Id          INT IDENTITY(1,1) NOT NULL,
        NoProduksi  VARCHAR(50) NOT NULL,
        IdOperator  INT         NOT NULL,
        CreatedAt   DATETIME    NOT NULL CONSTRAINT DF_TenggelamProduksiOperator_d_CreatedAt DEFAULT (GETDATE()),
        CONSTRAINT PK_TenggelamProduksiOperator_d PRIMARY KEY (Id),
        CONSTRAINT FK_TenggelamProduksiOperator_d_h FOREIGN KEY (NoProduksi) REFERENCES dbo.TenggelamProduksi_h (NoProduksi)
    );
END
GO

IF OBJECT_ID('dbo.TenggelamProduksiQc', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksiQc (
        Id             INT IDENTITY(1,1) NOT NULL,
        NoProduksi     NVARCHAR(50)  NOT NULL,
        IdMesin        INT           NULL,
        Keterangan     NVARCHAR(500) NULL,
        HourStart      VARCHAR(5)    NULL,
        DateTimeCreate DATETIME      NOT NULL CONSTRAINT DF_TenggelamProduksiQc_DateTimeCreate DEFAULT (GETDATE()),
        CONSTRAINT PK_TenggelamProduksiQc PRIMARY KEY (Id)
    );
END
GO

-- Output Tenggelam = label Washing biasa (Washing_h/_d), dihubungkan ke produksi lewat tabel ini.
IF OBJECT_ID('dbo.TenggelamProduksiOutput', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.TenggelamProduksiOutput (
        NoProduksi VARCHAR(50) NOT NULL,
        NoWashing  VARCHAR(50) NOT NULL,
        NoSak      INT         NOT NULL,
        CONSTRAINT PK_TenggelamProduksiOutput PRIMARY KEY (NoProduksi, NoWashing, NoSak),
        CONSTRAINT FK_TenggelamProduksiOutput_h FOREIGN KEY (NoProduksi) REFERENCES dbo.TenggelamProduksi_h (NoProduksi)
    );
    CREATE INDEX IX_TenggelamProduksiOutput_NoWashing ON dbo.TenggelamProduksiOutput (NoWashing, NoSak);
END
GO

-- Permission kunci / buka kunci
INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
SELECT v.NoPermission, v.Permission
FROM (VALUES
    ('produksi_tenggelam:lock',   'Kunci Produksi Tenggelam'),
    ('produksi_tenggelam:unlock', 'Buka Kunci Produksi Tenggelam')
) v (NoPermission, Permission)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList p WHERE p.NoPermission = v.NoPermission
);
GO
