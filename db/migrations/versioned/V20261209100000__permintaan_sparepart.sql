-- Permintaan sparepart untuk Retur V3 yang DIGANTI (pengganti form kertas
-- "Form Permintaan Sparepart Kabinet"). Alur: MENUNGGU -> DISETUJUI ->
-- DISERAHKAN, atau MENUNGGU -> DITOLAK -> (diperbaiki) -> MENUNGGU.
-- Tabel retur yang sudah ada tidak diubah; hubungan lewat NoRetur dan
-- IdItem (BJReturV3Item_d).

CREATE TABLE dbo.PermintaanSparepart_h (
    NoPermintaan   varchar(20)   NOT NULL CONSTRAINT PK_PermintaanSparepart_h PRIMARY KEY,
    Tanggal        date          NOT NULL,
    NoRetur        varchar(50)   NOT NULL,
    Status         varchar(12)   NOT NULL CONSTRAINT DF_PermintaanSparepart_h_Status DEFAULT ('MENUNGGU'),
    Keterangan     nvarchar(500) NULL,
    CreateBy       varchar(100)  NOT NULL,
    CreatedAt      datetime2     NOT NULL CONSTRAINT DF_PermintaanSparepart_h_CreatedAt DEFAULT (SYSDATETIME()),
    UpdatedAt      datetime2     NULL,
    ApprovedBy     varchar(100)  NULL,
    ApprovedAt     datetime2     NULL,
    RejectedBy     varchar(100)  NULL,
    RejectedAt     datetime2     NULL,
    CatatanTolak   nvarchar(500) NULL,
    DiserahkanBy   varchar(100)  NULL,
    DiserahkanAt   datetime2     NULL,
    NamaPenerima   nvarchar(100) NULL,
    CONSTRAINT CK_PermintaanSparepart_h_Status
        CHECK (Status IN ('MENUNGGU', 'DISETUJUI', 'DITOLAK', 'DISERAHKAN'))
);
GO

CREATE INDEX IX_PermintaanSparepart_h_NoRetur ON dbo.PermintaanSparepart_h (NoRetur);
CREATE INDEX IX_PermintaanSparepart_h_Status ON dbo.PermintaanSparepart_h (Status, Tanggal);
GO

CREATE TABLE dbo.PermintaanSparepart_d (
    NoPermintaan varchar(20) NOT NULL
        CONSTRAINT FK_PermintaanSparepart_d_h REFERENCES dbo.PermintaanSparepart_h (NoPermintaan)
        ON DELETE CASCADE,
    IdItem       int         NOT NULL,
    Qty          int         NOT NULL CONSTRAINT CK_PermintaanSparepart_d_Qty CHECK (Qty > 0),
    CONSTRAINT PK_PermintaanSparepart_d PRIMARY KEY (NoPermintaan, IdItem)
);
GO

CREATE INDEX IX_PermintaanSparepart_d_IdItem ON dbo.PermintaanSparepart_d (IdItem);
GO

INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
SELECT v.NoPermission, v.Permission
FROM (VALUES
    ('sparepart:request', 'Buat permintaan sparepart retur'),
    ('sparepart:approve', 'Setujui dan serahkan permintaan sparepart')
) AS v(NoPermission, Permission)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList p WHERE p.NoPermission = v.NoPermission
);
