-- PostgreSQL 15+. Secret values are encrypted by the application before insertion.
-- Encryption keys must be kept outside PostgreSQL (for example, in a secrets manager).

CREATE TABLE departments (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name        text NOT NULL UNIQUE,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE employees (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name     text NOT NULL,
    position      text,
    department_id bigint REFERENCES departments(id) ON DELETE RESTRICT,
    is_active     boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tablets (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    brand             text NOT NULL,
    model             text NOT NULL,
    serial_number     text UNIQUE,
    inventory_number text UNIQUE,
    department_id    bigint REFERENCES departments(id) ON DELETE RESTRICT,
    sim               text,
    status            text NOT NULL DEFAULT 'in_use'
                      CHECK (status IN ('in_use', 'reserve', 'attention', 'broken', 'retired')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Immutable password versions. Close the previous period and insert a new row on change.
CREATE TABLE tablet_password_versions (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tablet_id         uuid NOT NULL REFERENCES tablets(id) ON DELETE RESTRICT,
    secret_ciphertext bytea NOT NULL,
    encryption_key_id text NOT NULL,
    valid_from        timestamptz NOT NULL DEFAULT now(),
    valid_to          timestamptz,
    changed_at        timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE UNIQUE INDEX tablet_password_one_current
    ON tablet_password_versions(tablet_id) WHERE valid_to IS NULL;

-- One account of each system per employee; credentials are versioned separately.
CREATE TABLE employee_accounts (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    system      text NOT NULL CHECK (system IN ('EAIS', 'EISDU')),
    login       text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (employee_id, system)
);

CREATE TABLE account_password_versions (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id        uuid NOT NULL REFERENCES employee_accounts(id) ON DELETE RESTRICT,
    secret_ciphertext bytea NOT NULL,
    encryption_key_id text NOT NULL,
    valid_from        timestamptz NOT NULL DEFAULT now(),
    valid_to          timestamptz,
    changed_at        timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE UNIQUE INDEX account_password_one_current
    ON account_password_versions(account_id) WHERE valid_to IS NULL;

-- A logical key can be re-issued; each issue date creates a distinct version.
CREATE TABLE vipnet_keys (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name                  text NOT NULL UNIQUE,
    reference_user_label  text,
    created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vipnet_key_versions (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    key_id            uuid NOT NULL REFERENCES vipnet_keys(id) ON DELETE RESTRICT,
    generated_at      timestamptz NOT NULL,
    valid_until       timestamptz,
    secret_ciphertext bytea NOT NULL,
    encryption_key_id text NOT NULL,
    source_file       text,
    source_file_mtime timestamptz,
    status            text NOT NULL DEFAULT 'available'
                      CHECK (status IN ('available', 'defective', 'retired')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (key_id, generated_at),
    CHECK (valid_until IS NULL OR valid_until > generated_at)
);

-- Historical ownership. End the current row and insert a new row in one transaction
-- when issuing, returning, or transferring a tablet.
CREATE TABLE tablet_assignments (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tablet_id   uuid NOT NULL REFERENCES tablets(id) ON DELETE RESTRICT,
    employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    assigned_at timestamptz NOT NULL DEFAULT now(),
    returned_at timestamptz,
    note        text,
    CHECK (returned_at IS NULL OR returned_at > assigned_at)
);
CREATE UNIQUE INDEX tablet_one_current_employee
    ON tablet_assignments(tablet_id) WHERE returned_at IS NULL;
CREATE UNIQUE INDEX employee_one_current_tablet
    ON tablet_assignments(employee_id) WHERE returned_at IS NULL;
CREATE INDEX tablet_assignments_employee_history
    ON tablet_assignments(employee_id, assigned_at DESC);

-- Key versions are assigned independently from tablets, so replacement does not
-- rewrite key identity or lose previous assignments.
CREATE TABLE vipnet_key_assignments (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    key_version_id    uuid NOT NULL REFERENCES vipnet_key_versions(id) ON DELETE RESTRICT,
    tablet_id         uuid NOT NULL REFERENCES tablets(id) ON DELETE RESTRICT,
    assigned_at       timestamptz NOT NULL DEFAULT now(),
    returned_at       timestamptz,
    note              text,
    CHECK (returned_at IS NULL OR returned_at > assigned_at)
);
CREATE UNIQUE INDEX vipnet_version_one_current_tablet
    ON vipnet_key_assignments(key_version_id) WHERE returned_at IS NULL;
CREATE UNIQUE INDEX tablet_one_current_vipnet_version
    ON vipnet_key_assignments(tablet_id) WHERE returned_at IS NULL;
CREATE INDEX vipnet_assignments_tablet_history
    ON vipnet_key_assignments(tablet_id, assigned_at DESC);

-- General change log stores metadata/diffs, never plaintext secrets or ciphertext.
CREATE TABLE audit_log (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_type text NOT NULL,
    entity_id   uuid NOT NULL,
    action      text NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'assigned', 'returned')),
    changed_at  timestamptz NOT NULL DEFAULT now(),
    actor_id    uuid REFERENCES employees(id) ON DELETE SET NULL,
    changes     jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_entity_history
    ON audit_log(entity_type, entity_id, changed_at DESC);

