import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { isStreamRunning } from '@/lib/streamState';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Pagination: optional query params, defaults keep the old behaviour
  // (up to 100 rows). limit is capped at 500; non-numeric values fall
  // back to the defaults instead of producing NaN in the SQL.
  const parsedLimit = parseInt(
    Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit || '100',
    10
  );
  const limit = Number.isNaN(parsedLimit) ? 100 : Math.min(Math.max(parsedLimit, 1), 500);
  const parsedOffset = parseInt(
    Array.isArray(req.query.offset) ? req.query.offset[0] : req.query.offset || '0',
    10
  );
  const offset = Number.isNaN(parsedOffset) ? 0 : Math.max(parsedOffset, 0);

  try {
    const user = getSessionUser(req)!;
    const db = await getDb();
    const streams = await db.all(`
      SELECT 
        s.*,
        v.original_name as video_name,
        v.filename as video_filename
      FROM streams s
      JOIN videos v ON s.video_id = v.id
      WHERE s.user_id = ?
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `, [user.userId, limit, offset]);

    // Override status with in-memory state if available
    const streamsWithCorrectStatus = streams.map(stream => {
      if (isStreamRunning(stream.id)) {
        return { ...stream, status: 'running' };
      }
      return stream;
    });

    res.status(200).json({ streams: streamsWithCorrectStatus });
  } catch (error) {
    console.error('List streams error:', error);
    res.status(500).json({ error: 'Failed to list streams' });
  }
  });
}
