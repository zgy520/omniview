-- LOG-48: the append proof for a carried bookmark must bind to the actual
-- previous content version, not to carried_from (the original bookmark,
-- which may be several versions back after a manual confirmation).
-- review_basis_file_id is that previous version while needs_review = 2,
-- and the confirmed content itself once the position is trusted again.
-- Existing rows still awaiting review keep NULL: their predecessor cannot
-- be proven after the fact, so they stay flagged rather than risk a
-- wrong automatic clearance.
ALTER TABLE bookmarks ADD COLUMN review_basis_file_id TEXT;

UPDATE bookmarks SET review_basis_file_id = file_id WHERE needs_review = 0;
