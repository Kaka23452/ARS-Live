import { useState, useEffect, useRef } from 'react';
import { checkSsrAuth } from '@/lib/authMiddleware';
import { GetServerSidePropsContext } from 'next';
import axios from 'axios';
import toast from 'react-hot-toast';
import Layout from '@/components/Layout';

export const getServerSideProps = async (context: GetServerSidePropsContext) => {
  // Shared SSR guard (review item 22b): the session-only check is
  // replaced — the DB row is re-read, so a blocked/deleted user (or a
  // session sealed before an admin password reset) is redirected to
  // login instead of seeing the page shell.
  const auth = await checkSsrAuth(context);
  if ('redirect' in auth) {
    return auth;
  }

  return { props: {} };
};

interface Overlay {
  id: number;
  name: string;
  html_dir: string;
  html_filename: string;
  html_original_name: string;
  music_filename: string | null;
  music_original_name: string | null;
  rtmp_url: string;
  quality: string;
  width: number;
  height: number;
  custom_css: string;
  fit_to_screen: number;
  status: string;
  pid: number | null;
  started_at: string | null;
  error_message: string | null;
  created_at: string;
}

// OBS Browser Source Properties default: transparent background, no
// auto margins, no scrollbars — the same CSS OBS ships with, so the page
// fills the frame exactly like it does in OBS.
const OBS_DEFAULT_CSS = 'body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }';

interface OverlayStatus {
  active: boolean;
  overlay: Overlay | null;
  runtime: { pid: number | null; startedAt: string; restarts: number; display: string } | null;
  stats: { lastBitrate: number; lastFps: number; lastUpdate: string } | null;
}

function maskRtmpUrl(url: string): string {
  const idx = url.lastIndexOf('/');
  if (idx === -1) return '••••';
  return `${url.slice(0, idx + 1)}••••`;
}

