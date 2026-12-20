-- Per-routine lease: serialises webhook processing and undo (GET routine -> PUT -> state).
ALTER TABLE managed_routines ADD COLUMN busy_until INTEGER;
ALTER TABLE managed_routines ADD COLUMN busy_owner TEXT;
