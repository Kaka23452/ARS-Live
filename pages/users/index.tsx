import { useState, useEffect, useCallback } from 'react';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/database';
import { GetServerSidePropsContext } from 'next';
import axios from 'axios';
import toast from 'react-hot-toast';
import Layout from '@/components/Layout';
import dayjs from 'dayjs';

export const getServerSideProps = async (context: GetServerSidePropsContext) => {
  const session = await getSession(context.req, context.res);

  if (!session.user?.isLoggedIn) {
    return {
      redirect: {
        destination: '/auth/login',
        permanent: false,
      },
    };
  }

  // Verify against the DB (not just the session): a blocked or demoted
  // admin must not reach this page even with a live session cookie.
  const db = await getDb();
  const row = await db.get('SELECT role, status FROM users WHERE id = ?', [session.user.userId]);
  if (!row || row.role !== 'admin' || (row.status && row.status !== 'active')) {
    return {
      redirect: {
        destination: '/dashboard',
        permanent: false,
      },
    };
  }

  return { props: {} };
};

interface UserRow {
  id: number;
  email: string;
  name: string;
  role: string;
  status: string;
  created_at: string;
  last_login_at: string | null;
  video_count: number;
  stream_count: number;
  overlay_count: number;
}

interface LiveItem {
  id: number;
  kind: 'stream' | 'overlay';
  name: string;
  quality: string;
  status: string;
  started_at: string | null;
  user_id: number;
  owner_email: string | null;
  owner_name: string | null;
}

