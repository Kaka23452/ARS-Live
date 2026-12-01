import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { config } from '@/lib/config';
import { getActiveStreams } from '@/lib/ffmpeg';
import { getActiveOverlays } from '@/lib/overlay';
import os from 'os';
import v8 from 'v8';
import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';

const execAsync = promisify(exec);
const fsPromises = fs.promises;

// Real CPU usage: sample os.cpus() twice ~500ms apart and compute the busy
// fraction across all cores. No shell commands, no new dependencies.
function snapshotCpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

async function measureCpuPercent(sampleMs = 500): Promise<number> {
  const start = snapshotCpuTimes();
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const end = snapshotCpuTimes();
  const idleDiff = end.idle - start.idle;
  const totalDiff = end.total - start.total;
  if (totalDiff <= 0) return 0;
  const percent = Math.round(100 * (1 - idleDiff / totalDiff));
  return Math.max(0, Math.min(100, percent));
}

// Rolling window of measured DB query durations (ms) for the user-scoped
// streams lookup below. Real measurements only — never a hardcoded value.
const dbQueryTimes: number[] = [];

function recordDbQueryTime(ms: number): number {
  dbQueryTimes.push(ms);
  if (dbQueryTimes.length > 20) dbQueryTimes.shift();
  const avg = dbQueryTimes.reduce((a, b) => a + b, 0) / dbQueryTimes.length;
  return Math.round(avg * 10) / 10;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
      // Get system stats
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const memoryPercent = Math.round((usedMem / totalMem) * 100);

      // Real CPU usage, measured from os.cpus() over a ~500ms sample.
      const cpuPercent = await measureCpuPercent();

      // Get disk usage (for the root partition). Prefer fs.statfsSync
      // (Node 19+; the app needs Node 20) over shelling out to `df`/`wmic`
      // — no fragile column parsing (`lines[1]`, `parts[2]`). The
      // Dockerfile pins node:18-alpine, which has no statfs, so `df` /
      // `wmic` stay as the fallback there instead of failing.
      let diskUsage = { used: 0, total: 0, percent: 0 };
      const statfsDisk = getDiskUsage();
      if (statfsDisk) {
        diskUsage = statfsDisk;
      } else {
        try {
          if (process.platform === 'win32') {
            // Windows: Use wmic command
            const { stdout } = await execAsync('wmic logicaldisk get size,freespace,caption');
            const lines = stdout.trim().split('\n').slice(1); // Skip header
            const cDrive = lines.find(line => line.includes('C:'));
            if (cDrive) {
              const parts = cDrive.trim().split(/\s+/);
              const free = parseInt(parts[1]);
              const size = parseInt(parts[2]);
              diskUsage = {
                used: size - free,
                total: size,
                percent: Math.round(((size - free) / size) * 100)
              };
            }
          } else {
            // Linux/Mac: Use df command
            const { stdout } = await execAsync('df -k /');
            const lines = stdout.trim().split('\n');
            const data = lines[1].split(/\s+/);
            const used = parseInt(data[2]) * 1024;
            const total = parseInt(data[1]) * 1024;
            diskUsage = {
              used,
              total,
              percent: parseInt(data[4])
            };
          }
        } catch (e) {
          console.error('Failed to get disk usage:', e);
        }
      }

      // Get database stats
      const db = await getDb();
      const dbSize = await getDbSize();
      
      // Get active streams count — only this user's streams. The in-memory
      // list is global, so intersect it with the user's stream ids.
      // (amsCpu below stays a machine-wide metric: it is not user data.)
      // Overlays are live streams too: count the user's running overlays
      // alongside video streams, or the Dashboard shows 0 while an overlay
      // is live on YouTube. In-memory lists are the live truth (DB status
      // can be stale after a restart).
      const user = getSessionUser(req)!;
      // Time this real query; the rolling average is the reported value.
      const queryStart = performance.now();
      const ownStreams = await db.all('SELECT id FROM streams WHERE user_id = ?', [user.userId]);
      const ownOverlays = await db.all('SELECT id FROM overlays WHERE user_id = ?', [user.userId]);
      const dbAvgQueryTime = recordDbQueryTime(performance.now() - queryStart);
      const ownIds = new Set(ownStreams.map((s: any) => s.id));
      const ownOverlayIds = new Set(ownOverlays.map((o: any) => o.id));
      const activeStreams =
        getActiveStreams().filter(id => ownIds.has(id)).length +
        getActiveOverlays().filter(id => ownOverlayIds.has(id)).length;
      
      // Get Node.js heap memory. The percent is heapUsed vs the V8 heap
      // LIMIT (heap_size_limit), not vs heapTotal: heapTotal is only the
      // heap V8 has allocated so far, and it naturally sits ~90%+ full —
      // showing used/total made a healthy server look like it was about
      // to crash (94% at 32 MB used). The limit is the real headroom.
      const heapUsed = process.memoryUsage().heapUsed;
      const heapLimit = v8.getHeapStatistics().heap_size_limit;
      const heapPercent = Math.round((heapUsed / heapLimit) * 100);

      // AMS CPU (Application Media Server) — summed live from FFmpeg processes.
      // This stays a shell-out (`ps aux | grep ffmpeg`): Node has no API
      // for per-process CPU of child FFmpeg processes, and their PIDs
      // live in lib/ffmpeg's in-memory map, which this route cannot see
      // (it only gets stream ids). Plumbing PIDs out of lib/ffmpeg is a
      // bigger change (out of scope), and /proc parsing would be the same
      // fragile parsing this fix removes — so the fixed-string `ps` stays.
      let amsCpu = 0;
      try {
        const { stdout } = await execAsync('ps aux | grep ffmpeg | grep -v grep');
        const processes = stdout.split('\n').filter(line => line.trim());
        if (processes.length > 0) {
          // Sum CPU usage of all FFmpeg processes
          processes.forEach(proc => {
            const parts = proc.split(/\s+/);
            amsCpu += parseFloat(parts[2]) || 0;
          });
          amsCpu = Math.round(amsCpu);
        }
      } catch (e) {
        // No FFmpeg processes
      }

      // Calculate ideal number of streams based on system resources
      const idealStreams = calculateIdealStreams({
        cpuPercent,
        amsCpu,
        memoryPercent,
        totalMemGB: totalMem / (1024 * 1024 * 1024),
        activeStreams,
        diskPercent: diskUsage.percent
      });

      res.status(200).json({
        systemCpu: cpuPercent,
        amsCpu: amsCpu,
        dbSize: dbSize,
        dbAvgQueryTime: dbAvgQueryTime,
        activeStreams: activeStreams,
        idealStreams: idealStreams,
        disk: {
          used: diskUsage.used,
          total: diskUsage.total,
          percent: diskUsage.percent,
          usedFormatted: formatBytes(diskUsage.used),
          totalFormatted: formatBytes(diskUsage.total)
        },
        memory: {
          used: usedMem,
          total: totalMem,
          percent: memoryPercent,
          usedFormatted: formatBytes(usedMem),
          totalFormatted: formatBytes(totalMem)
        },
        heap: {
          used: heapUsed,
          total: heapLimit,
          percent: heapPercent,
          usedFormatted: formatBytes(heapUsed),
          totalFormatted: formatBytes(heapLimit)
        }
      });
    } catch (error) {
      console.error('System stats error:', error);
      res.status(500).json({ error: 'Failed to get system stats' });
    }
  });
}

