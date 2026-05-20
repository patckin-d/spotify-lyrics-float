// ─── State ────────────────────────────────────────────────────────────────────

let accessToken = null;
let currentTrackKey = null;      // "name|||artist" — change detection
let currentTrackId = null;       // Spotify track ID for lyrics API
let trackIdFetchAttempted = false;
let currentLyrics = null;
let pipWindow = null;
let pollingInterval = null;
let playbackState = null;        // {progressMs, readAt, isPlaying}
let lastHighlightedIndex = -1;
let lastDomSyncTime = 0;

const DOM_SYNC_MS = 1500;
const TICK_MS = 150;
const POSITION_OFFSET_MS = 300; // compensate DOM read lag (~500ms avg, tune if needed)

const lyricsCache = new Map(); // compositeKey → lyrics array | null

// ─── Token (page-bridge.js sends it via postMessage + CustomEvent) ────────────

function setupTokenListener() {
  function onToken(t) {
    if (!t || t === accessToken) return;
    accessToken = t;
    // Token arrived late — retry lyrics (Spotify path may work now)
    if (isPiPOpen() && currentTrackKey) {
      const tr = getTrackFromDOM();
      if (tr?.compositeKey === currentTrackKey) {
        trackIdFetchAttempted = false;
        loadLyrics(tr);
      }
    }
  }
  window.addEventListener('message', (e) => {
    if (e.data?.__slp === 'tk') onToken(e.data.v);
  });
  document.addEventListener('__slp_token', (e) => onToken(e.detail));
}

// ─── DOM reading (confirmed working selectors from console output) ────────────

function getTrackFromDOM() {
  const titleEl = document.querySelector('[data-testid="context-item-info-title"] a');
  if (!titleEl) return null;

  const name = titleEl.textContent?.trim();
  if (!name) return null;

  const artistEl = document.querySelector('[data-testid="context-item-info-subtitles"] a');
  const imgEl    = document.querySelector('[data-testid="cover-art-image"]') ||
                   document.querySelector('[data-testid="CoverSlotExpanded__image"]');

  return {
    compositeKey: `${name}|||${artistEl?.textContent?.trim() || ''}`,
    name,
    artist: artistEl?.textContent?.trim() || '',
    coverUrl: imgEl?.src || '',
  };
}

function parseTimeText(text) {
  if (!text) return null;
  const parts = text.trim().split(':').map(Number);
  if (parts.some(isNaN)) return null;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return null;
}

function getPositionMs() {
  // Prefer slider — aria-valuenow is in seconds and may have decimal precision
  const slider = document.querySelector('[data-testid="playback-progressbar"] [role="slider"]');
  if (slider) {
    const now = parseFloat(slider.getAttribute('aria-valuenow'));
    const max = parseFloat(slider.getAttribute('aria-valuemax'));
    if (!isNaN(now) && !isNaN(max) && max > 10 && max < 10800) return Math.round(now * 1000);
  }
  // Fallback: text element "1:23" — updates every 1s, ~500ms avg lag
  const posEl = document.querySelector('[data-testid="playback-position"]');
  if (posEl) {
    const ms = parseTimeText(posEl.textContent?.trim() || posEl.getAttribute('aria-label') || '');
    if (ms !== null) return ms;
  }
  return null;
}

function isPlayingNow() {
  const btn = document.querySelector('[data-testid="control-button-playpause"]');
  if (!btn) return true;
  return (btn.getAttribute('aria-label') || '').toLowerCase().includes('pause');
}

// ─── Lyrics loading (parallel requests) ──────────────────────────────────────