function formatUptime(startedAt: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function OverlayStudioPage() {
  const [overlays, setOverlays] = useState<Overlay[]>([]);
  const [status, setStatus] = useState<OverlayStatus | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const [interact, setInteract] = useState(false);
  const [now, setNow] = useState(Date.now());

  // Upload form
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState<'youtube' | 'custom'>('youtube');
  const [streamKey, setStreamKey] = useState('');
  const [useBackup, setUseBackup] = useState(false);
  const [rtmpUrl, setRtmpUrl] = useState('');
  const [quality, setQuality] = useState<'720p' | '1080p' | '720p-4000k' | 'auto'>('auto');
  const [htmlFile, setHtmlFile] = useState<File | null>(null);
  const [musicFile, setMusicFile] = useState<File | null>(null);

  // Browser Source Properties (OBS-like)
  const [width, setWidth] = useState(1920);
  const [height, setHeight] = useState(1080);
  const [customCss, setCustomCss] = useState(OBS_DEFAULT_CSS);
  const [fitToScreen, setFitToScreen] = useState(true);
  const [previewNonce, setPreviewNonce] = useState(0);

  const previewRef = useRef<HTMLDivElement>(null);
  const [previewWidth, setPreviewWidth] = useState(960);

  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const update = () => setPreviewWidth(el.clientWidth || 960);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isLoading]);

  useEffect(() => {
    fetchAll();
    const interval = setInterval(fetchAll, 5000);
    return () => clearInterval(interval);
  }, []);

  // Uptime ticker (1s) while an overlay is running.
  useEffect(() => {
    if (!status?.active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status?.active]);

  const fetchAll = async () => {
    try {
      // 10s timeout on both calls: without it, a hung request leaves
      // Promise.all pending forever and the Studio stays on
      // "Loading Overlay Studio..." (seen 2026-11-26 — a stuck server
      // process never answered list/status). On timeout axios rejects,
      // the catch logs it, `finally` clears isLoading so the page
      // renders, and the 5s poll retries.
      const [listRes, statusRes] = await Promise.all([
        axios.get('/api/overlay/list', { timeout: 10000 }),
        axios.get('/api/overlay/status', { timeout: 10000 }),
      ]);
      setOverlays(listRes.data.overlays || []);
      setStatus(statusRes.data);
      if (statusRes.data?.overlay?.id) {
        setSelectedId(statusRes.data.overlay.id);
      }
    } catch (error) {
      console.error('Failed to fetch overlays:', error);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (platform === 'youtube' && streamKey) {
      const baseUrl = useBackup
        ? 'rtmp://b.rtmp.youtube.com/live2?backup=1'
        : 'rtmp://a.rtmp.youtube.com/live2';
      setRtmpUrl(`${baseUrl}/${streamKey}`);
    }
  }, [platform, streamKey, useBackup]);

  const selected = overlays.find((o) => o.id === selectedId) || status?.overlay || null;
  const previewUrl = selected
    ? `/api/overlay-serve/${selected.html_dir}/${encodeURIComponent(selected.html_filename)}`
    : null;
  const runningOverlay = status?.active ? status.overlay : null;
  // The stage matches the selected overlay's frame size (default
  // 1920x1080), scaled to fit — so the preview shows what the stream sees.
  const previewW = selected?.width || 1920;
  const previewH = selected?.height || 1080;
  const scale = previewWidth / previewW;

  // V640: postMessage bridge for overlay image uploads (Steal an Egg).
  // The sandboxed preview iframe cannot reach /api/overlay-images/
  // directly: zrok's interstitial returns HTML (not API JSON) for browser
  // User-Agent POSTs, and the iframe (opaque origin, no allow-same-origin)
  // cannot send the interstitial-bypass cookie. So the dashboard posts the
  // image to this parent page (top-level, has the cookies), which does the
  // fetch and posts the result back. The dir must match the currently
  // previewed overlay's html_dir, so an overlay can only write to its own
  // image bucket. The iframe sandbox is NOT changed (no allow-same-origin,
  // C2 stays closed).
  // P2-3 sender checks (Dec 2026): the iframe's origin is OPAQUE, so a
  // strict `window.location.origin` check would break the bridge — its
  // messages arrive with ev.origin === 'null'. The allowlist is therefore
  // exactly 'null' (current sandboxed iframe) or the app origin (only if
  // the sandbox ever gains allow-same-origin); any other origin is
  // dropped. On top of that, ev.source must be the preview iframe's own
  // contentWindow, so a message from any other window is dropped even if
  // it somehow claims the right origin. Replies still use '*' as the
  // target origin: the target window has an opaque origin, so there is no
  // namable origin to target — '*' is unavoidable there. The replies are
  // safe anyway: they go only to the validated ev.source (never
  // broadcast) and carry only that overlay's own result data.
  const previewIframeRef = useRef<HTMLIFrameElement>(null);
  const selectedDirRef = useRef<string | null>(null);
  useEffect(() => {
    selectedDirRef.current = selected?.html_dir || null;
  }, [selected?.html_dir]);

  useEffect(() => {
    const onMsg = async (ev: MessageEvent) => {
      try {
        // P2-3: only the sandboxed preview iframe may talk to this bridge.
        // Its origin is opaque ('null'); the app origin is allowed too so
        // the bridge survives a future sandbox change, nothing else is.
        if (ev.origin !== 'null' && ev.origin !== window.location.origin) return;
        // And the sender must actually BE the preview iframe, not just
        // claim its origin (e.g. another window/tab that got a reference).
        const previewWin = previewIframeRef.current?.contentWindow;
        if (!previewWin || ev.source !== previewWin) return;
        const d: any = ev && (ev as any).data;
        if (!d || typeof d !== 'object') return;
        // Correlation ids are echoed back in replies: only a short string
        // is accepted (the overlay sends e.g. 'u3_kx2…'). qc-image-delete
        // sends no id, so a missing id is fine — a wrong-typed one is not.
        if (d.id !== undefined && (typeof d.id !== 'string' || d.id.length === 0 || d.id.length > 128)) return;
        if (d.type !== 'qc-image-upload' && d.type !== 'qc-image-delete' && d.type !== 'qc-image-list' && d.type !== 'qc-image-fetch' && d.type !== 'qc-state-save') return;
        const dir = String(d.dir || '');
        if (!/^[a-f0-9]{32}$/.test(dir)) return;
        if (dir !== selectedDirRef.current) return;
        // V641: list the overlay's server images, so the dashboard can
        // discover them without a localStorage registry (blocked in the
        // sandboxed preview iframe).
        if (d.type === 'qc-state-save') {
          // State sync via the parent (overlay-serve injected script):
          // the sandboxed iframe has no session cookie, so its direct
          // POST to /api/overlay-state gets 401. It hands the state to
          // this parent page instead, which POSTs with the session.
          // Without this, preview edits (admin changes, Discord events)
          // never reach state.json, and the stream never sees them.
          // The body is the same JSON the script would POST directly;
          // the server validates it the same way (state + clientId).
          try {
            const body = typeof d.body === 'string' ? d.body : '';
            let ok = false;
            let updatedAt: number | null = null;
            if (body) {
              const r = await fetch('/api/overlay-state/' + dir, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain' },
                body,
              });
              ok = r.ok;
              try { const j = await r.json(); if (j && j.updatedAt) updatedAt = Number(j.updatedAt); } catch (e) {}
            }
            try { (ev.source as any)?.postMessage({ type: 'qc-state-save-result', id: d.id, ok, updatedAt }, '*'); } catch (e) {}
          } catch (e) {}
          return;
        }
        if (d.type === 'qc-image-list') {
          let files: string[] = [];
          try {
            const r = await fetch('/api/overlay-images/' + dir, { method: 'GET' });
            if (r.ok) {
              const j = await r.json();
              if (j && j.ok && Array.isArray(j.files)) files = j.files.filter((f: unknown) => typeof f === 'string');
            }
          } catch (e) {}
          try { (ev.source as any)?.postMessage({ type: 'qc-image-list-result', id: d.id, files }, '*'); } catch (e) {}
          return;
        }
        // V642: fetch an image's bytes for the preview iframe. The sandboxed
        // iframe's own <img> loads get zrok's interstitial (opaque origin,
        // no bypass cookie), so the <img> breaks and renders its alt text
        // ("King Snake" at 64px) instead of the picture. The parent (top
        // level, has the cookies) fetches the bytes and posts them back as
        // a data URL. Restricted to the previewed overlay's own image
        // bucket, image content-types only, 10 MB cap — the iframe must not
        // be able to use the parent as a fetch proxy for other paths.
        if (d.type === 'qc-image-fetch') {
          let dataUrl: string | null = null;
          try {
            const u = String(d.url || '');
            const m = u.match(/^\/api\/overlay-serve\/([a-f0-9]{32})\/images\/([A-Za-z0-9][A-Za-z0-9._-]*\.(?:jpe?g|png|webp|gif))$/i);
            if (m && m[1].toLowerCase() === dir) {
              const r = await fetch(u, { method: 'GET' });
              const ct = String(r.headers.get('content-type') || '');
              if (r.ok && /^image\//i.test(ct)) {
                const blob = await r.blob();
                if (blob.size <= 10 * 1024 * 1024) {
                  dataUrl = await new Promise<string | null>((resolve) => {
                    const fr = new FileReader();
                    fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
                    fr.onerror = () => resolve(null);
                    fr.readAsDataURL(blob);
                  });
                }
              }
            }
          } catch (e) {}
          try { (ev.source as any)?.postMessage({ type: 'qc-image-fetch-result', id: d.id, dataUrl }, '*'); } catch (e) {}
          return;
        }
        const key = String(d.key || '');
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) return;
        if (d.type === 'qc-image-delete') {
          try {
            await fetch('/api/overlay-images/' + dir, {
              method: 'POST',
              headers: { 'Content-Type': 'text/plain' },
              body: JSON.stringify({ action: 'delete', key }),
            });
          } catch (e) {}
          return;
        }
        const dataUrl = String(d.dataUrl || '');
        if (!/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
          try { (ev.source as any)?.postMessage({ type: 'qc-image-upload-result', id: d.id, url: null }, '*'); } catch (e) {}
          return;
        }
        let url: string | null = null;
        try {
          const r = await fetch('/api/overlay-images/' + dir, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ action: 'upload', key, dataUrl }),
          });
          if (r.ok) {
            const j = await r.json();
            if (j && j.ok && j.url) url = String(j.url);
          } else {
            // A definite server rejection (413 quota/full, 429 rate
            // limit, 400 bad image): the direct retry from the iframe
            // would fail identically, so tell the user NOW — otherwise
            // the overlay silently falls back to a preview-only
            // IndexedDB ref and the image never reaches the stream.
            // Network/timeout failures stay silent: the direct retry
            // may still succeed.
            let msg = '';
            try { const j = await r.json(); msg = String(j?.error || ''); } catch (e) {}
            if (msg) toast.error(`Image upload rejected by the server (${msg}) — this image will NOT show on the stream.`);
          }
        } catch (e) {}
        try { (ev.source as any)?.postMessage({ type: 'qc-image-upload-result', id: d.id, url }, '*'); } catch (e) {}
      } catch (e) {}
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name || !rtmpUrl) {
      toast.error('Please fill in the name and RTMP URL / stream key');
      return;
    }
    if (!htmlFile) {
      toast.error('Please choose an HTML file');
      return;
    }
    setIsUploading(true);
    try {
      const formData = new FormData();
      formData.append('name', name);
      formData.append('rtmpUrl', rtmpUrl);
      formData.append('quality', quality);
      formData.append('width', String(width));
      formData.append('height', String(height));
      formData.append('customCss', customCss);
      formData.append('fitToScreen', fitToScreen ? '1' : '0');
      formData.append('html', htmlFile);
      if (musicFile) formData.append('music', musicFile);
      const res = await axios.post('/api/overlay/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      toast.success('Overlay uploaded! You can start it from the list below.');
      setName('');
      setStreamKey('');
      setRtmpUrl('');
      setHtmlFile(null);
      setMusicFile(null);
      setWidth(1920);
      setHeight(1080);
      setCustomCss(OBS_DEFAULT_CSS);
      setFitToScreen(true);
      setSelectedId(res.data.id);
      fetchAll();
    } catch (error: any) {
      toast.error(error.response?.data?.error || 'Failed to upload overlay');
    } finally {
      setIsUploading(false);
    }
  };

  const handleStart = async (overlayId: number) => {
    try {
      await axios.post('/api/overlay/start', { overlayId });
      toast.success('Overlay stream started');
      fetchAll();
    } catch (error: any) {
      toast.error(error.response?.data?.error || 'Failed to start overlay stream');
    }
  };

  const handleStop = async (overlayId: number) => {
    try {
      await axios.post('/api/overlay/stop', { overlayId });
      toast.success('Overlay stream stopped');
      fetchAll();
    } catch (error: any) {
      toast.error(error.response?.data?.error || 'Failed to stop overlay stream');
    }
  };

  const handleFitToggle = async (overlayId: number, value: boolean) => {
    try {
      await axios.post('/api/overlay/update', { overlayId, fitToScreen: value });
      setOverlays((prev) =>
        prev.map((o) => (o.id === overlayId ? { ...o, fit_to_screen: value ? 1 : 0 } : o))
      );
      // Reload the preview so the new setting shows immediately.
      setPreviewNonce((n) => n + 1);
    } catch (error: any) {
      toast.error(error.response?.data?.error || 'Failed to update Fit to Screen');
    }
  };

  const handleDelete = async (overlayId: number) => {
    if (!window.confirm('Delete this overlay and its uploaded files?')) return;
    try {
      await axios.post('/api/overlay/delete', { overlayId });
      toast.success('Overlay deleted');
      if (selectedId === overlayId) setSelectedId(null);
      fetchAll();
    } catch (error: any) {
      toast.error(error.response?.data?.error || 'Failed to delete overlay');
    }
  };

  return (
    <Layout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-foreground mb-2">Overlay Studio</h1>
          <p className="text-muted-foreground">
            OBS-style scene (default 1920x1080): an HTML file runs as the Browser Source and
            music plays as the Media Source, streamed live to YouTube.
          </p>
        </div>

        {isLoading ? (
          <div className="text-center py-12">
            <p className="text-muted-foreground">Loading Overlay Studio...</p>
          </div>
        ) : (
          <>
            {/* 1920x1080 stage */}
            <div className="bg-card border border-border rounded-lg p-6 mb-8">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold text-foreground">
                  Stage — {previewW}x{previewH}
                  {selected && <span className="text-muted-foreground font-normal"> · {selected.name}</span>}
                </h2>
                <div className="flex items-center gap-3">
                  {runningOverlay && (
                    <span className="text-xs font-semibold text-red-500 flex items-center">
                      <span className="w-2 h-2 bg-red-500 rounded-full mr-2 animate-pulse" />
                      LIVE
                    </span>
                  )}
                  <button
                    onClick={() => setInteract(!interact)}
                    disabled={!previewUrl}
                    className="px-3 py-1.5 text-sm bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/80 disabled:opacity-50"
                  >
                    {interact ? 'Interact: ON (click inside the page)' : 'Interact: OFF'}
                  </button>
                </div>
              </div>

              <div
                ref={previewRef}
                className="w-full overflow-hidden rounded-lg border border-border bg-black"
                style={{ aspectRatio: `${previewW} / ${previewH}` }}
              >
                {previewUrl ? (
                  <iframe
                    key={`${previewUrl}#${previewNonce}`}
                    ref={previewIframeRef}
                    src={previewUrl}
                    title="Overlay preview"
                    // C2: NO allow-same-origin. With allow-scripts +
                    // allow-same-origin together, the iframe's scripts run
                    // in the app origin and can call authenticated APIs
                    // with the viewer's session. Without same-origin the
                    // preview cannot use localStorage/cookies, so preview
                    // state is ephemeral — that is the safe trade-off.
                    sandbox="allow-scripts allow-forms allow-modals allow-popups"
                    style={{
                      width: previewW,
                      height: previewH,
                      transform: `scale(${scale})`,
                      transformOrigin: 'top left',
                      border: 0,
                      background: '#000',
                      pointerEvents: interact ? 'auto' : 'none',
                    }}
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <p className="text-muted-foreground">
                      No overlay yet — upload an HTML file below to fill the stage.
                    </p>
                  </div>
                )}
              </div>

              <p className="text-xs text-muted-foreground mt-3">
                Preview shows exactly what the stream sees ({previewW}x{previewH}, scaled to fit).
                Turn Interact ON to click inside the page. Changes you make here sync to
                the server and reach the stream (the preview sends them through this
                page, which has your login); the stream picks them up within a few
                seconds. Images you upload go to the server too, so they show on the
                stream as well — if an upload is rejected, you will see an error here.
              </p>

              {runningOverlay && status?.runtime && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-4 pt-4 border-t border-border text-sm">
                  <div>
                    <div className="text-muted-foreground">Streaming</div>
                    <div className="font-medium text-foreground">{runningOverlay.name}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Uptime</div>
                    <div className="font-medium text-foreground">
                      {formatUptime(status.runtime.startedAt)}
                      <span className="hidden">{now}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Bitrate / FPS</div>
                    <div className="font-medium text-foreground">
                      {status.stats
                        ? `${Math.round(status.stats.lastBitrate)} kbps / ${status.stats.lastFps.toFixed(1)} fps`
                        : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Auto-restarts</div>
                    <div className="font-medium text-foreground">{status.runtime.restarts} / 3</div>
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
              {/* Upload form */}
              <div className="bg-card border border-border rounded-lg p-6">
                <h2 className="text-xl font-semibold text-foreground mb-4">New Overlay</h2>
                <form onSubmit={handleUpload} className="space-y-4">
                  <div>
                    <label htmlFor="overlay-name" className="block text-sm font-medium text-foreground mb-1">
                      Overlay Name
                    </label>
                    <input
                      type="text"
                      id="overlay-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                      placeholder="Steal an Egg — Live Dashboard"
                      required
                    />
                  </div>

                  <div>
                    <label htmlFor="overlay-html" className="block text-sm font-medium text-foreground mb-1">
                      HTML File — Browser Source
                    </label>
                    <input
                      type="file"
                      id="overlay-html"
                      accept=".html,.htm"
                      onChange={(e) => setHtmlFile(e.target.files?.[0] || null)}
                      className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                      required
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      A single self-contained .html file. External images/fonts load
                      fine; local files next to it are not uploaded.
                    </p>
                  </div>

                  <div>
                    <label htmlFor="overlay-music" className="block text-sm font-medium text-foreground mb-1">
                      Music — Media Source (optional)
                    </label>
                    <input
                      type="file"
                      id="overlay-music"
                      accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.aac"
                      onChange={(e) => setMusicFile(e.target.files?.[0] || null)}
                      className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      Loops forever under the stream. Leave empty for a silent stream.
                    </p>
                  </div>

                  {/* Browser Source Properties — OBS-like */}
                  <div className="border border-border rounded-md p-4 space-y-4">
                    <h3 className="text-sm font-semibold text-foreground">Browser Source Properties</h3>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="overlay-width" className="block text-sm font-medium text-foreground mb-1">
                          Width
                        </label>
                        <input
                          type="number"
                          id="overlay-width"
                          value={width}
                          min={320}
                          max={3840}
                          onChange={(e) => setWidth(parseInt(e.target.value, 10) || 1920)}
                          className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                      </div>
                      <div>
                        <label htmlFor="overlay-height" className="block text-sm font-medium text-foreground mb-1">
                          Height
                        </label>
                        <input
                          type="number"
                          id="overlay-height"
                          value={height}
                          min={320}
                          max={3840}
                          onChange={(e) => setHeight(parseInt(e.target.value, 10) || 1080)}
                          className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                      </div>
                    </div>
                    <div>
                      <label htmlFor="overlay-css" className="block text-sm font-medium text-foreground mb-1">
                        Custom CSS
                      </label>
                      <textarea
                        id="overlay-css"
                        value={customCss}
                        onChange={(e) => setCustomCss(e.target.value)}
                        rows={3}
                        className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                      <p className="mt-1 text-xs text-muted-foreground">
                        Injected into the page when it is served, like OBS Custom CSS.
                        Default matches OBS: transparent background, no margins, no scrollbars.
                      </p>
                    </div>
                    <label className="flex items-start cursor-pointer">
                      <input
                        type="checkbox"
                        checked={fitToScreen}
                        onChange={(e) => setFitToScreen(e.target.checked)}
                        className="h-4 w-4 mt-0.5 text-primary focus:ring-primary border-border rounded"
                      />
                      <span className="ml-2 text-sm text-foreground">
                        Fit to Screen
                        <span className="block text-xs text-muted-foreground font-normal">
                          Scales the page to fill the frame — fixes pages that render
                          small or off-centre (like the Steal an Egg dashboard). Turn
                          off if your page already fits exactly.
                        </span>
                      </span>
                    </label>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-foreground mb-1">
                      Streaming Platform
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setPlatform('youtube')}
                        className={`p-3 border rounded-md cursor-pointer transition-all w-full text-sm font-medium ${
                          platform === 'youtube'
                            ? 'border-primary bg-primary/10'
                            : 'border-border hover:bg-secondary/10'
                        }`}
                      >
                        YouTube
                      </button>
                      <button
                        type="button"
                        onClick={() => setPlatform('custom')}
                        className={`p-3 border rounded-md cursor-pointer transition-all w-full text-sm font-medium ${
                          platform === 'custom'
                            ? 'border-primary bg-primary/10'
                            : 'border-border hover:bg-secondary/10'
                        }`}
                      >
                        Custom RTMP
                      </button>
                    </div>
                  </div>

                  {platform === 'youtube' ? (
                    <>
                      <div>
                        <label htmlFor="overlay-key" className="block text-sm font-medium text-foreground mb-1">
                          YouTube Stream Key
                        </label>
                        <input
                          type="text"
                          id="overlay-key"
                          value={streamKey}
                          onChange={(e) => setStreamKey(e.target.value)}
                          className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                          placeholder="xxxx-xxxx-xxxx-xxxx"
                          required
                        />
                        <p className="mt-1 text-xs text-muted-foreground">
                          YouTube Studio → Go Live → Stream Key
                        </p>
                      </div>
                      <label className="flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={useBackup}
                          onChange={(e) => setUseBackup(e.target.checked)}
                          className="h-4 w-4 text-primary focus:ring-primary border-border rounded"
                        />
                        <span className="ml-2 text-sm text-foreground">Use backup server</span>
                      </label>
                      {rtmpUrl && (
                        <div className="bg-green-50 dark:bg-green-950/20 border border-green-300 dark:border-green-800 p-3 rounded-md">
                          <code className="text-xs text-green-800 dark:text-green-200 break-all">
                            {maskRtmpUrl(rtmpUrl)}
                          </code>
                        </div>
                      )}
                    </>
                  ) : (
                    <div>
                      <label htmlFor="overlay-rtmp" className="block text-sm font-medium text-foreground mb-1">
                        Custom RTMP URL
                      </label>
                      <input
                        type="text"
                        id="overlay-rtmp"
                        value={rtmpUrl}
                        onChange={(e) => setRtmpUrl(e.target.value)}
                        className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                        placeholder="rtmp://your.server/live/stream_key"
                        required
                      />
                    </div>
                  )}

                  <div>
                    <label htmlFor="overlay-quality" className="block text-sm font-medium text-foreground mb-1">
                      Stream Quality
                    </label>
                    <select
                      id="overlay-quality"
                      value={quality}
                      onChange={(e) => setQuality(e.target.value as '720p' | '1080p' | '720p-4000k' | 'auto')}
                      className="w-full px-3 py-2 bg-input border border-border rounded-md text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="auto">Auto (recommended) — starts 720p @ 30fps</option>
                      <option value="720p">720p @ 30fps (3 Mbps)</option>
                      <option value="720p-4000k">720p @ 30fps (4 Mbps)</option>
                      <option value="1080p">1080p @ 60fps (12 Mbps)</option>
                    </select>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Only two qualities: 720p @ 30fps or 1080p @ 60fps. Auto
                      starts at 720p and steps up only if the box proves it
                      can hold it — 1080p @ 60fps needs ~2 CPU cores per
                      stream and 24 Mbps measured upload. FPS never goes
                      below 30.
                    </p>
                  </div>

                  <button
                    type="submit"
                    disabled={isUploading}
                    className="w-full px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isUploading ? 'Uploading...' : 'Upload Overlay'}
                  </button>
                </form>
              </div>

              {/* Overlay list */}
              <div className="bg-card border border-border rounded-lg p-6">
                <h2 className="text-xl font-semibold text-foreground mb-4">My Overlays</h2>
                {overlays.length === 0 ? (
                  <p className="text-muted-foreground">No overlays yet.</p>
                ) : (
                  <div className="space-y-4">
                    {overlays.map((overlay) => (
                      <div
                        key={overlay.id}
                        className={`border rounded-lg p-4 cursor-pointer ${
                          selectedId === overlay.id ? 'border-primary' : 'border-border'
                        }`}
                        onClick={() => setSelectedId(overlay.id)}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-medium text-foreground truncate">{overlay.name}</div>
                            <div className="text-xs text-muted-foreground truncate">
                              {overlay.html_original_name}
                              {overlay.music_original_name ? ` · ♫ ${overlay.music_original_name}` : ' · no music'}
                            </div>
                            <div className="text-xs text-muted-foreground mt-1">
                              {overlay.quality} · {maskRtmpUrl(overlay.rtmp_url)}
                            </div>
                            <label
                              className="flex items-center gap-2 mt-2 text-xs text-muted-foreground cursor-pointer"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={overlay.fit_to_screen !== 0}
                                onChange={(e) => handleFitToggle(overlay.id, e.target.checked)}
                                className="h-4 w-4 text-primary focus:ring-primary border-border rounded"
                              />
                              Fit to Screen (scale the page to fill the frame)
                            </label>
                            {overlay.status === 'error' && overlay.error_message && (
                              <div className="text-xs text-red-500 mt-1">{overlay.error_message}</div>
                            )}
                          </div>
                          <span
                            className={`text-xs font-semibold px-2 py-1 rounded-full shrink-0 ${
                              overlay.status === 'running'
                                ? 'bg-green-100 dark:bg-green-900/20 text-green-700 dark:text-green-300'
                                : overlay.status === 'error'
                                  ? 'bg-red-100 dark:bg-red-900/20 text-red-700 dark:text-red-300'
                                  : 'bg-secondary text-secondary-foreground'
                            }`}
                          >
                            {overlay.status}
                          </span>
                        </div>
                        <div className="flex gap-2 mt-3">
                          {overlay.status === 'running' ? (
                            <button
                              onClick={(e) => { e.stopPropagation(); handleStop(overlay.id); }}
                              className="px-3 py-1.5 text-sm bg-red-600 text-white rounded-md hover:bg-red-700"
                            >
                              Stop Stream
                            </button>
                          ) : (
                            <button
                              onClick={(e) => { e.stopPropagation(); handleStart(overlay.id); }}
                              className="px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
                            >
                              Start Stream
                            </button>
                          )}
                          <button
                            onClick={(e) => { e.stopPropagation(); handleDelete(overlay.id); }}
                            className="px-3 py-1.5 text-sm bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/80"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-6 pt-4 border-t border-border text-xs text-muted-foreground space-y-2">
                  <p><strong className="text-foreground">How it works:</strong> the HTML runs in a browser on the server (at the overlay&apos;s Width × Height from Browser Source Properties, default 1920x1080), FFmpeg captures that screen and mixes your looped music, then streams to YouTube.</p>
                  <p><strong className="text-foreground">First run:</strong> the server browser starts with empty storage, so it loads the last saved state from the server — edits you make in the preview sync there within seconds. If your page needs settings the preview never saved, use its own import/export if it has one.</p>
                  <p><strong className="text-foreground">Up to 3 at a time:</strong> each user runs at most one live stream, and the server runs at most 3 live streams in total — starting a fourth is refused until one stops.</p>
                  <p><strong className="text-foreground">If the stream drops:</strong> the studio restarts it automatically (up to 3 tries), then shows the error here.</p>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}
