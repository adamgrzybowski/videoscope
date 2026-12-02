# Videoscope

An agent skill for frame-accurate video review. Hand your agent a screen recording, review it frame by frame in a local web UI, comment on exact frames or ranges, and send the review back. The agent gets your comments plus full-resolution PNGs of the marked frames and their neighbours.

Useful when a bug is visible on only a few frames and "around second 3" is not precise enough.

![Marking a 3-frame glitch in Videoscope](docs/demo.gif)

## Features

- Exact frame stepping (frames are decoded by ffmpeg, not by browser seeking), including variable frame rate recordings
- Playback forwards and backwards, a frame-by-frame filmstrip timeline with comment markers, 100% / 200% zoom
- Comments on a single frame or a frame range, plus a general note
- Rectangles, ellipses, arrows and freehand strokes drawn on the frame, sent to the agent as annotated PNGs
- Output for the agent: Markdown with frame numbers, timestamps and PNG paths for each marked frame and the frames right before and after it
- Any format ffmpeg can read. Codecs the browser cannot play get a playback proxy automatically.

## Requirements

- Node.js 18+
- ffmpeg 5.1+ with `ffmpeg` and `ffprobe` on PATH, or `VIDEOSCOPE_FFMPEG` / `VIDEOSCOPE_FFPROBE` pointing at them

| OS | Install ffmpeg |
| --- | --- |
| macOS | `brew install ffmpeg` |
| Windows | `winget install ffmpeg` |
| Debian / Ubuntu | `sudo apt install ffmpeg` |
| Fedora | `sudo dnf install ffmpeg` (RPM Fusion) |

## Install

**Claude Code** (plugin marketplace):

```
/plugin install videoscope --marketplace adamgrzybowski/Videoscope
```

On older Claude Code versions, run `/plugin marketplace add adamgrzybowski/Videoscope` first, then `/plugin install videoscope@videoscope`.

**Other agents** (Codex, Cursor, and others that read `SKILL.md` skills):

```bash
npx skills add adamgrzybowski/Videoscope
```

**Manually:** copy or symlink `skills/videoscope` into your agent's skills directory:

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

Sessions live in `$TMPDIR/videoscope-<uid>/<session>`, readable only by you (override with `VIDEOSCOPE_HOME`). Sessions older than 7 days are deleted on the next `start`. The server exits after the review is finished, cancelled, stopped, or has had no requests from an open page for 6 hours. Each `wait` call prints the next part of the review that has not been printed yet.

## Privacy and security

- Everything runs on your machine. Videoscope makes no outbound network requests, has no telemetry, and has no dependencies beyond Node.js built-ins and your local ffmpeg.
- The review UI is a single self-contained page and loads nothing from the internet.
- The video, extracted frames and comments stay in the session directory (`$TMPDIR/videoscope` or `VIDEOSCOPE_HOME`). The only thing that leaves it is the review text and PNG paths your agent reads, so they go wherever your agent sends its context.
- The server binds to 127.0.0.1 by default and is reachable only from your machine.
- Every review URL contains a random token. Requests without it get a 404, so other web pages and other local users cannot read the video or send comments to your agent.
- The server also rejects requests with a foreign `Host` or `Origin` header and POSTs that are not JSON, which blocks DNS rebinding and cross-site form posts.
- `--host 0.0.0.0` exposes the review to your network over plain HTTP. Anyone who gets the URL can open the video and send comments, which reach your agent as instructions. Use it only on networks you trust.

## Development

```bash
node --test tests/smoke.test.mjs
```

The smoke test needs ffmpeg. CI runs it on Linux, macOS and Windows.

## License

MIT
