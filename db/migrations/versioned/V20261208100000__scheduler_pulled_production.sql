IF COL_LENGTH('dbo.WashingSchedule', 'PulledAt') IS NULL
    ALTER TABLE dbo.WashingSchedule ADD PulledAt datetime2 NULL;
IF COL_LENGTH('dbo.WashingSchedule', 'PulledBy') IS NULL
    ALTER TABLE dbo.WashingSchedule ADD PulledBy nvarchar(128) NULL;
IF COL_LENGTH('dbo.WashingSchedule', 'ProductionNo') IS NULL
    ALTER TABLE dbo.WashingSchedule ADD ProductionNo nvarchar(50) NULL;
