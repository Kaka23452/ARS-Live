import { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { config as appConfig } from '@/lib/config';
import { getDb } from '@/lib/database';

// OBS Browser Source Properties: the overlay's custom CSS is injected
// into the served HTML as a <style> block, so the page renders exactly
// like OBS renders it (full-frame, transparent background, no scrollbars
// or auto margins) instead of small in a corner of the 1920x1080 frame.
// A `</style` sequence in the stored CSS is stripped first so the CSS
// can never break out of its own style block.
function injectCustomCss(html: string, customCss: string): string {
  const safeCss = customCss.replace(/<\/style/gi, '');
  const styleBlock = `<style>\n${safeCss}\n</style>`;
  if (/<\/head\s*>/i.test(html)) {
    return html.replace(/<\/head\s*>/i, () => `${styleBlock}\n</head>`);
  }
  return `${html}\n${styleBlock}`;
}

// Fit to Screen: scales the served page so its content fills the frame
// (the overlay's Width x Height from Browser Source Properties). The
// Steal an Egg dashboard is 1600x900 in a 1920x1080 frame and its own
// fitV614Stage() never runs, so without this the stage sits at the
// bottom-right with the top ~2/3 blank white.
//
// How it works:
//  (a) Calls the page's own fit function first (window.fitV614Stage).
//      If that already fitted the page, the fallback below recomputes
//      the same scale from the layout size and re-applies the identical
//      transform — a harmless no-op, never a double scale.
//  (b) Otherwise scales the page's "stage" element to fit, centred:
//      scale = min(viewportW / contentW, viewportH / contentH). A
//      position:fixed stage (like #v614Stage, left:50%/top:50%) is
//      centred with translate(-50%,-50%) scale(...) about its centre —
//      scaling the <body> alone would NOT move a fixed element.
//  (c) A fixed stage whose size is CONTENT-driven (no explicit height
//      in CSS) measures shorter than its design size: the Steal an Egg
//      stage is designed 1600x900 but measures 1600x~560, so a min()
//      scale is width-limited (1.2) and the render comes up short —
//      1920x~672 in a 1920x1080 frame, black band at the bottom. The
//      design aspect matches the frame (OBS proves it), so before
//      scaling, a fixed stage wider than the frame gets its design
//      height restored (height = width * frameH / frameW); the scale
//      is then computed from the restored size and the stage fills
//      the frame exactly. No distortion: the scale stays uniform.
//  (d) Runs immediately (this script sits at the end of <body>, so the
//      stage is already in the DOM — it never waits for the load event
//      alone), then on DOMContentLoaded / load / resize, plus delayed
//      retries in case the page's own scripts run late.
//  (e) No-op when the content already fits exactly (scale ~ 1), so
//      pages that already fit are never distorted. Never throws: any
//      error is swallowed so a bad page still renders.
const FIT_TO_SCREEN_SCRIPT = `(function () {
  var RETRY_MS = [500, 1500, 3000];
  function vw() { return window.innerWidth; }
  function vh() { return window.innerHeight; }
  function findStage() {
    var best = null, bestArea = 0, i, el, w, h;
    var cands = document.querySelectorAll('[id*="stage" i], [class*="stage" i]');
    for (i = 0; i < cands.length; i++) {
      el = cands[i]; w = el.offsetWidth; h = el.offsetHeight;
      if (w > 0 && h > 0 && w * h > bestArea) { best = el; bestArea = w * h; }
    }
    if (best) return best;
    if (document.body) {
      var all = document.body.querySelectorAll('*');
      for (i = 0; i < all.length; i++) {
        el = all[i];
        var cs = window.getComputedStyle(el);
        if (cs.position === 'fixed' || cs.position === 'absolute') {
          w = el.offsetWidth; h = el.offsetHeight;
          if (w > 0 && h > 0 && w * h > bestArea) { best = el; bestArea = w * h; }
        }
      }
    }
    if (best) return best;
    if (document.body) {
      var kids = document.body.children;
      for (i = 0; i < kids.length; i++) {
        w = kids[i].offsetWidth; h = kids[i].offsetHeight;
        if (w > 0 && h > 0 && w * h > bestArea) { best = kids[i]; bestArea = w * h; }
      }
    }
    return best;
  }
  function fitOnce() {
    try {
      if (typeof window.fitV614Stage === 'function') {
        try { window.fitV614Stage(); } catch (e) {}
      }
      var stage = findStage();
      if (!stage) return;
      // Scale from the stage's layout size (offsetWidth/Height are
      // unaffected by any transform already applied, so re-runs are
      // idempotent — they recompute the same scale, never compound it).
      // The no-op test is on the SCALE, not on "inside the viewport":
      // a stage smaller than the frame must scale UP to fill it; only
      // scale ~ 1 (content already exactly the frame size) is a no-op.
      var cw = stage.offsetWidth, ch = stage.offsetHeight;
      if (!cw || !ch) return;
      var pos = window.getComputedStyle(stage).position;
      if (pos === 'fixed' || pos === 'absolute') {
        // Restore a content-sized fixed stage to its design height.
        // #v614Stage has no explicit height in CSS, so it measures at
        // its content height (~560) instead of its design height (900):
        // aspect 1600/560 is wider than the frame, the min() scale is
        // width-limited (1.2), and the render comes up short (black
        // band). The design aspect matches the frame (the same page
        // fills the frame in OBS), so designH = width * frameH/frameW.
        // Only applied when the stage is wider than the frame; a stage
        // already at design size has aspect == frame aspect, so the
        // restore is a no-op for it. Re-measure after restoring, so the
        // scale below is computed from the restored size. Idempotent:
        // on re-runs the stage already has the restored height.
        if (cw / ch > (vw() / vh()) * 1.005) {
          stage.style.height = (cw * vh() / vw()) + 'px';
          ch = stage.offsetHeight;
          if (!ch) return;
        }
      }
      var scale = Math.min(vw() / cw, vh() / ch);
      if (!isFinite(scale) || scale <= 0) return;
      if (Math.abs(scale - 1) < 0.005) return;
      if (pos === 'fixed' || pos === 'absolute') {
        stage.style.left = '50%';
        stage.style.top = '50%';
        stage.style.transform = 'translate(-50%, -50%) scale(' + scale + ')';
        stage.style.transformOrigin = 'center center';
      } else {
        stage.style.transform = 'scale(' + scale + ')';
        stage.style.transformOrigin = 'top left';
        var ml = (vw() - cw * scale) / 2, mt = (vh() - ch * scale) / 2;
        if (ml > 0) stage.style.marginLeft = ml + 'px';
        if (mt > 0) stage.style.marginTop = mt + 'px';
      }
    } catch (e) {}
  }
  function run() {
    fitOnce();
    for (var i = 0; i < RETRY_MS.length; i++) setTimeout(fitOnce, RETRY_MS[i]);
  }
  run();
  document.addEventListener('DOMContentLoaded', fitOnce);
  window.addEventListener('load', fitOnce);
  window.addEventListener('resize', fitOnce);
})();`;

function injectFitScript(html: string): string {
  const scriptBlock = `<script>\n${FIT_TO_SCREEN_SCRIPT}\n</script>`;
  if (/<\/body\s*>/i.test(html)) {
    return html.replace(/<\/body\s*>/i, () => `${scriptBlock}\n</body>`);
  }
  return `${html}\n${scriptBlock}`;
}

// Overlay state sync: the dashboard preview (the user's browser) and the
// live stream (the server's Chromium) are two separate browsers with two
// separate localStorages. Changes made through Interact in the preview
// used to stay in the user's browser only and never reach the stream.
//
// This script syncs localStorage through the server, so a change made in
// either browser appears in the other:
//  (a) The server embeds the saved state into the page before serving it,
//      and this script applies it to localStorage synchronously, before
//      the dashboard's own scripts read it. The script is injected as the
//      FIRST thing in <head> so it always runs first.
//  (b) Every localStorage write (setItem / removeItem / clear) is wrapped
//      and debounced, then the whole localStorage is POSTed to
//      /api/overlay-state/<html_dir> — in the preview iframe via the
//      parent page (postMessage 'qc-state-save', see
//      pages/overlay/index.tsx), because the sandboxed iframe has no
//      session cookie and its direct POST gets 401; the stream's Chromium
//      never edits state, so its direct POSTs (which 401) are harmless.
//  (c) Every 5s the script polls the server state. If the server state is
//      newer, came from the OTHER browser (different clientId), and its
//      content actually differs from this page's localStorage, the page
//      reloads so the fresh state is applied on load. The content check
//      stops reload loops when a browser re-saves identical state.
//
//  (d) localStorage is BLOCKED in this document: it is served with CSP
//      `sandbox allow-scripts` (no allow-same-origin), so its origin is
//      opaque in BOTH the preview iframe and the server's Chromium —
//      reading localStorage throws. The page's own code (image registry,
//      settings, Discord history) all read localStorage in try/catch and
//      silently fall back to hardcoded defaults when it throws, so
//      without help the stream would show DEFAULTS, not the user's saved
//      state — and the embedded state in (a) would be silently dropped.
//      This script therefore probes storage first, and when blocked it
//      installs an in-memory Storage shim (seeded from the embedded
//      state) before any page script runs, so the page works exactly as
//      if storage existed. If the browser refuses the shim, behaviour
//      falls back to the old (blocked) one — nothing throws.
//
// The state lives in data/overlay-files/<html_dir>/state.json. The state
// API's POST requires login; GET stays open (the server's Chromium and
// the sandboxed document must be able to READ it, and the state is the
// dashboard's own public display data). Do not store anything sensitive
// in overlay state. The embedded JSON is escaped (< > & as unicode) so a
// state value can never break out of its script tag.
function readOverlayState(htmlDir: string): { updatedAt: number; clientId: string; state: Record<string, string> } | null {
  try {
    if (!/^[a-f0-9]{32}$/.test(htmlDir)) return null;
    const base = path.resolve(appConfig.storage.overlayDir);
    const file = path.resolve(base, htmlDir, 'state.json');
    if (!file.startsWith(base + path.sep)) return null;
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed.state !== 'object' || !parsed.state) return null;
    return { updatedAt: parsed.updatedAt || 0, clientId: parsed.clientId || '', state: parsed.state };
  } catch (e) {
    return null;
  }
}

