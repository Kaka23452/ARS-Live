import Link from 'next/link';

// Forgot password — admin-assisted, NO email flow (final audit, Dec 2026).
// This page is deliberately NOT a "we emailed you a reset link" form:
// the app has no SMTP/email config anywhere (no nodemailer, no SMTP
// vars in .env.example, no mail code in lib/ or pages/), so an email
// reset link could never be delivered. A fake email flow would be
// worse than an honest one — the user would wait for an email that
// never comes. If Samat ever wants a real email reset, an SMTP provider
// + SMTP_* config + a reset-token table/endpoint are needed first
// (see the review log FIXES-FINAL.md).
//
// Until then the recovery path is: ask an admin to reset it from the
// Users page (POST /api/users/reset-password), or, for the server owner,
// log in with the break-glass env credentials (AUTH_USERNAME /
// AUTH_PASSWORD from .env.local) and reset it from there.
export default function ForgotPasswordPage() {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background">
      <div className="max-w-md w-full space-y-8">
        <div>
          <h2 className="mt-6 text-center text-3xl font-extrabold text-foreground">
            ARS Live
          </h2>
          <p className="mt-2 text-center text-sm text-muted-foreground">
            Forgot your password?
          </p>
        </div>
        <div className="rounded-md border border-border bg-card p-6 space-y-4 text-sm text-foreground">
          <p>
            There is no email password reset in ARS Live — the app does not
            send emails, so no reset link can be emailed to you.
          </p>
          <p>
            Ask an admin to reset your password from the <strong>Users</strong> page.
            The admin sets a new password for you, and you can change it
            yourself afterwards from <strong>Change password</strong> in the
            top menu (after logging in).
          </p>
          <p className="text-muted-foreground">
            Server owner? Log in with the admin credentials from
            <code> .env.local</code> (<code>AUTH_USERNAME</code> /{' '}
            <code>AUTH_PASSWORD</code>), then reset the password from the
            Users page.
          </p>
        </div>
        <div className="text-center text-sm text-muted-foreground">
          <Link href="/auth/login" className="text-primary hover:underline">
            Back to sign in
          </Link>
        </div>
      </div>
    </div>
  );
}
