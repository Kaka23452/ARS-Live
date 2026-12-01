// Sets up the ARS Live SQLite database from scratch.
//
// WARNING — SOURCE OF TRUTH: lib/database.ts is the schema the app
// actually uses (getDb() creates/migrates it on boot). This script used
// to define a stale, diverged schema (only videos/streams/activity_logs
// — no users table, no overlays table, no user_id columns), so a DB
// created with it had to be migrated by the app anyway. It is now kept
// in sync with lib/database.ts by hand: whenever the schema in
// lib/database.ts changes, update this file too, or delete this file and
// let the app create the DB on first boot (getDb() also seeds the admin
// user from AUTH_PASSWORD — this script does NOT do that, so a DB made
// here still gets its admin user from the app on first start).
//
// The tables below mirror lib/database.ts, including the columns that
// database.ts adds via ALTER TABLE for existing DBs (user_id,
// updated_at, users.status/last_login_at, overlays width/height/
// custom_css/fit_to_screen) — a fresh DB gets them inline in the
// CREATE TABLE instead. The user_id indexes from database.ts are
// included as well.

const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const dbPath = path.resolve(process.env.DATABASE_PATH || './data/streams.db');
const dbDir = path.dirname(dbPath);

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  // Same pragmas the app sets in lib/database.ts: WAL + busy_timeout so
  // concurrent readers/writers don't hit SQLITE_BUSY, foreign_keys=ON so
  // the REFERENCES below are actually enforced.
  db.run('PRAGMA journal_mode=WAL;');
  db.run('PRAGMA busy_timeout=5000;');
  db.run('PRAGMA foreign_keys=ON;');

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT,
      role TEXT DEFAULT 'user',
      status TEXT DEFAULT 'active',
      last_login_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      thumbnail_path TEXT,
      duration INTEGER,
      file_size INTEGER,
      user_id INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS streams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      video_id INTEGER REFERENCES videos(id),
      rtmp_url TEXT NOT NULL,
      quality TEXT DEFAULT '720p',
      loop_enabled BOOLEAN DEFAULT 1,
      status TEXT DEFAULT 'stopped',
      pid INTEGER,
      started_at DATETIME,
      error_message TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS overlays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      html_dir TEXT NOT NULL,
      html_filename TEXT NOT NULL,
      html_original_name TEXT NOT NULL,
      music_filename TEXT,
      music_original_name TEXT,
      rtmp_url TEXT NOT NULL,
      quality TEXT DEFAULT '720p',
      width INTEGER DEFAULT 1920,
      height INTEGER DEFAULT 1080,
      custom_css TEXT DEFAULT '',
      fit_to_screen INTEGER DEFAULT 1,
      status TEXT DEFAULT 'stopped',
      pid INTEGER,
      started_at DATETIME,
      error_message TEXT,
      user_id INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      details TEXT,
      user_id INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run('CREATE INDEX IF NOT EXISTS idx_videos_user_id ON videos(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_streams_user_id ON streams(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_overlays_user_id ON overlays(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_activity_logs_user_id ON activity_logs(user_id)');

  console.log('Database tables created successfully!');
});

db.close();
