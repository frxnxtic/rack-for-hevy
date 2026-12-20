-- Set once the routine PUT of a change card is confirmed; NULL = written before the PUT, not yet confirmed.
-- Feed and Undo must ignore rows where applied_at IS NULL.
ALTER TABLE changes ADD COLUMN applied_at INTEGER;
-- When the event was moved to processing; lets the cron reclaim events whose worker died.
ALTER TABLE events ADD COLUMN claimed_at INTEGER;
