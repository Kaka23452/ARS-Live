// Configuration from environment variables.
//
// SECURITY (H2): there is no safe default credential. AUTH_PASSWORD (a
// bcrypt hash) and SESSION_SECRET MUST be set in .env.local — if either
// is missing the server refuses to start instead of silently falling back
// to a hardcoded credential that anyone reading the repo would know.
// The admin username defaults to 'admin' (not a secret); the password
// hash and the session secret have no default at all.
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. Set it in .env.local (see .env.example).`
    );
  }
  return value;
}

// MAX_FILE_SIZE parser with a NaN guard (Fix LATER 28h): an invalid env
// value falls back to the 2 GB default instead of NaN.
function parseMaxFileSize(): number {
  const parsed = parseInt(process.env.MAX_FILE_SIZE || '2147483648', 10);
  return Number.isNaN(parsed) || parsed < 1 ? 2147483648 : parsed;
}

export const config = {
  auth: {
    username: process.env.AUTH_USERNAME || 'admin',
    // AUTH_PASSWORD is a bcrypt hash of the admin password (generate with
    // bcryptjs), never a plaintext password.
    password: requiredEnv('AUTH_PASSWORD'),
    // Open signup gate: SIGNUP_ENABLED=false closes public signup
    // (pages/api/auth/signup.ts returns 403). Default is true, i.e. the
    // current open-signup behaviour is preserved — set it to false in
    // .env.local once the first accounts exist. This flag NEVER affects
    // login: the break-glass env-admin login keeps working with signup
    // off, so the owner can always get in. Accepted values: anything
    // except 'false', '0' or 'no' (case-insensitive) means enabled.
    // Changing it needs a server restart.
    signupEnabled: !['false', '0', 'no'].includes(
      (process.env.SIGNUP_ENABLED || 'true').toLowerCase()
    ),
  },
  session: {
    secret: requiredEnv('SESSION_SECRET'),
  },
  storage: {
    uploadDir: process.env.UPLOAD_DIR || './public/uploads',
    // Overlay uploads live here — NOT under public/, so an uploaded HTML
    // file can never be served statically without an ownership check (C2).
    overlayDir: process.env.OVERLAY_DIR || './data/overlay-files',
    // NaN guard (Fix LATER 28h): a bad MAX_FILE_SIZE used to parse to NaN
    // and surprise formidable — same pattern as lib/concurrency.ts.
    maxFileSize: parseMaxFileSize(),
  },
  database: {
    path: process.env.DATABASE_PATH || './data/streams.db',
  },
  app: {
    name: process.env.NEXT_PUBLIC_APP_NAME || 'Personal Streaming App',
    port: parseInt(process.env.PORT || '3000'),
    // Measured upload speed in Mbps (UPLOAD_MBPS, see .env.example).
    // Auto-balancing (lib/autoBalance.ts) caps the stream bitrate at HALF
    // of this number. Default 20 even on a 200 Mbit/s host: the port
    // speed is not the upload speed to YouTube's ingest — measure it
    // (speed test toward an ingest region) before raising this. NaN or
    // <= 0 falls back to 20 (same guard pattern as parseMaxFileSize).
    // 1080p @ 60fps needs 12 Mbps, so it needs UPLOAD_MBPS >= 24.
    uploadMbps: (() => {
      const parsed = parseInt(process.env.UPLOAD_MBPS || '20', 10);
      return Number.isNaN(parsed) || parsed < 1 ? 20 : parsed;
    })(),
  },
};
