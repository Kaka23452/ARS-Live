import { useState, useEffect, useCallback } from 'react';
import { checkSsrAuth } from '@/lib/authMiddleware';
import { GetServerSidePropsContext } from 'next';
import axios from 'axios';
import toast from 'react-hot-toast';
import Layout from '@/components/Layout';
import dayjs from 'dayjs';

export const getServerSideProps = async (context: GetServerSidePropsContext) => {
  // Shared SSR guard with the admin check (review item 22b): replaces
  // the inline DB role/status check with checkSsrAuth({ requireAdmin }),
  // same behaviour — a blocked/demoted admin must not reach this page
  // even with a live session cookie, and is sent to /dashboard.
  // (A session sealed before an admin password reset is also rejected
  // here, via the session_version check inside the guard.)
  const auth = await checkSsrAuth(context, { requireAdmin: true });
  if ('redirect' in auth) {
    return auth;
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

  // Reset-password modal state (P1-5): replaces window.prompt() — the
  // new password is typed into a masked input, never shown in plain text.
  const [resetTarget, setResetTarget] = useState<UserRow | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetShowPassword, setResetShowPassword] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);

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

  // P1-5: opens the masked reset modal (was window.prompt() — plaintext,
  // no masking). The actual reset still goes through the same
  // POST /api/users/reset-password call as before; no new API route.
  const handleResetPassword = (u: UserRow) => {
    setResetTarget(u);
    setResetPassword('');
    setResetShowPassword(false);
  };

  const closeResetModal = () => {
    setResetTarget(null);
    setResetPassword('');
    setResetShowPassword(false);
  };

  const submitResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    if (resetPassword.length < 6) {
      toast.error('Password must be at least 6 characters');
      return;
    }
    setResetLoading(true);
    try {
      const res = await axios.post('/api/users/reset-password', { userId: resetTarget.id, newPassword: resetPassword });
      toast.success(res.data.message || 'Password reset');
      closeResetModal();
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to reset password');
    } finally {
      setResetLoading(false);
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

        {/* Reset-password modal (P1-5): masked input, same overlay/card
            pattern as components/EditStreamModal.tsx (fixed inset-0
            backdrop, bg-card panel, X close button, submit + Cancel). */}
        {resetTarget && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
            <div className="bg-card border border-border rounded-lg p-6 max-w-md w-full">
              <div className="flex justify-between items-center mb-4">
                <h2 className="text-xl font-semibold text-foreground">Reset password</h2>
                <button
                  onClick={closeResetModal}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Close"
                >
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <p className="text-sm text-muted-foreground mb-4">
                Set a new password for{' '}
                <span className="text-foreground font-medium">{resetTarget.email}</span>.
                Their existing sessions are logged out.
              </p>
              <form onSubmit={submitResetPassword} className="space-y-4">
                <div>
                  <label htmlFor="reset-password" className="block text-sm font-medium text-foreground mb-1">
                    New password (min 6 characters)
                  </label>
                  <div className="relative">
                    <input
                      type={resetShowPassword ? 'text' : 'password'}
                      id="reset-password"
                      value={resetPassword}
                      onChange={(e) => setResetPassword(e.target.value)}
                      autoComplete="new-password"
                      className="w-full px-3 py-2 pr-16 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                      placeholder="New password"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setResetShowPassword((v) => !v)}
                      className="absolute right-2 top-1/2 transform -translate-y-1/2 text-xs font-medium text-muted-foreground hover:text-foreground px-1"
                      aria-label={resetShowPassword ? 'Hide password' : 'Show password'}
                    >
                      {resetShowPassword ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
                <div className="flex space-x-3 pt-4">
                  <button
                    type="submit"
                    disabled={resetLoading}
                    className="flex-1 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {resetLoading ? 'Resetting...' : 'Reset password'}
                  </button>
                  <button
                    type="button"
                    onClick={closeResetModal}
                    className="flex-1 px-4 py-2 bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/80 focus:outline-none focus:ring-2 focus:ring-secondary"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </Layout>
  );
}
