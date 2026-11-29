-- One administrator login for the first deployment; permissions can be added later.
CREATE TABLE app_users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    login         text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    is_active     boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE audit_log DROP CONSTRAINT audit_log_actor_id_fkey;
ALTER TABLE audit_log
    ADD CONSTRAINT audit_log_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES app_users(id) ON DELETE SET NULL;

ALTER TABLE employee_accounts DROP CONSTRAINT employee_accounts_employee_id_system_key;
ALTER TABLE employee_accounts
    ADD COLUMN closed_at timestamptz,
    ADD COLUMN close_reason text;
CREATE UNIQUE INDEX employee_account_one_open_per_system
    ON employee_accounts(employee_id, system) WHERE closed_at IS NULL;

ALTER TABLE account_password_versions RENAME TO account_credential_versions;
ALTER TABLE account_credential_versions ADD COLUMN login text NOT NULL DEFAULT '';
ALTER TABLE account_credential_versions ALTER COLUMN login DROP DEFAULT;
ALTER INDEX account_password_one_current RENAME TO account_credential_one_current;
ALTER TABLE employee_accounts DROP COLUMN login;
