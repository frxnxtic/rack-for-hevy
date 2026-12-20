-- Resumable first read: per-template facts fetched from Hevy (Workers free plan: <= 50 subrequests per invocation).
-- equipment NULL = the template could not be read (deleted in Hevy).
CREATE TABLE welcome_cache (
  hevy_user_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  title TEXT,
  equipment TEXT,
  weights_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (hevy_user_id, template_id)
);
