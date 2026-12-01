/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  poweredByHeader: false,
  compress: true,
  images: {
    unoptimized: true,
  },
  experimental: {
    // fluent-ffmpeg was removed: 0 imports anywhere in the code
    // (lib/ffmpeg.ts uses raw child_process), so it must not be externalised.
    serverComponentsExternalPackages: ['sqlite3'],
  },
  async rewrites() {
    return [
      {
        source: '/uploads/:path*',
        destination: '/api/serve-video/:path*',
      },
    ];
  },
  async headers() {
    // Global security headers (review item 22c). The transport/framing
    // headers apply to every route; the CSP is scoped to the app pages
    // only — NOT to /api/* — so it can never clash with
    // /api/overlay-serve, which sets its own `sandbox allow-scripts`
    // CSP (two CSP headers on one response would BOTH be enforced).
    // Deliberately NOT strict (no nonces/hashes; 'unsafe-inline' kept
    // for Next.js's own inline scripts): tightened blind, without a
    // live test, a strict CSP would break the app. Verify in the
    // browser after deploy before tightening. HSTS has no `preload`
    // (that is a one-way commitment) and only matters over HTTPS.
    // X-Frame-Options SAMEORIGIN is safe for the overlay preview
    // iframe and headless Chromium: both load overlay-serve same-origin.
    const securityHeaders = [
      {
        key: 'Strict-Transport-Security',
        value: 'max-age=63072000; includeSubDomains',
      },
      {
        key: 'X-Frame-Options',
        value: 'SAMEORIGIN',
      },
      {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
      },
      {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
      },
    ];
    const appCsp = [
      {
        key: 'Content-Security-Policy',
        value: [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "frame-ancestors 'self'",
          "base-uri 'self'",
          "form-action 'self'",
          "object-src 'none'",
        ].join('; '),
      },
    ];
    return [
      { source: '/:path*', headers: securityHeaders },
      { source: '/', headers: appCsp },
      { source: '/dashboard/:path*', headers: appCsp },
      { source: '/streams/:path*', headers: appCsp },
      { source: '/videos/:path*', headers: appCsp },
      { source: '/overlay/:path*', headers: appCsp },
      { source: '/users/:path*', headers: appCsp },
      { source: '/auth/:path*', headers: appCsp },
    ];
  },
}

module.exports = nextConfig