function injectStateSyncScript(html: string, htmlDir: string, embedded: { updatedAt: number; clientId: string; state: Record<string, string> } | null): string {
  const embeddedJson = JSON.stringify(embedded || { updatedAt: 0, clientId: '', state: {} })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  const script = `(function () {
  var DIR = ${JSON.stringify(htmlDir)};
  var STATE_URL = "/api/overlay-state/" + DIR;
  var CLIENT_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var lastAppliedAt = 0;
  var lastAppliedJson = "";
  var lastSavedAt = 0;
  // (d) Probe: is localStorage actually usable in this document? The
  // overlay is served with CSP sandbox (opaque origin), so in BOTH the
  // preview iframe and the server's Chromium the access below throws.
  // When blocked, install an in-memory Storage shim BEFORE the page's
  // own scripts run (this script is first in <head>), seeded from the
  // embedded server state in the block below. The shim's own methods
  // schedule a push, like the Storage.prototype wrapper further down
  // does for real storage. If the browser refuses the install, the page
  // keeps the old blocked behaviour — nothing here ever throws.
  var __qcStorageBlocked = false;
  try {
    var __qcProbe = '__qc_probe_' + Date.now();
    localStorage.setItem(__qcProbe, '1');
    localStorage.removeItem(__qcProbe);
  } catch (e) { __qcStorageBlocked = true; }
  var __qcSeeding = false;
  if (__qcStorageBlocked) {
    try {
      var __qcStore = {};
      var __qcShim = {
        getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(__qcStore, k) ? __qcStore[k] : null; },
        setItem: function (k, v) { __qcStore[String(k)] = String(v); if (!__qcSeeding) schedulePush(); },
        removeItem: function (k) { delete __qcStore[String(k)]; if (!__qcSeeding) schedulePush(); },
        clear: function () { for (var k in __qcStore) delete __qcStore[k]; if (!__qcSeeding) schedulePush(); },
        key: function (i) { var ks = Object.keys(__qcStore); return (i >= 0 && i < ks.length) ? ks[i] : null; }
      };
      Object.defineProperty(__qcShim, 'length', { get: function () { return Object.keys(__qcStore).length; } });
      Object.defineProperty(window, 'localStorage', { value: __qcShim, configurable: true, writable: true });
    } catch (e) {}
  }
  try {
    var embedded = window.__QC_STATE__ || null;
    if (embedded && embedded.state) {
      __qcSeeding = true;
      var keys = Object.keys(embedded.state);
      for (var i = 0; i < keys.length; i++) {
        try { localStorage.setItem(keys[i], embedded.state[keys[i]]); } catch (e) {}
      }
      __qcSeeding = false;
      lastAppliedAt = embedded.updatedAt || 0;
      lastAppliedJson = JSON.stringify(embedded.state);
    }
  } catch (e) { __qcSeeding = false; }
  function snapshot() {
    var all = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        all[k] = localStorage.getItem(k);
      }
    } catch (e) {}
    return all;
  }
  function qcInPreview() {
    try { return window.parent && window.parent !== window; } catch (e) { return false; }
  }
  var __qcSaveSeq = 0;
  function pushState() {
    try {
      var body = JSON.stringify({ state: snapshot(), clientId: CLIENT_ID });
      // In the preview iframe the direct POST below gets 401: the
      // sandboxed document has an opaque origin and no session cookie.
      // Hand the state to the parent page instead (postMessage
      // 'qc-state-save') — it has the session and POSTs with it, then
      // replies 'qc-state-save-result' with the saved updatedAt. The
      // 5s poll below is the safety net: a missing ack only leaves
      // lastSavedAt stale, and the poll's clientId check already stops
      // this browser reloading on its own save.
      if (qcInPreview()) {
        var id = 's' + (++__qcSaveSeq) + '_' + Date.now().toString(36);
        try { window.parent.postMessage({ type: 'qc-state-save', id: id, dir: DIR, body: body }, '*'); } catch (e) {}
        return;
      }
      fetch(STATE_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: body, keepalive: true })
        .then(function (r) { return r.json(); })
        .then(function (j) { if (j && j.updatedAt) lastSavedAt = j.updatedAt; })
        .catch(function () {});
    } catch (e) {}
  }
  try {
    window.addEventListener('message', function (ev) {
      try {
        var d = ev && ev.data;
        if (d && d.type === 'qc-state-save-result' && d.updatedAt) lastSavedAt = Number(d.updatedAt) || lastSavedAt;
      } catch (e) {}
    });
  } catch (e) {}
  var pushTimer = null;
  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(pushState, 800);
  }
  try {
    var _set = Storage.prototype.setItem;
    var _rem = Storage.prototype.removeItem;
    var _clr = Storage.prototype.clear;
    Storage.prototype.setItem = function (k, v) { _set.call(this, k, v); schedulePush(); };
    Storage.prototype.removeItem = function (k) { _rem.call(this, k); schedulePush(); };
    Storage.prototype.clear = function () { _clr.call(this); schedulePush(); };
  } catch (e) {}
  setInterval(function () {
    fetch(STATE_URL, { method: "GET" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.updatedAt || !j.state) return;
        if (j.updatedAt <= lastAppliedAt) return;
        if (j.clientId && j.clientId === CLIENT_ID) return;
        if (j.updatedAt <= lastSavedAt) return;
        var serverJson = JSON.stringify(j.state);
        if (serverJson === lastAppliedJson) { lastAppliedAt = j.updatedAt; return; }
        var liveJson = JSON.stringify(snapshot());
        if (serverJson === liveJson) { lastAppliedAt = j.updatedAt; lastAppliedJson = serverJson; return; }
        location.reload();
      })
      .catch(function () {});
  }, 5000);
})();`;
  const scriptBlock = `<script>\nwindow.__QC_STATE__ = ${embeddedJson};\n${script}\n</script>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n${scriptBlock}`);
  }
  return `${scriptBlock}\n${html}`;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

