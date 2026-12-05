-- ================================================================
-- Migration: Add IsDiscontinue ke 11 master item (Master Barang)
-- ================================================================
-- Barang discontinue tidak boleh ditambah stok/label barunya. Label lama
-- tetap bisa dipakai, karena itu flag ini TERPISAH dari Enable/IsEnable.
-- Data lama = 0 (tidak discontinue).

ALTER TABLE [dbo].[MstBahanBaku] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstBahanBaku_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstWashing] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstWashing_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstBroker] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstBroker_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstCrusher] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstCrusher_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstGilingan] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstGilingan_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstBonggolan] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstBonggolan_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstMixer] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstMixer_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstCabinetWIP] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstCabinetWIP_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstBarangJadi] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstBarangJadi_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstBarangDagang] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstBarangDagang_IsDiscontinue DEFAULT 0;
ALTER TABLE [dbo].[MstCabinetMaterial] ADD IsDiscontinue BIT NOT NULL CONSTRAINT DF_MstCabinetMaterial_IsDiscontinue DEFAULT 0;
GO