export default function UsersPage() {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [currentUserId, setCurrentUserId] = useState<number | null>(null);
  const [lastAdminId, setLastAdminId] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [liveStreams, setLiveStreams] = useState<LiveItem[]>([]);
  const [liveLoading, setLiveLoading] = useState(true);

  const loadUsers = useCallback(async () => {
    try {
      const res = await axios.get('/api/users/list');
      setUsers(res.data.users);
      setCurrentUserId(res.data.currentUserId);
      setLastAdminId(res.data.lastAdminId);
    } catch {
      toast.error('Failed to load users');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const loadLive = useCallback(async () => {
    try {
      const res = await axios.get('/api/admin/live-streams');
      setLiveStreams([...(res.data.streams || []), ...(res.data.overlays || [])]);
    } catch {
      // Non-fatal: the users table still works without the live list.
    } finally {
      setLiveLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
    loadLive();
  }, [loadUsers, loadLive]);

  const refresh = () => {
    loadUsers();
    loadLive();
  };

  const handleBlock = async (u: UserRow) => {
    const blocking = u.status === 'active';
    if (blocking && !window.confirm(`Block ${u.email}? Their login stops working and their running streams are stopped.`)) {
      return;
    }
    try {
      const res = await axios.post('/api/users/block', { userId: u.id, blocked: blocking });
      toast.success(res.data.message || (blocking ? 'User blocked' : 'User unblocked'));
      refresh();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to update user');
    }
  };

  const handleDelete = async (u: UserRow) => {
    if (!window.confirm(`Delete ${u.email} permanently? Their videos, streams and overlays are deleted too. This cannot be undone.`)) {
      return;
    }
    try {
      const res = await axios.post('/api/users/delete', { userId: u.id });
      toast.success(res.data.message || 'User deleted');
      refresh();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to delete user');
    }
  };

  const handleResetPassword = async (u: UserRow) => {
    const next = window.prompt(`New password for ${u.email} (min 6 characters):`);
    if (next === null) return; // cancelled
    if (next.length < 6) {
      toast.error('Password must be at least 6 characters');
      return;
    }
    try {
      const res = await axios.post('/api/users/reset-password', { userId: u.id, newPassword: next });
      toast.success(res.data.message || 'Password reset');
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to reset password');
    }
  };

  const handleRole = async (u: UserRow) => {
    const nextRole = u.role === 'admin' ? 'user' : 'admin';
    if (nextRole === 'user' && !window.confirm(`Demote ${u.email} from Admin to User?`)) {
      return;
    }
    try {
      const res = await axios.post('/api/users/role', { userId: u.id, role: nextRole });
      toast.success(res.data.message || 'Role updated');
      refresh();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to change role');
    }
  };

  const handleForceStop = async (item: LiveItem) => {
    if (!window.confirm(`Stop "${item.name}" (${item.kind}) owned by ${item.owner_email || 'unknown'}?`)) {
      return;
    }
    try {
      await axios.post('/api/admin/force-stop', { kind: item.kind, id: item.id });
      toast.success('Stopped');
      loadLive();
      loadUsers();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to stop');
    }
  };

  return (
    <Layout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-foreground">Users</h1>
          <p className="text-sm text-muted-foreground mt-1">
            All accounts on this server. Each user has a separate dashboard, videos, streams and overlays.
            You manage accounts and live streams here — you never see another user&apos;s stream key or files.
          </p>
        </div>

        {/* Live now — everything streaming on the server, any owner */}
        <div className="mb-6 bg-card border border-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-semibold text-foreground">Live now</h2>
            <button
              onClick={loadLive}
              className="text-xs px-3 py-1.5 rounded-md border border-border text-foreground hover:bg-secondary"
            >
              Refresh
            </button>
          </div>
          {liveLoading ? (
            <p className="text-sm text-muted-foreground">Loading...</p>
          ) : liveStreams.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing is streaming right now.</p>
          ) : (
            <div className="space-y-2">
              {liveStreams.map((item) => (
                <div key={`${item.kind}-${item.id}`} className="flex flex-wrap items-center gap-3 text-sm border border-border rounded-md px-3 py-2">
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-500/15 text-green-500">
                    LIVE
                  </span>
                  <span className="text-foreground font-medium">{item.name}</span>
                  <span className="text-muted-foreground">{item.kind === 'overlay' ? 'Overlay' : 'Stream'} · {item.quality}</span>
                  <span className="text-muted-foreground">
                    by {item.owner_name || item.owner_email || 'unknown'}
                    {item.started_at ? ` · since ${dayjs(item.started_at).format('h:mm A')}` : ''}
                  </span>
                  <button
                    onClick={() => handleForceStop(item)}
                    className="ml-auto text-xs px-3 py-1.5 rounded-md bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  >
                    Stop
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading users...</p>
        ) : users.length === 0 ? (
          <p className="text-sm text-muted-foreground">No users found.</p>
        ) : (
          <div className="bg-card border border-border rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="px-4 py-3 font-medium">Name</th>
                  <th className="px-4 py-3 font-medium">Email</th>
                  <th className="px-4 py-3 font-medium">Role</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Content</th>
                  <th className="px-4 py-3 font-medium">Last login</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                  <th className="px-4 py-3 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const isSelf = u.id === currentUserId;
                  const isLastAdmin = u.id === lastAdminId;
                  const blocked = u.status !== 'active';
                  // Guards (mirrored in the APIs): never act on yourself,
                  // never remove the last admin.
                  const canBlock = !isSelf && !isLastAdmin;
                  const canDelete = !isSelf && !isLastAdmin;
                  const canDemote = !isSelf && !(isLastAdmin && u.role === 'admin');
                  const canRole = u.role === 'admin' ? canDemote : !isSelf;
                  return (
                    <tr key={u.id} className="border-b border-border last:border-0 align-top">
                      <td className="px-4 py-3 text-foreground">
                        {u.name}
                        {isSelf && <span className="ml-2 text-xs text-muted-foreground">(you)</span>}
                      </td>
                      <td className="px-4 py-3 text-foreground">{u.email}</td>
                      <td className="px-4 py-3 text-foreground">{u.role === 'admin' ? 'Admin' : 'User'}</td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${blocked ? 'bg-red-500/15 text-red-500' : 'bg-green-500/15 text-green-500'}`}>
                          {blocked ? 'Blocked' : 'Active'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {u.video_count} videos · {u.stream_count} streams · {u.overlay_count} overlays
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {u.last_login_at ? dayjs(u.last_login_at).format('MMM D, YYYY h:mm A') : 'Never'}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {dayjs(u.created_at).format('MMM D, YYYY h:mm A')}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            onClick={() => handleBlock(u)}
                            disabled={blocked ? false : !canBlock}
                            title={blocked ? 'Unblock this user' : (canBlock ? 'Block this user' : 'You cannot block yourself or the last admin')}
                            className="text-xs px-2.5 py-1 rounded-md border border-border text-foreground hover:bg-secondary disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            {blocked ? 'Unblock' : 'Block'}
                          </button>
                          <button
                            onClick={() => handleResetPassword(u)}
                            title="Set a new password for this user"
                            className="text-xs px-2.5 py-1 rounded-md border border-border text-foreground hover:bg-secondary"
                          >
                            Reset password
                          </button>
                          <button
                            onClick={() => handleRole(u)}
                            disabled={!canRole}
                            title={canRole ? (u.role === 'admin' ? 'Demote to User' : 'Promote to Admin') : 'You cannot change your own role or demote the last admin'}
                            className="text-xs px-2.5 py-1 rounded-md border border-border text-foreground hover:bg-secondary disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            {u.role === 'admin' ? 'Make User' : 'Make Admin'}
                          </button>
                          <button
                            onClick={() => handleDelete(u)}
                            disabled={!canDelete}
                            title={canDelete ? 'Delete this user and all their data' : 'You cannot delete yourself or the last admin'}
                            className="text-xs px-2.5 py-1 rounded-md bg-destructive text-destructive-foreground hover:bg-destructive/90 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Layout>
  );
}
