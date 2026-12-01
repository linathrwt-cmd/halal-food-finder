const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
 
// On Render, set the DB_PATH environment variable to something under your
// persistent disk's mount path (e.g. /var/data/halalfinder.sqlite).
// Locally, it just defaults to a file next to this script.
const dbPath = process.env.DB_PATH || path.join(__dirname, 'halalfinder.sqlite');
 
// Loud, unmissable startup diagnostics — check your Render logs after every
// deploy. This tells you definitively whether the app is pointing at your
// persistent disk, and whether it found existing data there.
const fileExistedBefore = fs.existsSync(dbPath);
console.log('========================================');
console.log('[DB STARTUP] Resolved DB_PATH env var:', process.env.DB_PATH || '(not set — using local default!)');
console.log('[DB STARTUP] Actual database file path:', dbPath);
console.log('[DB STARTUP] Did this file already exist on disk before this boot?', fileExistedBefore);
if (fileExistedBefore) {
  const stats = fs.statSync(dbPath);
  console.log('[DB STARTUP] Existing file size (bytes):', stats.size);
  console.log('[DB STARTUP] Existing file last modified:', stats.mtime.toISOString());
}
console.log('========================================');
 
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
// This app checks "does this user/place exist" manually before every
// insert — it never relies on the database to cascade or enforce FK
// integrity for us. Some SQLite builds enforce foreign keys by default,
// which caused real crashes here (during migrations and normal voting).
// Disabling it permanently removes that whole class of bugs.
db.pragma('foreign_keys = OFF');
 
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    is_email_verified INTEGER NOT NULL DEFAULT 0,
    is_id_verified INTEGER NOT NULL DEFAULT 0,
    verification_token TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
 
  CREATE TABLE IF NOT EXISTS places (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('restaurant','supermarket','butcher','coiffeur')),
    address TEXT NOT NULL,
    city TEXT NOT NULL,
    country TEXT NOT NULL DEFAULT '',
    details TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    confidence TEXT NOT NULL CHECK(confidence IN ('certified','community','self')),
    has_certificate INTEGER NOT NULL DEFAULT 0,
    latitude REAL,
    longitude REAL,
    submitted_by_user_id TEXT NOT NULL,
    submitted_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (submitted_by_user_id) REFERENCES users(id)
  );
 
  CREATE TABLE IF NOT EXISTS votes (
    place_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    vote_type TEXT NOT NULL CHECK(vote_type IN ('up','down')),
    weight INTEGER NOT NULL DEFAULT 1,
    voted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (place_id, user_id),
    FOREIGN KEY (place_id) REFERENCES places(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
 
  CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    place_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (place_id) REFERENCES places(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- "Currently visiting" presence. One row per user (their latest check-in
  -- replaces the previous one). starts_at / ends_at are UTC ISO-8601 strings
  -- so they compare correctly as plain text. Expired rows are simply ignored
  -- by queries and purged opportunistically — no cron job needed.
  CREATE TABLE IF NOT EXISTS visits (
    user_id TEXT PRIMARY KEY,
    place_id TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    is_visible INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_visits_place ON visits(place_id, starts_at, ends_at);
`);
 
// Safe migration for databases created before the `country` column existed.
// Harmless no-op if the column is already there.
try {
  db.exec("ALTER TABLE places ADD COLUMN country TEXT NOT NULL DEFAULT ''");
} catch (err) {
  // Column already exists — expected on every run after the first.
}

// Safe migration: add latitude/longitude for databases created before the
// map feature existed. Nullable — places without resolvable coordinates
// (yet) simply won't appear on the map. Harmless no-op if already present.
try {
  db.exec("ALTER TABLE places ADD COLUMN latitude REAL");
} catch (err) {
  // Column already exists — expected on every run after the first.
}
try {
  db.exec("ALTER TABLE places ADD COLUMN longitude REAL");
} catch (err) {
  // Column already exists — expected on every run after the first.
}

// Safe migration: add the "coiffeur" category to existing databases whose
// CHECK constraint predates it. SQLite can't ALTER a CHECK constraint
// directly, so this rebuilds the table and copies every row across by
// explicit column name. No-op if this database already allows 'coiffeur'.
const placesTableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='places'").get();
if (placesTableInfo && !placesTableInfo.sql.includes('coiffeur')) {
  const rebuildPlacesTable = db.transaction(() => {
    db.exec(`
      ALTER TABLE places RENAME TO places_old;

      CREATE TABLE places (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK(category IN ('restaurant','supermarket','butcher','coiffeur')),
        address TEXT NOT NULL,
        city TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT '',
        details TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        confidence TEXT NOT NULL CHECK(confidence IN ('certified','community','self')),
        has_certificate INTEGER NOT NULL DEFAULT 0,
        latitude REAL,
        longitude REAL,
        submitted_by_user_id TEXT NOT NULL,
        submitted_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (submitted_by_user_id) REFERENCES users(id)
      );

      INSERT INTO places
        (id, name, category, address, city, country, details, notes, confidence,
         has_certificate, latitude, longitude, submitted_by_user_id, submitted_by_name, created_at)
      SELECT
        id, name, category, address, city, country, details, notes, confidence,
        has_certificate, latitude, longitude, submitted_by_user_id, submitted_by_name, created_at
      FROM places_old;

      DROP TABLE places_old;
    `);
  });
  rebuildPlacesTable();
}
 
// One more loud diagnostic: how much data does this database actually have
// right now, at this exact moment of startup?
try {
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const placeCount = db.prepare('SELECT COUNT(*) as c FROM places').get().c;
  console.log(`[DB STARTUP] Row counts at boot — users: ${userCount}, places: ${placeCount}`);
} catch (err) {
  console.log('[DB STARTUP] Could not count rows (tables may be brand new):', err.message);
}
 
db.dbPath = dbPath; // exposed so server.js can offer downloads/backups of the real file
module.exports = db;
