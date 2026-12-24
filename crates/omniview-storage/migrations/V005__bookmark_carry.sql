-- ADR-022: bookmarks follow an address when the content behind it changes.
-- carried_from is the original bookmark, also across several changes in a row.
ALTER TABLE bookmarks ADD COLUMN carried_from TEXT;

-- 0 = position is trusted, 1 = the user has to check it,
-- 2 = flagged by the latest change only; proof of a pure append may still lift it.
ALTER TABLE bookmarks ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0
    CHECK (needs_review BETWEEN 0 AND 2);

-- Tombstones count: a carried bookmark deleted from a content never returns to it.
CREATE UNIQUE INDEX idx_bookmarks_carried ON bookmarks(file_id, carried_from)
    WHERE carried_from IS NOT NULL;
