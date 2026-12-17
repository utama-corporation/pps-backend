-- ================================================================
-- Migration: Bongkar Susun v2 - label Barang Dagang (BD.) sebagai input/output
-- ================================================================
-- Menambah tiga tabel pemetaan agar bongkar-susun-v2 bisa memakai dan
-- menerbitkan label barang dagang (dbo.BarangDagang, prefix "BD."):
--
--   BongkarSusunInputBarangDagang        (NoBongkarSusun, NoBarangDagang)
--   BongkarSusunOutputBarangDagang       (NoBongkarSusun, NoBarangDagang)
--   BongkarSusunInputBarangDagangPartial (NoBongkarSusun, NoBarangDagangPartial)
--
-- Pola sama dengan reject / barangJadi: tabel input menyimpan labelnya saja,
-- sedangkan qty yang benar-benar terpakai siklus ini disimpan di
-- dbo.BarangDagangPartial (prefix "BO.") yang ditautkan lewat tabel link.
--
--   - label sekali pakai penuh, tidak pernah dipecah -> tanpa baris link,
--     qty terpakai = BarangDagang.Qty
--   - label yang sudah pernah dipecah / dipakai sebagian -> ada baris link,
--     qty terpakai = SUM(BarangDagangPartial.Qty) milik baris itu
--
-- NoBarangDagang di tabel input/output varchar(50) — HARUS sama panjang dengan
-- BarangDagang.NoBarangDagang (varchar(50)) karena ada FK ke PK_BarangDagang.
-- NoBarangDagangPartial varchar(13) mengikuti BarangDagangPartial.
-- Tabel partial TIDAK diberi FK (PK-nya komposit, pola yang sama dengan reject);
-- integritas dijaga urutan delete di service.
--
-- Idempotent: guard OBJECT_ID.
-- ================================================================

IF OBJECT_ID('dbo.BongkarSusunInputBarangDagang', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[BongkarSusunInputBarangDagang] (
        [NoBongkarSusun] VARCHAR(13) NOT NULL,
        [NoBarangDagang] VARCHAR(50) NOT NULL,

        CONSTRAINT [PK_BongkarSusunInputBarangDagang]
            PRIMARY KEY CLUSTERED ([NoBongkarSusun] ASC, [NoBarangDagang] ASC),

        CONSTRAINT [FK_BongkarSusunInputBarangDagang_BongkarSusun_h]
            FOREIGN KEY ([NoBongkarSusun])
            REFERENCES [dbo].[BongkarSusun_h] ([NoBongkarSusun]),

        CONSTRAINT [FK_BongkarSusunInputBarangDagang_BarangDagang]
            FOREIGN KEY ([NoBarangDagang])
            REFERENCES [dbo].[BarangDagang] ([NoBarangDagang])
    );
END
GO

IF OBJECT_ID('dbo.BongkarSusunOutputBarangDagang', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[BongkarSusunOutputBarangDagang] (
        [NoBongkarSusun] VARCHAR(13) NOT NULL,
        [NoBarangDagang] VARCHAR(50) NOT NULL,

        CONSTRAINT [PK_BongkarSusunOutputBarangDagang]
            PRIMARY KEY CLUSTERED ([NoBongkarSusun] ASC, [NoBarangDagang] ASC),

        CONSTRAINT [FK_BongkarSusunOutputBarangDagang_BongkarSusun_h]
            FOREIGN KEY ([NoBongkarSusun])
            REFERENCES [dbo].[BongkarSusun_h] ([NoBongkarSusun]),

        CONSTRAINT [FK_BongkarSusunOutputBarangDagang_BarangDagang]
            FOREIGN KEY ([NoBarangDagang])
            REFERENCES [dbo].[BarangDagang] ([NoBarangDagang])
    );
END
GO

IF OBJECT_ID('dbo.BongkarSusunInputBarangDagangPartial', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[BongkarSusunInputBarangDagangPartial] (
        [NoBongkarSusun]        VARCHAR(13) NOT NULL,
        [NoBarangDagangPartial] VARCHAR(13) NOT NULL,

        CONSTRAINT [PK_BongkarSusunInputBarangDagangPartial]
            PRIMARY KEY CLUSTERED ([NoBongkarSusun] ASC, [NoBarangDagangPartial] ASC),

        CONSTRAINT [FK_BongkarSusunInputBarangDagangPartial_BongkarSusun_h]
            FOREIGN KEY ([NoBongkarSusun])
            REFERENCES [dbo].[BongkarSusun_h] ([NoBongkarSusun])
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_BongkarSusunInputBarangDagang_NoBarangDagang'
                 AND object_id = OBJECT_ID('dbo.BongkarSusunInputBarangDagang'))
BEGIN
    CREATE NONCLUSTERED INDEX [IX_BongkarSusunInputBarangDagang_NoBarangDagang]
        ON [dbo].[BongkarSusunInputBarangDagang] ([NoBarangDagang] ASC);
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_BongkarSusunOutputBarangDagang_NoBarangDagang'
                 AND object_id = OBJECT_ID('dbo.BongkarSusunOutputBarangDagang'))
BEGIN
    CREATE NONCLUSTERED INDEX [IX_BongkarSusunOutputBarangDagang_NoBarangDagang]
        ON [dbo].[BongkarSusunOutputBarangDagang] ([NoBarangDagang] ASC);
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_BongkarSusunInputBarangDagangPartial_NoBarangDagangPartial'
                 AND object_id = OBJECT_ID('dbo.BongkarSusunInputBarangDagangPartial'))
BEGIN
    CREATE NONCLUSTERED INDEX [IX_BongkarSusunInputBarangDagangPartial_NoBarangDagangPartial]
        ON [dbo].[BongkarSusunInputBarangDagangPartial] ([NoBarangDagangPartial] ASC);
END
GO
