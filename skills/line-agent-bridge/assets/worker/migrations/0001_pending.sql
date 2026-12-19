CREATE TABLE pending_events (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  received_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
