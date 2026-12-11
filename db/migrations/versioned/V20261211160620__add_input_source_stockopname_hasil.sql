-- Sumber input hasil scan stock opname v2: 'scan' (kamera) / 'manual'
-- (ketikan). Dipakai untuk menegakkan otoritas input manual
-- (permission stockopname:manual-input) dan jejak auditnya.
-- Idempoten: aman dijalankan ulang / bila kolom sudah ada dari apply manual.
IF COL_LENGTH('dbo.StockOpnameHasilBahanBaku', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilBahanBaku ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilWashing', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilWashing ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilBroker', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilBroker ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilCrusher', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilCrusher ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilBonggolan', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilBonggolan ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilGilingan', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilGilingan ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilMixer', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilMixer ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilFurnitureWIP', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilFurnitureWIP ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilBarangJadi', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilBarangJadi ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilReject', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilReject ADD InputSource VARCHAR(10) NULL;
GO
IF COL_LENGTH('dbo.StockOpnameHasilBarangDagang', 'InputSource') IS NULL
    ALTER TABLE dbo.StockOpnameHasilBarangDagang ADD InputSource VARCHAR(10) NULL;
GO
