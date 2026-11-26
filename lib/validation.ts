// Server-side validation for user-supplied RTMP URLs and stream keys.
//
// A malicious RTMP URL must never reach a shell command (C1: command
// injection via stopStream) or a log line (H4: stream keys in server.log).
// Validation happens at the API boundary (stream create/update, overlay
// upload) AND the stop path never interpolates the URL into a shell at
// all — this module is the first layer, not the only one.

// Only the characters a real RTMP URL needs. In particular this rejects
// shell metacharacters: $ ` ; " ' \ space ( ) < > | & and newlines.
export const RTMP_URL_RE = /^rtmps?:\/\/[A-Za-z0-9._:\/?=&%+\-]+$/;
export const MAX_RTMP_URL_LENGTH = 500;

// A YouTube stream key is plain alphanumerics plus '-' / '_' (max 100).
export const YOUTUBE_STREAM_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

// Returns an error message when the URL is not acceptable, else null.
export function validateRtmpUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) {
    return 'RTMP URL is required';
  }
  if (url.length > MAX_RTMP_URL_LENGTH) {
    return 'RTMP URL is too long (max 500 characters)';
  }
  if (!RTMP_URL_RE.test(url)) {
    return 'Invalid RTMP URL — only letters, digits and . _ : / ? = & % + - are allowed';
  }
  // If this is a YouTube RTMP URL, the key after /live2/ must be a plain
  // stream key (the client builds this URL by concatenating the key).
  const yt = url.match(
    /^(?:rtmps?:\/\/[a-z]\.rtmp\.youtube\.com\/live2(?:\?backup=1)?\/)([^/?#]+)$/i
  );
  if (yt && !YOUTUBE_STREAM_KEY_RE.test(yt[1])) {
    return 'Invalid YouTube stream key';
  }
  return null;
}

// Parse a boolean form/JSON field. Accepts real booleans and the string
// forms a multipart form or JSON client sends ('1'/'0', 'true'/'false').
// Returns true/false, or null when the value is present but not a boolean
// (caller turns that into a 400). Absent (undefined/null) returns the
// given default instead of null, so callers can default a setting ON.
export function parseBooleanField(value: unknown, defaultValue = true): boolean | null {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  }
  return null;
}

// YouTube RTMP is blocked/throttled from this sandbox (port 1935) while
// RTMPS on port 443 works. Normalize a plain-rtmp YouTube URL to rtmps
// at spawn time so stored rtmp:// URLs keep working and new streams
// default to the working scheme. Non-YouTube URLs are left untouched.
export function toRtmps(url: string): string {
  return url.replace(/^rtmp:\/\/(a|b)\.rtmp\.youtube\.com\//i, 'rtmps://$1.rtmp.youtube.com/');
}

// Mask the secret part of an RTMP URL for logs, e.g.
//   rtmp://a.rtmp.youtube.com/live2/abc123  ->  rtmp://a.rtmp.youtube.com/live2/****
// Any rtmp(s):// URL embedded in a longer line is masked the same way, so
// raw FFmpeg stderr can be logged without leaking the stream key (H4).
export function maskRtmpUrl(text: string): string {
  return text.replace(/rtmps?:\/\/[^\s'"`]+/g, (url) => {
    const slash = url.lastIndexOf('/');
    // Keep scheme + host + path, hide only the final (secret) segment.
    return slash > 'rtmp://'.length ? `${url.slice(0, slash + 1)}****` : 'rtmp://****';
  });
}
