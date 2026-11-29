-- Lifecycle history for existing PostgreSQL schema.
-- Retire/dismiss actions close current periods; they never delete entity/history rows.

ALTER TABLE tablets
    ADD COLUMN retired_at timestamptz,
    ADD COLUMN retirement_reason text;

UPDATE tablets SET retired_at = updated_at WHERE status = 'retired';

ALTER TABLE tablets
    ADD CONSTRAINT tablet_retirement_consistency CHECK (
        (status = 'retired' AND retired_at IS NOT NULL)
        OR (status <> 'retired' AND retired_at IS NULL)
    );

CREATE TABLE employee_employment_periods (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  uuid NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    status       text NOT NULL CHECK (status IN ('active', 'dismissed')),
    valid_from   timestamptz NOT NULL DEFAULT now(),
    valid_to     timestamptz,
    reason       text,
    recorded_at  timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE UNIQUE INDEX employee_one_current_employment_status
    ON employee_employment_periods(employee_id) WHERE valid_to IS NULL;
CREATE INDEX employee_employment_history
    ON employee_employment_periods(employee_id, valid_from DESC);

CREATE TABLE tablet_status_history (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tablet_id   uuid NOT NULL REFERENCES tablets(id) ON DELETE RESTRICT,
    status      text NOT NULL CHECK (status IN ('in_use', 'reserve', 'attention', 'broken', 'retired')),
    valid_from  timestamptz NOT NULL DEFAULT now(),
    valid_to    timestamptz,
    reason      text,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE UNIQUE INDEX tablet_one_current_status_period
    ON tablet_status_history(tablet_id) WHERE valid_to IS NULL;
CREATE INDEX tablet_status_history_timeline
    ON tablet_status_history(tablet_id, valid_from DESC);

-- Backfill a baseline status. This records current state; it does not invent
-- historical employment/asset events which were not captured by the old schema.
INSERT INTO employee_employment_periods (employee_id, status, valid_from, reason)
SELECT id,
       CASE WHEN is_active THEN 'active' ELSE 'dismissed' END,
       updated_at,
       'Текущий статус при установке схемы; более ранняя дата увольнения неизвестна'
FROM employees;

ALTER TABLE employees DROP COLUMN is_active;

INSERT INTO tablet_status_history (tablet_id, status, valid_from, reason)
SELECT id, status, created_at, 'Начальный статус при установке схемы'
FROM tablets;

CREATE VIEW active_tablets AS
SELECT t.*
FROM tablets t
WHERE t.status <> 'retired';

CREATE VIEW retired_tablets AS
SELECT t.*
FROM tablets t
WHERE t.status = 'retired';

CREATE VIEW active_employees AS
SELECT e.*, p.valid_from AS employment_started_at
FROM employees e
JOIN employee_employment_periods p ON p.employee_id = e.id
WHERE p.status = 'active' AND p.valid_to IS NULL;

CREATE VIEW dismissed_employees AS
SELECT e.*, p.valid_from AS dismissed_at, p.reason AS dismissal_reason
FROM employees e
JOIN employee_employment_periods p ON p.employee_id = e.id
WHERE p.status = 'dismissed' AND p.valid_to IS NULL;

