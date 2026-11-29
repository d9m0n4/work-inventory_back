-- In the 23.12.2025 inventory, “Списан” and “Ремонт” in the name column
-- are tablet states, not employees. Preserve the mistaken records as history
-- while removing them from the active employee registry.
CREATE TEMP TABLE incorrect_status_employees ON COMMIT DROP AS
SELECT e.id AS employee_id,
       lower(btrim(e.full_name)) AS status_label,
       CASE lower(btrim(e.full_name))
           WHEN 'списан' THEN 'retired'
           WHEN 'ремонт' THEN 'repair'
       END AS tablet_status
FROM employees e
JOIN departments d ON d.id = e.department_id
WHERE lower(btrim(e.full_name)) IN ('списан', 'ремонт')
  AND d.name = 'Яранск';

CREATE TEMP TABLE incorrect_status_tablets ON COMMIT DROP AS
SELECT DISTINCT ta.tablet_id,
       ie.status_label,
       ie.tablet_status
FROM tablet_assignments ta
JOIN incorrect_status_employees ie ON ie.employee_id = ta.employee_id
WHERE ta.returned_at IS NULL;

UPDATE vipnet_key_versions kv
SET status = 'available'
WHERE kv.id IN (
    SELECT ka.key_version_id
    FROM vipnet_key_assignments ka
    JOIN incorrect_status_tablets it ON it.tablet_id = ka.tablet_id
    WHERE ka.returned_at IS NULL
);

UPDATE vipnet_key_assignments ka
SET returned_at = GREATEST(clock_timestamp(), ka.assigned_at + interval '1 microsecond'),
    note = 'Исправлено: в исходном реестре состояние планшета было импортировано как ФИО'
WHERE ka.returned_at IS NULL
  AND ka.tablet_id IN (SELECT tablet_id FROM incorrect_status_tablets);

UPDATE tablet_assignments ta
SET returned_at = GREATEST(clock_timestamp(), ta.assigned_at + interval '1 microsecond'),
    note = 'Исправлено: значение «' || ie.status_label || '» в исходном реестре — состояние планшета, не ФИО'
FROM incorrect_status_employees ie
WHERE ta.employee_id = ie.employee_id
  AND ta.returned_at IS NULL;

UPDATE tablets t
SET status = it.tablet_status,
    retired_at = CASE WHEN it.tablet_status = 'retired' THEN COALESCE(t.retired_at, t.created_at) ELSE NULL END,
    retirement_reason = CASE WHEN it.tablet_status = 'retired' THEN 'Списан согласно реестру на 23.12.2025' ELSE NULL END,
    updated_at = now()
FROM incorrect_status_tablets it
WHERE t.id = it.tablet_id
  AND NOT EXISTS (
      SELECT 1 FROM tablet_assignments other
      WHERE other.tablet_id = t.id AND other.returned_at IS NULL
  );

UPDATE tablet_status_history h
SET status = it.tablet_status,
    reason = CASE it.tablet_status
        WHEN 'retired' THEN 'Списан согласно реестру на 23.12.2025'
        ELSE 'Отметка «ремонт» в реестре на 23.12.2025'
    END
FROM incorrect_status_tablets it
WHERE h.tablet_id = it.tablet_id
  AND h.valid_to IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM tablet_assignments other
      WHERE other.tablet_id = h.tablet_id AND other.returned_at IS NULL
  );

UPDATE account_credential_versions
SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 microsecond')
WHERE valid_to IS NULL
  AND account_id IN (
      SELECT id FROM employee_accounts
      WHERE employee_id IN (SELECT employee_id FROM incorrect_status_employees)
  );

UPDATE employee_accounts
SET closed_at = GREATEST(clock_timestamp(), created_at + interval '1 microsecond'),
    close_reason = 'Ошибочно создано: значение в исходном реестре обозначало состояние планшета',
    updated_at = now()
WHERE closed_at IS NULL
  AND employee_id IN (SELECT employee_id FROM incorrect_status_employees);

UPDATE employee_employment_periods p
SET valid_to = now(),
    reason = 'Ошибочная запись импорта: значение «' || ie.status_label || '» обозначало состояние планшета'
FROM incorrect_status_employees ie
WHERE p.employee_id = ie.employee_id
  AND p.valid_to IS NULL;

INSERT INTO employee_employment_periods(employee_id, status, valid_from, reason)
SELECT employee_id, 'dismissed', now(),
       'Ошибочная запись импорта: значение «' || status_label || '» обозначало состояние планшета'
FROM incorrect_status_employees;

INSERT INTO audit_log(entity_type, entity_id, action, changes)
SELECT 'tablet', t.id, 'updated',
       jsonb_build_object('status', jsonb_build_object('old', 'in_use', 'new', it.tablet_status),
                          'reason', 'Исправление импорта исходного реестра')
FROM incorrect_status_tablets it
JOIN tablets t ON t.id = it.tablet_id
WHERE t.status = it.tablet_status;
