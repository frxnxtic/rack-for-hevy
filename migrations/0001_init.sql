CREATE TABLE users (
  hevy_user_id TEXT PRIMARY KEY,
  username TEXT,
  weight_unit TEXT NOT NULL DEFAULT 'kg',
  access_enc TEXT,
  refresh_enc TEXT,
  access_expires_at INTEGER,
  refresh_lock_until INTEGER,
  created_at INTEGER
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  hevy_user_id TEXT,
  expires_at INTEGER
);

CREATE TABLE equipment (
  id TEXT PRIMARY KEY,
  hevy_user_id TEXT,
  name TEXT,
  spec_json TEXT
);

CREATE TABLE exercise_equipment (
  hevy_user_id TEXT,
  exercise_template_id TEXT,
  equipment_id TEXT,
  PRIMARY KEY (hevy_user_id, exercise_template_id)
);

CREATE TABLE managed_routines (
  hevy_user_id TEXT,
  routine_id TEXT,
  enabled INTEGER,
  last_workout_start TEXT,
  PRIMARY KEY (hevy_user_id, routine_id)
);

CREATE TABLE progress_state (
  hevy_user_id TEXT,
  routine_id TEXT,
  position INTEGER,
  exercise_template_id TEXT,
  base_lower INTEGER,
  base_upper INTEGER,
  miss_streak INTEGER,
  range_extended INTEGER,
  PRIMARY KEY (hevy_user_id, routine_id, position)
);

CREATE TABLE events (
  workout_id TEXT,
  hevy_user_id TEXT,
  status TEXT,
  attempts INTEGER,
  received_at INTEGER,
  PRIMARY KEY (hevy_user_id, workout_id)
);

CREATE TABLE changes (
  id TEXT PRIMARY KEY,
  hevy_user_id TEXT,
  routine_id TEXT,
  workout_id TEXT,
  created_at INTEGER,
  items_json TEXT,
  undone_at INTEGER
);