async function getDbSize(): Promise<number> {
  try {
    // Real DB path: DATABASE_PATH, the same value lib/database.ts reads
    // (config.database.path; default './data/streams.db'). The old
    // hardcoded 'data/streaming.db' never existed, so this always
    // returned 0. Only the main file is measured (-wal/-shm not counted).
    const stats = await fsPromises.stat(path.resolve(config.database.path));
    return stats.size;
  } catch (e) {
    return 0;
  }
}

// Disk usage via fs.statfsSync (Node 19+) — returns null when the API
// does not exist (Node 18) or the call fails, so the caller falls back
// to `df`/`wmic`. bsize/blocks/bfree are already in bytes (no *1024).
function getDiskUsage(): { used: number; total: number; percent: number } | null {
  if (typeof fs.statfsSync !== 'function') return null;
  try {
    const target = process.platform === 'win32' ? path.parse(process.cwd()).root : '/';
    const s = fs.statfsSync(target);
    const total = s.blocks * s.bsize;
    const free = s.bfree * s.bsize;
    if (!total || total <= 0) return null;
    const used = total - free;
    return { used, total, percent: Math.round((used / total) * 100) };
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function calculateIdealStreams(metrics: {
  cpuPercent: number;
  amsCpu: number;
  memoryPercent: number;
  totalMemGB: number;
  activeStreams: number;
  diskPercent: number;
}): number {
  // Base calculations
  const cpuPerStream = metrics.activeStreams > 0 ? metrics.amsCpu / metrics.activeStreams : 15; // Assume 15% CPU per stream
  const memoryPerStreamGB = 0.5; // Assume 500MB per stream
  
  // Calculate limits based on different resources
  const cpuLimit = Math.floor((80 - metrics.cpuPercent) / Math.max(cpuPerStream, 10)); // Leave 20% CPU headroom
  const memoryLimit = Math.floor((metrics.totalMemGB * 0.7) / memoryPerStreamGB); // Use up to 70% of total memory
  const currentLoadLimit = metrics.activeStreams > 2 ? metrics.activeStreams + 1 : 3; // Conservative increase
  
  // Disk space check - need at least 20% free
  const diskLimit = metrics.diskPercent > 80 ? metrics.activeStreams : 10;
  
  // Quality factors
  let qualityMultiplier = 1;
  if (metrics.totalMemGB < 2) qualityMultiplier = 0.5; // Low memory system
  if (metrics.totalMemGB > 8) qualityMultiplier = 1.5; // High memory system
  
  // Take the minimum of all limits
  const idealCount = Math.floor(
    Math.min(cpuLimit, memoryLimit, currentLoadLimit, diskLimit) * qualityMultiplier
  );
  
  // Ensure at least 1 stream is recommended
  return Math.max(1, Math.min(idealCount, 10)); // Cap at 10 for safety
}