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

export const config = {
  auth: {
    username: process.env.AUTH_USERNAME || 'admin',
    // AUTH_PASSWORD is a bcrypt hash of the admin password (generate with
    // bcryptjs), never a plaintext password.
    password: requiredEnv('AUTH_PASSWORD'),
  },
  session: {
    secret: requiredEnv('SESSION_SECRET'),
  },
  storage: {
    uploadDir: process.env.UPLOAD_DIR || './public/uploads',
    // Overlay uploads live here — NOT under public/, so an uploaded HTML
    // file can never be served statically without an ownership check (C2).
    overlayDir: process.env.OVERLAY_DIR || './data/overlay-files',
    maxFileSize: parseInt(process.env.MAX_FILE_SIZE || '2147483648'),
  },
  database: {
    path: process.env.DATABASE_PATH || './data/streams.db',
  },
  app: {
    name: process.env.NEXT_PUBLIC_APP_NAME || 'Personal Streaming App',
    port: parseInt(process.env.PORT || '3000'),
  },
};
