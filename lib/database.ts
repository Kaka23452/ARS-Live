import { open, Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs/promises';
import { config } from './config';

let db: Database | null = null;

// Single in-flight open: concurrent first calls share one open +
// migrations instead of each opening the DB and migrating on its own.
let dbPromise: Promise<Database> | null = null;

export async function getDb(): Promise<Database> {
  if (db) return db;
  if (!dbPromise) {
    dbPromise = initDb().catch((err) => {
      // Don't cache the failure — a later call retries the open.
      db = null;
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

async function initDb(): Promise<Database> {
  // Production guard: a relative DATABASE_PATH resolves inside
  // .next/standalone (standalone output), and `npm run build` wipes
  // .next/ — a relative path can delete the production DB on rebuild.
  // There is no other production detection in lib/config.ts or here;
  // NODE_ENV === 'production' is the check, same as lib/auth.ts.
  // This covers the './data/streams.db' default too when the variable
  // is unset, so production MUST set an absolute DATABASE_PATH.
  const rawDbPath = process.env.DATABASE_PATH || './data/streams.db';
  if (process.env.NODE_ENV === 'production' && !path.isAbsolute(rawDbPath)) {
    throw new Error(
      'DATABASE_PATH must be an absolute path in production (got ' +
        `'${rawDbPath}'). Set it outside .next/, e.g. ` +
        'DATABASE_PATH=/var/lib/ars-live/streams.db — see .env.example.'
    );
  }

  const dbPath = path.resolve(rawDbPath);
  const dbDir = path.dirname(dbPath);

  try {
    await fs.mkdir(dbDir, { recursive: true });
  } catch (error) {
    console.error('Error creating database directory:', error);
  }

  db = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });

  // WAL + busy_timeout so concurrent readers/writers (dashboard polls
  // every few seconds) don't hit SQLITE_BUSY; foreign_keys=ON so the
  // REFERENCES in the schema below are actually enforced.
  await db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
  `);

  await db.exec(`
    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      thumbnail_path TEXT,
      duration INTEGER,
      file_size INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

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
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      details TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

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
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT,
      role TEXT DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Add updated_at column if it doesn't exist
  try {
    await db.run(`ALTER TABLE streams ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`);
  } catch (e) {
    // Column already exists, ignore error
  }

  // Auto-balance: the CONCRETE preset a stream/overlay actually runs at
  // (the resolution of an 'auto' request — lib/autoBalance.ts). The
  // `quality` column keeps the user's request; actual_quality is what
  // FFmpeg runs at, so the dashboard / auto-balance API can show it.
  // NULL on rows started before this column existed (or never started).
  for (const table of ['streams', 'overlays']) {
    try {
      await db.run(`ALTER TABLE ${table} ADD COLUMN actual_quality TEXT`);
    } catch (e) {
      // Column already exists, ignore error
    }
  }

  // Multi-user: add user_id to the data tables (guarded, same pattern).
  for (const table of ['videos', 'streams', 'overlays', 'activity_logs']) {
    try {
      await db.run(`ALTER TABLE ${table} ADD COLUMN user_id INTEGER REFERENCES users(id)`);
    } catch (e) {
      // Column already exists, ignore error
    }
  }

  // Index the user_id columns: every list/get/update/delete filters on
  // user_id, so without these each request is a full table scan.
  // IF NOT EXISTS keeps re-runs idempotent; the try/catch covers a DB
  // where the ALTER above failed and the column is missing.
  try {
    await db.exec(`
      CREATE INDEX IF NOT EXISTS idx_videos_user_id ON videos(user_id);
      CREATE INDEX IF NOT EXISTS idx_streams_user_id ON streams(user_id);
      CREATE INDEX IF NOT EXISTS idx_overlays_user_id ON overlays(user_id);
      CREATE INDEX IF NOT EXISTS idx_activity_logs_user_id ON activity_logs(user_id);
    `);
  } catch (e) {
    console.error('Error creating user_id indexes:', e);
  }

  // Admin controls: user status (active/blocked) and last login timestamp.
  for (const col of [
    "ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'",
    'ALTER TABLE users ADD COLUMN last_login_at DATETIME',
  ]) {
    try {
      await db.run(col);
    } catch (e) {
      // Column already exists, ignore error
    }
  }
  // Backfill: rows created before the status column existed are active.
  try {
    await db.run("UPDATE users SET status = 'active' WHERE status IS NULL");
  } catch (e) {
    // Ignore — column may not exist on a very old DB; the ALTER above covers it.
  }

  // Session invalidation on password reset (review item 13b):
  // users.session_version is bumped by 1 on every admin password reset
  // (pages/api/users/reset-password.ts). requireAuth + checkSsrAuth
  // compare the version sealed in the session cookie with this column
  // and 401 when they differ, so a stolen session dies on reset.
  // INTEGER DEFAULT 0: existing rows get 0 from the ALTER itself, and
  // a session sealed before this field existed is treated as version 0
  // — so pre-change sessions stay valid until the first reset bumps
  // the row to 1. Same guarded ALTER pattern as the columns above.
  try {
    await db.run(`ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 0`);
  } catch (e) {
    // Column already exists, ignore error
  }

  // Browser Source Properties (OBS-like): frame size + custom CSS for
  // overlays. Width/height default to 1920x1080. custom_css defaults to ''
  // for new rows; rows that already exist (e.g. the live "steal an egg
  // stream") are backfilled with the OBS default CSS below, so they render
  // full-frame without re-upload. The backfill runs only on the boot where
  // the column is first added (the ALTER throws once it exists), so a user
  // who later clears their CSS is never overwritten.
  for (const col of [
    'ALTER TABLE overlays ADD COLUMN width INTEGER DEFAULT 1920',
    'ALTER TABLE overlays ADD COLUMN height INTEGER DEFAULT 1080',
  ]) {
    try {
      await db.run(col);
    } catch (e) {
      // Column already exists, ignore error
    }
  }
  try {
    await db.run(`ALTER TABLE overlays ADD COLUMN custom_css TEXT DEFAULT ''`);
    await db.run(
      `UPDATE overlays SET custom_css = ? WHERE custom_css = '' OR custom_css IS NULL`,
      ['body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }']
    );
  } catch (e) {
    // Column already exists, ignore error
  }

  // Fit to Screen: scale the overlay page to fill the frame (default ON).
  // Existing rows are backfilled to 1, so the live "steal an egg stream"
  // fits automatically without re-upload. Same guarded pattern as above:
  // the UPDATE only runs on the boot where the column is first added.
  try {
    await db.run(`ALTER TABLE overlays ADD COLUMN fit_to_screen INTEGER DEFAULT 1`);
    await db.run(`UPDATE overlays SET fit_to_screen = 1 WHERE fit_to_screen IS NULL`);
  } catch (e) {
    // Column already exists, ignore error
  }

  // Multi-user migration: if no users exist yet, create the admin user from
  // the env credentials (preserves the existing admin login) and assign all
  // pre-existing videos / streams / overlays to that admin, so nothing is
  // lost on upgrade. INSERT OR IGNORE keeps this race-safe if getDb() is
  // ever entered concurrently during first boot.
  try {
    const row = await db.get('SELECT COUNT(*) as count FROM users');
    if (row && row.count === 0) {
      await db.run(
        'INSERT OR IGNORE INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)',
        [config.auth.username, config.auth.password, 'Admin', 'admin']
      );
      const admin = await db.get('SELECT id FROM users WHERE email = ?', [config.auth.username]);
      if (admin) {
        for (const table of ['videos', 'streams', 'overlays']) {
          await db.run(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`, [admin.id]);
        }
        console.log(`[DB] Multi-user migration: admin user created (id ${admin.id}), existing data assigned to admin.`);
      }
    }
  } catch (e) {
    console.error('Error running admin user migration:', e);
  }

  return db;
}

export async function logActivity(action: string, details?: string, userId?: number | null) {
  const database = await getDb();
  await database.run(
    'INSERT INTO activity_logs (action, details, user_id) VALUES (?, ?, ?)',
    [action, details, userId ?? null]
  );
}

// Prune helper (Fix LATER 28g): activity_logs had no retention and grew
// forever. Drops rows older than maxAgeDays AND keeps only the newest
// maxRows rows. NOT called anywhere yet — call it from a periodic job
// (e.g. once a day from an admin/system route or a startup timer), NOT
// on every logActivity call (that would prune on every request).
// UNVERIFIED: never run against a real DB.
export async function pruneActivityLogs(maxRows = 10000, maxAgeDays = 90) {
  const database = await getDb();
  await database.run(
    `DELETE FROM activity_logs WHERE created_at < datetime('now', '-' || ? || ' days')`,
    [maxAgeDays]
  );
  await database.run(
    `DELETE FROM activity_logs WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT ?)`,
    [maxRows]
  );
}
