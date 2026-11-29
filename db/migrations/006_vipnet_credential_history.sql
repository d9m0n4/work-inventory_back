CREATE TABLE vipnet_key_credential_versions (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    key_version_id    uuid NOT NULL REFERENCES vipnet_key_versions(id) ON DELETE RESTRICT,
    secret_ciphertext bytea NOT NULL,
    encryption_key_id text NOT NULL,
    valid_from        timestamptz NOT NULL DEFAULT now(),
    valid_to          timestamptz,
    changed_at        timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);

CREATE UNIQUE INDEX vipnet_key_credential_one_current
    ON vipnet_key_credential_versions(key_version_id) WHERE valid_to IS NULL;
CREATE INDEX vipnet_key_credential_history
    ON vipnet_key_credential_versions(key_version_id, valid_from DESC);

INSERT INTO vipnet_key_credential_versions(key_version_id, secret_ciphertext, encryption_key_id, valid_from)
SELECT id, secret_ciphertext, encryption_key_id, generated_at
FROM vipnet_key_versions;
