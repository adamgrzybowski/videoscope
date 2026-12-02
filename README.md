# Videoscope

An agent skill for frame-accurate video review. Hand your agent a screen recording, review it frame by frame in a local web UI, comment on exact frames or ranges, and send the review back. The agent gets your comments plus full-resolution PNGs of the marked frames and their neighbours.

Useful when a bug is visible on only a few frames and "around second 3" is not precise enough.

## Features

- Exact frame stepping (frames are decoded by ffmpeg, not by browser seeking), including variable frame rate recordings
- Playback forwards and backwards, a frame-by-frame filmstrip timeline with comment markers, 100% / 200% zoom
- Comments on a single frame or a frame range, plus a general note
- Rectangles, ellipses, arrows and freehand strokes drawn on the frame, sent to the agent as annotated PNGs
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

The agent starts a session, posts a link, and waits. Open the link and mark frames. **Send** hands the agent the comments you have so far, so it can start working while you keep reviewing. Sent comments are locked. **Finish** sends anything left and closes the review.

### Keys

| Key | Action |
| --- | --- |
| Space | Play / pause |
| J / K / L | Play backwards, stop, play |
| ← → (`,` `.`) | Previous / next frame, Alt for 10 |
| Shift + ← → | Select a range of frames |
| C | Comment on the current frame, ⌘/Ctrl+Enter closes it |
| I / O | Start / end the open comment at the current frame |
| R / E / A / P | Rectangle, ellipse, arrow, pen. ⌘/Ctrl+Z undoes a shape |
| Esc | Drop the drawing tool, then close the comment |
| [ / ] | Previous / next comment |
| Z | Zoom: fit, 100%, 200% |

### CLI

```bash
node skills/videoscope/scripts/videoscope.mjs start <video> [--port N] [--host H]
node skills/videoscope/scripts/videoscope.mjs wait <session> [--timeout SECONDS]
node skills/videoscope/scripts/videoscope.mjs stop <session>
```

Sessions live in `$TMPDIR/videoscope/<session>` (override with `VIDEOSCOPE_HOME`). The server binds to 127.0.0.1 and exits after the review is finished, cancelled, or left idle for 6 hours. Each `wait` call prints the next part of the review that has not been printed yet.
