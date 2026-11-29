ALTER TABLE tablets DROP CONSTRAINT tablets_status_check;
ALTER TABLE tablets ADD CONSTRAINT tablets_status_check
    CHECK (status IN ('in_use', 'reserve', 'attention', 'repair', 'broken', 'retired'));

ALTER TABLE tablet_status_history DROP CONSTRAINT tablet_status_history_status_check;
ALTER TABLE tablet_status_history ADD CONSTRAINT tablet_status_history_status_check
    CHECK (status IN ('in_use', 'reserve', 'attention', 'repair', 'broken', 'retired'));
