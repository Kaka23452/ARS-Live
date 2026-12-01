import { useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import axios from 'axios';
import toast from 'react-hot-toast';
import Layout from '@/components/Layout';
import { checkSsrAuth } from '@/lib/authMiddleware';

// Self-service change password (final audit, Dec 2026). Logged-in user
// only — guarded by checkSsrAuth like every other protected page.
// Changing the password here keeps THIS session alive and kills every
// other session of the same user (see pages/api/auth/change-password.ts).
export async function getServerSideProps(context: any) {
  const result = await checkSsrAuth(context);
  if ('redirect' in result) return result;
  return { props: {} };
}

export default function ChangePasswordPage() {
  const router = useRouter();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 6) {
      toast.error('New password must be at least 6 characters');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('New passwords do not match');
      return;
    }
    setIsLoading(true);
    try {
      await axios.post('/api/auth/change-password', { currentPassword, newPassword });
      toast.success('Password changed — other sessions were logged out');
      router.push('/dashboard');
    } catch (error: any) {
      toast.error(error?.response?.data?.error || 'Failed to change password');
    } finally {
      setIsLoading(false);
    }
  };

  const inputClass =
    'appearance-none relative block w-full px-3 py-2 border border-border placeholder-muted-foreground text-foreground focus:outline-none focus:ring-primary focus:border-primary sm:text-sm bg-input';

  return (
    <Layout>
      <div className="min-h-screen flex flex-col items-center justify-center bg-background">
        <div className="max-w-md w-full space-y-8">
          <div>
            <h2 className="mt-6 text-center text-3xl font-extrabold text-foreground">
              Change password
            </h2>
            <p className="mt-2 text-center text-sm text-muted-foreground">
              Your other sessions will be logged out. This session stays logged in.
            </p>
          </div>
          <form className="mt-8 space-y-6" onSubmit={handleSubmit}>
            <div className="rounded-md shadow-sm space-y-2">
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="current-password"
                required
                className={`${inputClass} rounded-t-md`}
                placeholder="Current password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                required
                className={inputClass}
                placeholder="New password (min 6 characters)"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                required
                className={`${inputClass} rounded-b-md`}
                placeholder="Confirm new password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
            <div className="flex items-center">
              <input
                id="show-passwords"
                type="checkbox"
                checked={showPasswords}
                onChange={(e) => setShowPasswords(e.target.checked)}
                className="h-4 w-4"
              />
              <label htmlFor="show-passwords" className="ml-2 text-sm text-muted-foreground">
                Show passwords
              </label>
            </div>
            <div>
              <button
                type="submit"
                disabled={isLoading}
                className="group relative w-full flex justify-center py-2 px-4 border border-transparent text-sm font-medium rounded-md text-primary-foreground bg-primary hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isLoading ? 'Changing...' : 'Change password'}
              </button>
            </div>
            <div className="text-center text-sm text-muted-foreground">
              <Link href="/dashboard" className="text-primary hover:underline">
                Back to dashboard
              </Link>
            </div>
          </form>
        </div>
      </div>
    </Layout>
  );
}
