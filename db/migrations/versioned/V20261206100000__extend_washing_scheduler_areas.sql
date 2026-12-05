-- Existing records belong to Washing and retain their IDs, revisions and status.
ALTER TABLE dbo.WashingSchedule ADD Area varchar(7) NOT NULL
    CONSTRAINT DF_WashingSchedule_Area DEFAULT ('washing') WITH VALUES;
GO

ALTER TABLE dbo.WashingSchedule ADD CONSTRAINT CK_WashingSchedule_Area
    CHECK (Area IN ('washing', 'broker', 'mixer', 'inject'));
GO

DECLARE @targetCheck sysname;
SELECT @targetCheck = name
FROM sys.check_constraints
WHERE parent_object_id = OBJECT_ID('dbo.WashingSchedule')
  AND parent_column_id = COLUMNPROPERTY(parent_object_id, 'TargetKg', 'ColumnId');

IF @targetCheck IS NOT NULL
BEGIN
    DECLARE @dropTargetCheck nvarchar(max) =
        N'ALTER TABLE dbo.WashingSchedule DROP CONSTRAINT ' + QUOTENAME(@targetCheck);
    EXEC sys.sp_executesql @dropTargetCheck;
END;
GO

EXEC sys.sp_rename 'dbo.WashingSchedule.TargetKg', 'TargetQuantity', 'COLUMN';
GO

ALTER TABLE dbo.WashingSchedule ADD CONSTRAINT CK_WashingSchedule_TargetQuantity
    CHECK (TargetQuantity > 0);
GO

DROP INDEX IX_WashingSchedule_Date ON dbo.WashingSchedule;
CREATE INDEX IX_WashingSchedule_AreaDate ON dbo.WashingSchedule
    (Area, ScheduleDate, MachineId, StartMinute);
GO

INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
SELECT v.NoPermission, v.Permission
FROM (VALUES
    ('scheduler_broker:manage', 'Kelola dan terbitkan jadwal Broker'),
    ('scheduler_mixer:manage', 'Kelola dan terbitkan jadwal Mixer'),
    ('scheduler_inject:manage', 'Kelola dan terbitkan jadwal Inject')
) AS v(NoPermission, Permission)
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList p WHERE p.NoPermission = v.NoPermission
);
