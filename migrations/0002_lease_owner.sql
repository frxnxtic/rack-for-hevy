-- Unique token of whoever holds the refresh lease; release/save only act on their own lease.
ALTER TABLE users ADD COLUMN refresh_lock_owner TEXT;
