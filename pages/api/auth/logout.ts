import { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from '@/lib/auth';
import { logActivity } from '@/lib/database';

export default async function logoutRoute(req: NextApiRequest, res: NextApiResponse) {
  const session = await getSession(req, res);
  const user = session.user;
  session.destroy();
  
  if (user) {
    await logActivity('logout', `User ${user.email} logged out`, user.userId);
  }
  
  res.status(200).json({ success: true });
}
