import { open, Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs/promises';
import { config } from './config';

let db: Database | null = null;

export async function getDb() {
  if (db) return db;

  const dbPath = path.resolve(process.env.DATABASE_PATH || './data/streams.db');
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

  // Multi-user: add user_id to the data tables (guarded, same pattern).
  for (const table of ['videos', 'streams', 'overlays', 'activity_logs']) {
    try {
      await db.run(`ALTER TABLE ${table} ADD COLUMN user_id INTEGER REFERENCES users(id)`);
    } catch (e) {
      // Column already exists, ignore error
    }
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