async function loadLyrics(track) {
  if (!track) return;
  const loadKey = track.compositeKey;

  if (lyricsCache.has(loadKey)) {
    currentLyrics = lyricsCache.get(loadKey);
    renderLyricsDOM(currentLyrics);
    return;
  }

  setPiPStatus('Loading lyrics…');

  const tidAtStart = currentTrackId;
  const attemptedAtStart = trackIdFetchAttempted;

  // Fetch track ID + Spotify lyrics in one chain
  async function spotifyPath() {
    if (!tidAtStart && accessToken && !attemptedAtStart) {
      trackIdFetchAttempted = true;
      try {
        const res = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (res.status !== 204 && res.ok) {
          const data = await res.json();
          currentTrackId = data?.item?.id || null;
        }
      } catch { /* silent */ }
    }
    return fetchSpotifyLyrics(currentTrackId);
  }

  // Both run simultaneously — Spotify path (needs API call) + lrclib (just name+artist)
  const [spotifyLyrics, lrclibLyrics] = await Promise.all([
    spotifyPath(),
    fetchLrcLibLyrics(track.name, track.artist),
  ]);

  // User switched track while requests were in flight — ignore stale result
  if (loadKey !== currentTrackKey) return;

  currentLyrics = spotifyLyrics || lrclibLyrics;
  lyricsCache.set(loadKey, currentLyrics);
  renderLyricsDOM(currentLyrics);
}

