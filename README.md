# Spotify Lyrics Float

Synchronized song lyrics in a Picture-in-Picture window — keep watching your game while reading along.

## How it works

1. The extension injects a small green button on the Spotify web player page
2. Click the button → a floating PiP window opens (stays on top of any app)
3. Lyrics are fetched from Spotify's internal lyrics API (same source as the in-app Lyrics tab)
4. If Spotify lyrics aren't available, it falls back to [lrclib.net](https://lrclib.net)
5. The current line is highlighted and auto-scrolled every ~150 ms

## Requirements

- Chrome 116+ (Document Picture-in-Picture API)
- Spotify account (free or premium — lyrics require the same eligibility as in-app lyrics)
- You must be on `open.spotify.com` with an active session

## Installation

1. Open Chrome and go to `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `spotify-lyrics-float` folder
5. Open [open.spotify.com](https://open.spotify.com) and play a song
6. Click the green **♪** button (bottom-right corner of the page)

## File structure

```
spotify-lyrics-float/
├── manifest.json       Chrome Extension Manifest V3
├── src/
│   └── content.js      All extension logic (content script)
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

## Notes

- No build step, no npm, no dependencies — just plain JS
- The PiP window stays on top of other windows (games, apps, etc.)
- Token is cached for ~1 hour and refreshed automatically
- Lyrics sync is done locally (position delta from last API call) — no extra network requests
