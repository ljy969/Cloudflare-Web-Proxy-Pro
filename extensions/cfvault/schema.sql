CREATE TABLE IF NOT EXISTS collections (
  name TEXT PRIMARY KEY,
  note TEXT DEFAULT '',
  created INTEGER
);
CREATE TABLE IF NOT EXISTS docs (
  col TEXT NOT NULL,
  id TEXT NOT NULL,
  j TEXT NOT NULL,
  created INTEGER,
  updated INTEGER,
  PRIMARY KEY (col, id)
);
CREATE INDEX IF NOT EXISTS idx_docs_col_updated ON docs (col, updated);