// Serves uploaded overlay files (HTML + its assets) to the Chromium
// "Browser Source" and to the dashboard preview iframe.
//
// NOTE: this route has no login check on purpose — the Chromium instance
// launched by the server has no user session. The files live under a
// random 32-hex directory name, so the URL is unguessable. Do not put
// anything sensitive in an overlay upload.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { path: filePath } = req.query;

  if (!filePath || typeof filePath !== 'object') {
    return res.status(400).json({ error: 'Invalid file path' });
  }

  const filename = filePath.join('/');
  // C2: overlay files live in the non-public overlay dir (data/overlay-files),
  // never under public/ — so they can only ever be served through this
  // route, with the sandbox headers below.
  const overlayBase = appConfig.storage.overlayDir;
  const fullPath = path.join(overlayBase, filename);

  // Security: ensure the path doesn't escape the overlays directory.
  // The trailing path.sep matters: a bare startsWith also matches a
  // sibling directory (e.g. overlay-files2). The == case stays allowed
  // — the path IS the base directory itself, so it is inside.
  const resolvedPath = path.resolve(fullPath);
  const resolvedBase = path.resolve(overlayBase);

  if (resolvedPath !== resolvedBase && !resolvedPath.startsWith(resolvedBase + path.sep)) {
    return res.status(403).json({ error: 'Access denied' });
  }

  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    return res.status(404).json({ error: 'File not found' });
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    // C2: an uploaded overlay HTML must never run as app-origin JS, even
    // though it is served from this app's origin for Chromium. The
    // sandboxed CSP header makes the document opaque: its scripts cannot
    // reach the parent page or call app APIs with a viewer's session.
    // nosniff stops the browser from sniffing a non-HTML file as HTML.
    //
    // `sandbox allow-scripts` (not bare `sandbox`): scripts MUST run —
    // the dashboard's own JS (timers, live spawns, its own fit) and the
    // injected Fit to Screen script below both need it. Verified with a
    // headless-Chrome probe: bare `sandbox` blocks ALL scripts, which is
    // why fitV614Stage never ran and the stage never fitted. allow-scripts
    // does NOT re-open C2: the document still has an opaque origin
    // (window.origin === 'null') because allow-same-origin is absent
    // here AND in the preview iframe's sandbox attribute — that opaque
    // origin, not the script block, is what keeps overlay scripts away
    // from the app origin and the viewer's session.
    'Content-Security-Policy': 'sandbox allow-scripts',
    'X-Content-Type-Options': 'nosniff',
  };

  // HTML files: always inject the state-sync script (so Interact changes
  // in the preview reach the live stream), plus the overlay's custom CSS
  // (Browser Source Properties) and, when Fit to Screen is ON, the fit
  // script before serving. The first path segment is the overlay's random
  // html_dir; if no overlay row matches, serve the file unchanged (but
  // still with the state sync, keyed by that dir). fit_to_screen NULL
  // (a row from before the migration) counts as ON — the migration
  // backfills existing rows to 1.
  if (ext === '.html' || ext === '.htm') {
    let customCss = '';
    let fitToScreen = false;
    try {
      const db = await getDb();
      const row = await db.get('SELECT custom_css, fit_to_screen FROM overlays WHERE html_dir = ?', [filePath[0]]);
      if (row) {
        if (typeof row.custom_css === 'string') customCss = row.custom_css;
        fitToScreen = row.fit_to_screen !== 0;
      }
    } catch (e) {
      console.error('[overlay-serve] overlay lookup failed:', e);
    }
    let html = fs.readFileSync(resolvedPath, 'utf-8');
    html = injectStateSyncScript(html, filePath[0], readOverlayState(filePath[0]));
    if (customCss) html = injectCustomCss(html, customCss);
    if (fitToScreen) html = injectFitScript(html);
    headers['Content-Length'] = String(Buffer.byteLength(html, 'utf-8'));
    res.writeHead(200, headers);
    res.end(html);
    return;
  }

  const stat = fs.statSync(resolvedPath);
  headers['Content-Length'] = String(stat.size);
  res.writeHead(200, headers);
  fs.createReadStream(resolvedPath).pipe(res);
}
