# Videoscope

An agent skill for frame-accurate video review. Hand your agent a screen recording, review it frame by frame in a local web UI, comment on exact frames or ranges, and send the review back. The agent gets your comments plus full-resolution PNGs of the marked frames and their neighbours.

Useful when a bug is visible on only a few frames and "around second 3" is not precise enough.

https://github.com/user-attachments/assets/afd96033-3090-42be-bacd-35cd3ebe0fbb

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
/plugin install videoscope --marketplace adamgrzybowski/videoscope
```

On older Claude Code versions, run `/plugin marketplace add adamgrzybowski/videoscope` first, then `/plugin install videoscope@videoscope`.

**Other agents** (Codex, Cursor, and others that read `SKILL.md` skills):

```bash
npx skills add adamgrzybowski/videoscope
```

**Manually:** copy or symlink `skills/videoscope` into your agent's skills directory:

```bash
ln -s "$PWD/skills/videoscope" ~/.claude/skills/videoscope
```

## Usage

Example prompts:

> Here is a recording of the bug: ~/Desktop/flicker.mov. Use videoscope, I'll mark the frames where the list flickers. Find the cause and fix it.

> Record the iOS simulator while you open the chat and send a message, then open the recording in videoscope so I can mark what looks wrong.

> I don't like this animation: ~/Movies/onboarding-transition.mp4. Open it in videoscope, I'll mark the frames that feel off and sketch what I want instead. Then change the animation.

The agent starts a session, posts a link, and waits. Open the link and mark frames. **Send** hands the agent the comments you have so far, so it can start working while you keep reviewing. Sent comments are locked. **Finish** sends anything left and closes the review.

### Keys

| Key | Action |
| --- | --- |
| Space, J / K / L | Play / pause, play backwards, stop, play |
| ← → | Previous / next frame, Alt for 10, Shift to select a range |
| C | Comment on the current frame or range |
| R / E / A / P | Rectangle, ellipse, arrow, pen |
| ⌘/Ctrl + Enter | Send. Add Shift to finish |

Press `?` in the review for the full list.

### CLI

```bash
node skills/videoscope/scripts/videoscope.mjs start <video> [--port N] [--host H]
node skills/videoscope/scripts/videoscope.mjs wait <session> [--timeout SECONDS]
node skills/videoscope/scripts/videoscope.mjs stop <session>
```

Sessions live in `$TMPDIR/videoscope-<uid>/<session>` (override with `VIDEOSCOPE_HOME`) and are deleted after 7 days.

## Privacy and security

- Everything runs locally: no outbound requests, no telemetry, no dependencies beyond Node.js and ffmpeg. Extracted frames and comments stay in the private session directory, and only the review text and PNG paths reach your agent.
- The server binds to 127.0.0.1 and every review URL carries a random token. It also rejects foreign `Host` / `Origin` headers and non-JSON POSTs, which blocks other local users, other web pages and DNS rebinding.
- `--host 0.0.0.0` exposes the review to your network over plain HTTP. Anyone with the URL can open the video and send comments, which reach your agent as instructions. Use it only on networks you trust.

## Development

```bash
node --test tests/smoke.test.mjs
```

The smoke test needs ffmpeg. CI runs it on Linux, macOS and Windows.

## Support

Report bugs and ask questions in [GitHub Issues](https://github.com/adamgrzybowski/Videoscope/issues).

## License

MIT
