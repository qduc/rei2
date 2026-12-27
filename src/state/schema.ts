// Small evidence objects live next to their metadata so a backup or rollback
// cannot split a claim from its sources. New releases append migrations.
export const migrations = [`
CREATE TABLE operator (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  mode TEXT NOT NULL CHECK (mode IN ('ready','paused','stopped')),
  mission INTEGER REFERENCES missions(id),
  reason TEXT NOT NULL,
  changed INTEGER NOT NULL
) STRICT;
CREATE TABLE missions (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
INSERT INTO operator VALUES(1, 'ready', NULL, 'No mission', 0);

CREATE TABLE work (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('once','message','mission','wake','feedback','surface')),
  prompt TEXT NOT NULL,
  mission INTEGER REFERENCES missions(id),
  parent INTEGER REFERENCES work(id),
  due INTEGER NOT NULL,
  created INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','blocked','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  started INTEGER,
  finished INTEGER,
  output TEXT,
  reason TEXT,
  depth INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX due_work ON work(status,due,id);
CREATE UNIQUE INDEX one_active ON work(status) WHERE status='running';

CREATE TABLE commands (
  actor TEXT NOT NULL,
  request TEXT NOT NULL,
  digest TEXT NOT NULL,
  command TEXT NOT NULL,
  result TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (actor,request)
) STRICT;
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  work INTEGER NOT NULL REFERENCES work(id),
  attempt INTEGER NOT NULL,
  type TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
CREATE INDEX event_work ON events(work,id);

CREATE TABLE charges (
  id INTEGER PRIMARY KEY,
  work INTEGER NOT NULL REFERENCES work(id),
  created INTEGER NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  micros INTEGER NOT NULL,
  settled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX spend_by_work ON charges(work);

CREATE TABLE actions (
  id INTEGER PRIMARY KEY,
  work INTEGER NOT NULL REFERENCES work(id),
  name TEXT NOT NULL,
  digest TEXT NOT NULL,
  created INTEGER NOT NULL,
  result TEXT,
  UNIQUE(work,name,digest)
) STRICT;
CREATE TABLE evidence (
  id INTEGER PRIMARY KEY,
  work INTEGER NOT NULL REFERENCES work(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  content TEXT NOT NULL,
  digest TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
CREATE INDEX evidence_work ON evidence(work,id);
CREATE TABLE findings (
  id INTEGER PRIMARY KEY,
  work INTEGER NOT NULL REFERENCES work(id),
  claim TEXT NOT NULL,
  caveats TEXT NOT NULL,
  sources TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
`, `
CREATE TABLE surfaces (
  id INTEGER PRIMARY KEY REFERENCES evidence(id),
  active INTEGER REFERENCES versions(id),
  enabled INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE TABLE versions (
  id INTEGER PRIMARY KEY,
  surface INTEGER NOT NULL REFERENCES surfaces(id),
  work INTEGER NOT NULL REFERENCES work(id),
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  events TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
CREATE INDEX surface_versions ON versions(surface,id);
CREATE TABLE feedback (
  event TEXT PRIMARY KEY,
  surface INTEGER NOT NULL REFERENCES surfaces(id),
  version INTEGER NOT NULL REFERENCES versions(id),
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
CREATE INDEX recent_feedback ON feedback(surface,created);
`, `
ALTER TABLE work ADD COLUMN interruption TEXT CHECK (interruption IN ('pause','stop'));
`, `
CREATE TABLE reconciliations (
  charge INTEGER PRIMARY KEY REFERENCES charges(id),
  reference TEXT NOT NULL,
  created INTEGER NOT NULL,
  reservedInput INTEGER NOT NULL,
  reservedOutput INTEGER NOT NULL,
  reservedMicros INTEGER NOT NULL
) STRICT;
`, `
-- Preserve the original debit and applied rates when changing an accounting estimate.
CREATE TABLE charge_pricing (
  charge INTEGER PRIMARY KEY REFERENCES charges(id),
  sourceEvent INTEGER UNIQUE REFERENCES events(id),
  cachedInput INTEGER NOT NULL CHECK(cachedInput>=0),
  cacheWrite INTEGER CHECK(cacheWrite>=0),
  previousMicros INTEGER NOT NULL CHECK(previousMicros>=0),
  effectiveMicros INTEGER NOT NULL CHECK(effectiveMicros>=0),
  rates TEXT NOT NULL,
  created INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('settlement','historical'))
) STRICT;
`, `
-- A separately reviewed tariff leaves every earlier accounting record intact.
CREATE TABLE charge_rate_reviews (
  charge INTEGER PRIMARY KEY REFERENCES charge_pricing(charge),
  previousMicros INTEGER NOT NULL CHECK(previousMicros>=0),
  effectiveMicros INTEGER NOT NULL CHECK(effectiveMicros>=0),
  rates TEXT NOT NULL,
  reference TEXT NOT NULL,
  created INTEGER NOT NULL
) STRICT;
`];
