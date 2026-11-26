import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { stopStream } from '@/lib/ffmpeg';
import { setStreamStopped } from '@/lib/streamState';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { streamId } = req.body;

  if (!streamId) {
    return res.status(400).json({ error: 'Stream ID is required' });
  }

  try {
    const user = getSessionUser(req)!;
    const db = await getDb();

    // Only stop a stream that belongs to this user.
    const stream = await db.get('SELECT id FROM streams WHERE id = ? AND user_id = ?', [streamId, user.userId]);
    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    await stopStream(streamId, 'API /api/streams/stop');
    setStreamStopped(streamId);
    res.status(200).json({ success: true, message: 'Stream stopped successfully' });
  } catch (error) {
    console.error('Stop stream error:', error);
    res.status(500).json({ error: 'Failed to stop stream' });
  }
  });
}
