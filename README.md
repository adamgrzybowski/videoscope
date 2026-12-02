# Videoscope

An agent skill for frame-accurate video review. Hand your agent a screen recording, review it frame by frame in a local web UI, comment on exact frames or ranges, and send the review back. The agent gets your comments plus full-resolution PNGs of the marked frames and their neighbours.

Useful when a bug is visible on only a few frames and "around second 3" is not precise enough.

## Features

- Exact frame stepping (frames are decoded by ffmpeg, not by browser seeking), including variable frame rate recordings
- Normal playback at 0.1x to 2x, timeline with markers, filmstrip of neighbouring frames, 100% / 200% zoom
- Comments on a single frame or an In/Out range, plus a general note
- Output for the agent: Markdown with frame numbers, timestamps and PNG paths for each marked frame and the frames right before and after it
- Any format ffmpeg can read. Codecs the browser cannot play get a playback proxy automatically.

## Requirements

- Node.js 18+
- `ffmpeg` and `ffprobe` on PATH (`brew install ffmpeg`), or `VIDEOSCOPE_FFMPEG` / `VIDEOSCOPE_FFPROBE` pointing at them

## Install

Copy or symlink `skills/videoscope` into your agent's skills directory:

```bash
ln -s "$PWD/skills/videoscope" ~/.claude/skills/videoscope
```

## Usage

> Here is the recording: /path/to/bug.mov. Use videoscope and fix what I mark.

The agent starts a session, posts a link, and waits. Open the link, mark frames, press **Send to agent**.

### Keys

| Key | Action |
| --- | --- |
| Space | Play / pause |
| ← → (`,` `.`) | Previous / next frame, Shift for 10 |
| I / O | Range start / end, Esc clears |
| C | Write a comment, ⌘/Ctrl+Enter adds it |
| [ / ] | Previous / next comment |
| Z | Zoom: fit, 100%, 200% |

### CLI

```bash
node skills/videoscope/scripts/videoscope.mjs start <video> [--port N] [--host H]
node skills/videoscope/scripts/videoscope.mjs wait <session> [--timeout SECONDS]
node skills/videoscope/scripts/videoscope.mjs stop <session>
```

Sessions live in `$TMPDIR/videoscope/<session>` (override with `VIDEOSCOPE_HOME`). The server binds to 127.0.0.1 and exits after the review is sent, cancelled, or left idle for 6 hours.
