CREATE TABLE reading_epochs (
    device_id TEXT PRIMARY KEY NOT NULL,
    write_epoch INTEGER NOT NULL CHECK (write_epoch BETWEEN 1 AND 9007199254740991)
);

ALTER TABLE reading_states ADD COLUMN write_epoch INTEGER NOT NULL DEFAULT 0
    CHECK (write_epoch BETWEEN 0 AND 9007199254740991);
ALTER TABLE reading_states ADD COLUMN action_seq INTEGER NOT NULL DEFAULT 0
    CHECK (action_seq BETWEEN 0 AND 9007199254740991);

-- Both a normal save and a file-identity merge replace an entire snapshot.
-- Never refresh timestamps or emit a change for an old/duplicate operation.
CREATE TRIGGER reading_state_order
BEFORE UPDATE OF write_epoch, action_seq, anchor_json, zoom_scale, view_state_json ON reading_states
WHEN (NEW.write_epoch, NEW.action_seq) <= (OLD.write_epoch, OLD.action_seq)
BEGIN
    SELECT RAISE(ABORT, 'reading_order_conflict')
    WHERE NEW.write_epoch > 0
      AND (NEW.write_epoch, NEW.action_seq) = (OLD.write_epoch, OLD.action_seq)
      AND (NEW.anchor_json, NEW.zoom_scale, NEW.view_state_json)
          IS NOT (OLD.anchor_json, OLD.zoom_scale, OLD.view_state_json);
    SELECT RAISE(IGNORE);
END;
