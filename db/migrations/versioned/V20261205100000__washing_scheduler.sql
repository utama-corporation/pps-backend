CREATE TABLE dbo.WashingSchedule (
    Id int IDENTITY(1,1) NOT NULL CONSTRAINT PK_WashingSchedule PRIMARY KEY,
    ScheduleDate date NOT NULL,
    MachineId int NOT NULL,
    Spk nvarchar(60) NOT NULL,
    Product nvarchar(120) NOT NULL,
    TargetKg decimal(12,2) NOT NULL CHECK (TargetKg > 0),
    StartMinute int NOT NULL,
    EndMinute int NOT NULL,
    Revision int NOT NULL DEFAULT 1,
    PublishedAt datetime2 NULL,
    PublishedBy nvarchar(128) NULL,
    CONSTRAINT CK_WashingSchedule_Time CHECK (
        StartMinute >= 0 AND StartMinute < EndMinute AND EndMinute <= 1440
    )
);
CREATE INDEX IX_WashingSchedule_Date ON dbo.WashingSchedule
    (ScheduleDate, MachineId, StartMinute);

INSERT INTO dbo.MstPermissionList (NoPermission, Permission)
SELECT 'scheduler_washing:manage', 'Kelola dan terbitkan jadwal Washing'
WHERE NOT EXISTS (
    SELECT 1 FROM dbo.MstPermissionList WHERE NoPermission = 'scheduler_washing:manage'
);
