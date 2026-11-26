import { NextApiRequest, NextApiResponse } from 'next';
import { Database } from 'sqlite';
import { getSessionUser, SessionUser } from './auth';
import { getDb } from './database';
import { stopStream } from './ffmpeg';
import { setStreamStopped } from './streamState';
import { stopOverlay } from './overlay';
import { config as appConfig } from './config';
import fs from 'fs/promises';
import path from 'path';

// ---------------------------------------------------------------------------
// Shared admin helpers — used by the admin-only user-management APIs.
// The admin manages accounts and running streams (resources), but NEVER
// reads another user's RTMP key, password, or video/overlay library.
// ---------------------------------------------------------------------------

export interface AdminUserRow {
  id: number;
  email: string;
  password_hash: string;
  name: string | null;
  role: string;
  status: string;
  created_at: string;
  last_login_at: string | null;
}

/** Returns the logged-in admin user, or sends 403 and returns null. */
export function requireAdmin(req: NextApiRequest, res: NextApiResponse): SessionUser | null {
  const user = getSessionUser(req);
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return null;
  }
  return user;
}

export async function countAdmins(db: Database): Promise<number> {
  const row = await db.get("SELECT COUNT(*) as count FROM users WHERE role = 'admin'");
  return row ? row.count : 0;
}

/** True if this user is the only remaining admin. */
export async function isLastAdmin(db: Database, userId: number): Promise<boolean> {
  const row = await db.get("SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND id != ?", [userId]);
  return !row || row.count === 0;
}

export type GuardedAction = 'delete' | 'block' | 'demote';

/**
 * Safety guards for destructive user mutations. Returns an error message
 * when the action must be refused, or null when it is allowed.
 * - An admin can never act on themselves (delete / block / demote).
 * - The last admin can never be deleted, blocked or demoted (lockout).
 * Promoting a user to admin and resetting a password are always allowed.
 */
export async function guardUserMutation(
  db: Database,
  adminUserId: number,
  target: AdminUserRow,
  action: GuardedAction
): Promise<string | null> {
  if (target.id === adminUserId) {
    if (action === 'delete') return 'You cannot delete your own account';
    if (action === 'block') return 'You cannot block your own account';
    return 'You cannot demote yourself';
  }
  if (target.role === 'admin' && (await isLastAdmin(db, target.id))) {
    if (action === 'delete') return 'Cannot delete the last admin';
    if (action === 'block') return 'Cannot block the last admin';
    return 'Cannot demote the last admin';
  }
  return null;
}

/**
 * Stop all running streams and overlays belonging to a user, using the
 * existing stop logic. Safe to call when nothing is running (the stop
 * functions no-op). Used before blocking or deleting a user so no
 * orphaned FFmpeg/Chromium processes keep streaming for them.
 */
export async function stopAllUserStreams(db: Database, userId: number): Promise<void> {
  const runningStreams = await db.all(
    "SELECT id FROM streams WHERE status = 'running' AND user_id = ?",
    [userId]
  );
  for (const row of runningStreams) {
    try {
      await stopStream(row.id, 'admin stop-all-user-streams');
      setStreamStopped(row.id);
    } catch (e) {
      console.error(`[ADMIN] Failed to stop stream ${row.id} for user ${userId}:`, e);
    }
  }
  const runningOverlays = await db.all(
    "SELECT id FROM overlays WHERE status = 'running' AND user_id = ?",
    [userId]
  );
  for (const row of runningOverlays) {
    try {
      await stopOverlay(row.id, 'admin stop-all-user-overlays');
    } catch (e) {
      console.error(`[ADMIN] Failed to stop overlay ${row.id} for user ${userId}:`, e);
    }
  }
}

/**
 * Delete a user's files (best-effort — never throws if a file is already
 * gone) and then their DB rows. Call stopAllUserStreams() first.
 * Returns the number of files/dirs removed.
 */
export async function deleteUserData(db: Database, userId: number): Promise<number> {
  let removed = 0;

  const videos = await db.all('SELECT file_path, thumbnail_path FROM videos WHERE user_id = ?', [userId]);
  for (const v of videos) {
    for (const p of [v.file_path, v.thumbnail_path]) {
      if (!p) continue;
      try {
        await fs.unlink(p);
        removed += 1;
      } catch { /* already gone */ }
    }
  }

  const overlays = await db.all('SELECT html_dir FROM overlays WHERE user_id = ?', [userId]);
  for (const o of overlays) {
    if (!o.html_dir) continue;
    // Uploaded HTML + music dir.
    try {
      await fs.rm(path.join(appConfig.storage.overlayDir, o.html_dir), { recursive: true, force: true });
      removed += 1;
    } catch { /* already gone */ }
    // Chromium profile dir.
    try {
      await fs.rm(path.join(process.cwd(), 'data', 'overlays', o.html_dir), { recursive: true, force: true });
      removed += 1;
    } catch { /* already gone */ }
  }

  await db.run('DELETE FROM videos WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM streams WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM overlays WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM activity_logs WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM users WHERE id = ?', [userId]);

  return removed;
}

export async function getUserById(db: Database, userId: number): Promise<AdminUserRow | undefined> {
  return db.get('SELECT * FROM users WHERE id = ?', [userId]);
}
