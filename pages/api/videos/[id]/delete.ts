import { NextApiRequest, NextApiResponse } from 'next';
import { requireAuth } from '@/lib/authMiddleware';
import { getSessionUser } from '@/lib/auth';
import { getDb, logActivity } from '@/lib/database';
import { deleteFile } from '@/lib/storage';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return requireAuth(req, res, async (req, res) => {

  if (req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { id } = req.query;

  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Invalid video ID' });
  }

  try {
    const user = getSessionUser(req)!;
    const db = await getDb();
    
    // Check if video is being used by any of this user's active streams
    const activeStream = await db.get(
      'SELECT * FROM streams WHERE video_id = ? AND status = ? AND user_id = ?',
      [id, 'running', user.userId]
    );

    if (activeStream) {
      return res.status(400).json({ error: 'Cannot delete video while it is being streamed' });
    }

    // Get video info — only if it belongs to this user.
    const video = await db.get('SELECT * FROM videos WHERE id = ? AND user_id = ?', [id, user.userId]);
    
    if (!video) {
      return res.status(404).json({ error: 'Video not found' });
    }

    // Delete file from storage
    await deleteFile(video.file_path);

    // Delete from database
    await db.run('DELETE FROM videos WHERE id = ? AND user_id = ?', [id, user.userId]);

    await logActivity('video_deleted', `Video "${video.original_name}" deleted`, user.userId);

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Delete video error:', error);
    res.status(500).json({ error: 'Failed to delete video' });
  }
  });
}