async function fetchSpotifyLyrics(trackId) {
  if (!accessToken || !trackId) return null;
  try {
    const res = await fetch(
      `https://spclient.wg.spotify.com/color-lyrics/v2/track/${trackId}` +
      '?format=json&vocalRemoval=false&market=from_token',
      { headers: { Authorization: `Bearer ${accessToken}`, 'app-platform': 'WebPlayer' } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const lines = data?.lyrics?.lines;
    if (!Array.isArray(lines)) return null;
    return lines
      .map(l => ({ startTimeMs: parseInt(l.startTimeMs, 10), words: l.words?.trim() || '' }))
      .filter(l => !isNaN(l.startTimeMs));
  } catch { return null; }
}

async function fetchLrcLibLyrics(trackName, artistName) {
  try {
    const params = new URLSearchParams({ track_name: trackName, artist_name: artistName });
    const res = await fetch(`https://lrclib.net/api/get?${params}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (data.syncedLyrics) return parseLrc(data.syncedLyrics);
    if (data.plainLyrics) return parsePlain(data.plainLyrics);
    return null;
  } catch { return null; }
}

function parseLrc(lrc) {
  const result = [];
  for (const line of lrc.split('\n')) {
    const m = line.match(/\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)/);
    if (!m) continue;
    const msStr = m[3].length === 2 ? m[3] + '0' : m[3];
    result.push({
      startTimeMs: parseInt(m[1], 10) * 60_000 + parseInt(m[2], 10) * 1_000 + parseInt(msStr, 10),
      words: m[4].trim(),
    });
  }
  return result.length ? result : null;
}

function parsePlain(text) {
  return text.split('\n')
    .filter(l => l.trim())
    .map((words, i) => ({ startTimeMs: i * 4_000, words: words.trim() }));
}

// ─── PiP UI ───────────────────────────────────────────────────────────────────

function buildPiPStyles() {
  return `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root { color-scheme: dark; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
      background: #f0f0f0; color: #fff;
      height: 100dvh; overflow: hidden;
      display: flex; flex-direction: column; user-select: none;
    }
    #header {
      display: flex; align-items: center; gap: 10px;
      padding: 10px 14px; background: #181818;
      border-bottom: 1px solid #2a2a2a; flex-shrink: 0;
    }
    #cover {
      width: 42px; height: 42px; border-radius: 4px;
      object-fit: cover; background: #282828; flex-shrink: 0;
    }
    #cover[src=""] { visibility: hidden; }
    #track-info { flex: 1; min-width: 0; }
    #track-name {
      font-size: 13px; font-weight: 700;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    #artist-name {
      font-size: 11px; color: #a7a7a7; margin-top: 2px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    #close-btn {
      background: none; border: none; color: #717171; cursor: pointer;
      font-size: 16px; line-height: 1; padding: 6px; border-radius: 50%;
      transition: color .15s, background .15s; flex-shrink: 0;
    }
    #close-btn:hover { color: #fff; background: #282828; }
    #lyrics-scroll {
      flex: 1; overflow-y: auto; padding: 20px 18px 100px;
    }
    #lyrics-scroll::-webkit-scrollbar { width: 3px; }
    #lyrics-scroll::-webkit-scrollbar-track { background: transparent; }
    #lyrics-scroll::-webkit-scrollbar-thumb { background: #3d3d3d; border-radius: 2px; }
    .line {
      font-size: 19px; font-weight: 700; line-height: 1.45; padding: 5px 0;
      color: #4f4f4f; transition: color .25s ease, font-size .2s ease;
    }
    .line.past  { color: #4a4a4a; }
    .line.next1 { color: #717171; }
    .line.next2 { color: #5c5c5c; }
    .line.current { color: #141414; font-size: 21px; }
    .line.empty { color: transparent; min-height: 32px; }
    #status {
      display: flex; flex-direction: column; align-items: center;
      justify-content: center; height: 100%; gap: 12px;
      color: #535353; font-size: 13px; text-align: center; padding: 20px;
    }
    #status svg { opacity: .35; }
    #fade {
      position: absolute; bottom: 0; left: 0; right: 0; height: 80px;
      background: linear-gradient(transparent, #121212); pointer-events: none;
    }
  `;
}

function musicNoteSVG(size) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/>
  </svg>`;
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildPiPHTML() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Lyrics</title>
<style>${buildPiPStyles()}</style></head><body>
<div id="header">
  <img id="cover" src="" alt="">
  <div id="track-info">
    <div id="track-name">—</div>
    <div id="artist-name">—</div>
  </div>
  <button id="close-btn" title="Close">✕</button>
</div>
<div id="lyrics-scroll">
  <div id="status">${musicNoteSVG(40)}<div>Loading…</div></div>
</div>
<div id="fade"></div>
</body></html>`;
}

// ─── PiP management ───────────────────────────────────────────────────────────

async function openPiPWindow() {
  pipWindow = await window.documentPictureInPicture.requestWindow({
    width: 360, height: 380, disallowReturnToOpener: false,
  });
  pipWindow.document.open();
  pipWindow.document.write(buildPiPHTML());
  pipWindow.document.close();
  pipWindow.document.getElementById('close-btn').addEventListener('click', () => pipWindow.close());
  pipWindow.addEventListener('pagehide', () => {
    pipWindow = null; currentTrackKey = null; currentTrackId = null;
    lastHighlightedIndex = -1; setButtonActive(false); stopPolling();
  });
}

const isPiPOpen = () => !!(pipWindow && !pipWindow.closed);

function setPiPStatus(label) {
  if (!isPiPOpen()) return;
  pipWindow.document.getElementById('lyrics-scroll').innerHTML =
    `<div id="status">${musicNoteSVG(40)}<div>${esc(label)}</div></div>`;
}

function updatePiPHeader(track) {
  if (!isPiPOpen()) return;
  const doc = pipWindow.document;
  doc.getElementById('cover').src = track.coverUrl || '';
  doc.getElementById('track-name').textContent = track.name || '—';
  doc.getElementById('artist-name').textContent = track.artist || '—';
}

function renderLyricsDOM(lyrics) {
  if (!isPiPOpen()) return;
  const scroll = pipWindow.document.getElementById('lyrics-scroll');
  if (!lyrics?.length) {
    scroll.innerHTML = `<div id="status">${musicNoteSVG(40)}<div>No lyrics available</div></div>`;
    return;
  }
  scroll.innerHTML = lyrics
    .map((line, i) =>
      `<div class="line${line.words ? '' : ' empty'}" data-i="${i}">${esc(line.words || '♪')}</div>`
    )
    .join('');
  lastHighlightedIndex = -1;
}

// ─── Lyrics sync ──────────────────────────────────────────────────────────────

function bsearchCurrentLine(posMs) {
  if (!currentLyrics) return -1;
  let lo = 0, hi = currentLyrics.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (currentLyrics[mid].startTimeMs <= posMs) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return idx;
}

function syncHighlight(posMs) {
  if (!isPiPOpen() || !currentLyrics) return;
  const idx = bsearchCurrentLine(posMs);
  if (idx === lastHighlightedIndex) return;
  lastHighlightedIndex = idx;
  const lines = pipWindow.document.querySelectorAll('#lyrics-scroll .line');
  lines.forEach((el, i) => {
    el.classList.remove('past', 'current', 'next1', 'next2');
    if (i < idx) el.classList.add('past');
    else if (i === idx) el.classList.add('current');
    else if (i === idx + 1) el.classList.add('next1');
    else if (i === idx + 2) el.classList.add('next2');
  });
  if (idx >= 0 && lines[idx]) lines[idx].scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ─── Polling loop ─────────────────────────────────────────────────────────────

async function tick() {
  if (!isPiPOpen()) return;
  const now = Date.now();

  if (now - lastDomSyncTime >= DOM_SYNC_MS) {
    lastDomSyncTime = now;

    const track = getTrackFromDOM();
    if (!track) {
      setPiPStatus('Nothing is playing');
      playbackState = null;
      return;
    }

    const posMs = getPositionMs();
    const playing = isPlayingNow();
    if (posMs !== null) playbackState = { progressMs: posMs, readAt: now, isPlaying: playing };

    if (track.compositeKey !== currentTrackKey) {
      currentTrackKey = track.compositeKey;
      currentTrackId = null;
      currentLyrics = null;
      trackIdFetchAttempted = false;
      lastHighlightedIndex = -1;

      updatePiPHeader(track);
      await loadLyrics(track);
    }
  }

  if (playbackState) {
    const elapsed = playbackState.isPlaying ? Date.now() - playbackState.readAt : 0;
    syncHighlight(playbackState.progressMs + elapsed + POSITION_OFFSET_MS);
  }
}

function startPolling() {
  stopPolling();
  lastDomSyncTime = 0;
  pollingInterval = setInterval(tick, TICK_MS);
}

function stopPolling() {
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
}

// ─── Floating button ──────────────────────────────────────────────────────────

const BTN_ID = 'slp-pip-btn';

function injectFloatButton() {
  if (document.getElementById(BTN_ID)) return;
  const style = document.createElement('style');
  style.textContent = `
    #${BTN_ID} {
      position: fixed; bottom: 90px; right: 22px; z-index: 9999;
      width: 46px; height: 46px; border-radius: 50%; border: none;
      background: #1db954; color: #000; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 14px rgba(0,0,0,.5);
      transition: transform .15s, background .15s, opacity .2s; outline: none;
    }
    #${BTN_ID}:hover  { transform: scale(1.08); background: #1ed760; }
    #${BTN_ID}:active { transform: scale(.96); }
    #${BTN_ID}.active  { background: #fff; }
    #${BTN_ID}.loading { opacity: .6; pointer-events: none; }
    #${BTN_ID} svg { pointer-events: none; }
  `;
  document.head.appendChild(style);
  const btn = document.createElement('button');
  btn.id = BTN_ID;
  btn.title = 'Toggle Lyrics PiP';
  btn.innerHTML = musicNoteSVG(20);
  document.body.appendChild(btn);
  btn.addEventListener('click', handleToggle);
}

function setButtonActive(active) {
  const btn = document.getElementById(BTN_ID);
  if (!btn) return;
  btn.classList.toggle('active', active);
  btn.classList.remove('loading');
}

async function handleToggle() {
  if (!window.documentPictureInPicture) {
    alert('Document Picture-in-Picture is not supported.\nRequires Chrome 116+.');
    return;
  }
  if (isPiPOpen()) {
    stopPolling(); pipWindow.close(); pipWindow = null;
    currentTrackKey = null; setButtonActive(false);
    return;
  }
  document.getElementById(BTN_ID)?.classList.add('loading');
  try {
    await openPiPWindow();
    setButtonActive(true);
    startPolling();
  } catch (err) {
    console.warn('[SpotifyLyrics] PiP failed:', err);
    document.getElementById(BTN_ID)?.classList.remove('loading');
  }
}

// ─── Init ─────────────────────────────────────────────────────────────────────

function init() {
  setupTokenListener();
  injectFloatButton();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
