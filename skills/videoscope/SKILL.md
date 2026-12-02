---
name: videoscope
description: Local web UI for frame-by-frame video review. The user marks frames or ranges with comments and drawings, and you get them as full-resolution PNGs. Use when the user shares a video or screen recording and asks for videoscope, or wants to point at specific frames, such as a glitch visible on only a few.
---

# Videoscope

Requires Node.js 18+ and `ffmpeg` 5.1+/`ffprobe` on PATH (or set `VIDEOSCOPE_FFMPEG` / `VIDEOSCOPE_FFPROBE` to their paths). `SCRIPT` is the absolute path of `scripts/videoscope.mjs` in this skill's directory.

1. **Video path.** Use only a path the user gave you (typed, pasted or attached) or a recording you made yourself in this task. Never search folders for a video. No path: ask and stop.

2. **Start:** `node "SCRIPT" start "/absolute/path/to/video.mov"`
   `STATUS: ready` prints `URL:` and `Session:`, and the server keeps running in the background. On `STATUS: error` show the error and the likely fix (for example installing ffmpeg), then stop.

3. **Share the URL** exactly as printed (it contains an access token) as a clickable link and tell the user: **Send** gives you the comments so far and keeps the review open, **Finish** sends the rest and closes it. If your harness has a built-in browser, also open the URL there.

4. **Wait:** `node "SCRIPT" wait <session-id>`
   Blocks up to 9 minutes (`--timeout SECONDS`). Run it in the background if your harness notifies you when it ends, otherwise in the foreground with a command timeout above `--timeout` (lower `--timeout` if your harness cannot allow 9 minutes). First output line:
   - `waiting`: run `wait` again, as often as needed. Do not restart the session.
   - `submitted`: one part follows and more may come. If you can wait in the background, start `wait` again now, then work on this part. Otherwise work on it first, then run `wait`. When a later part arrives, finish your current step, then take it into account.
   - `finished`: last comments follow, if any. Do not wait again.
   - `cancelled`, `expired`, `stopped`: tell the user and ask how to continue. Parts already received still apply.
   - `error`: show the error text.

   Do not wrap up (summary, commit, pull request) before `finished`.

5. **Use the review.** A part can hold a general note and comments with frame numbers, timestamps and PNG paths. Numbering continues across parts.
   - Open every image before acting. Text alone is not enough. `annotated` is the frame with the user's drawing, so open it first and show it when you discuss the frame. `marked` is the same frame without the drawing, for the real pixels. If a drawing has no `annotated` image, use the listed shape coordinates.
   - `before`/`after` are the frames just outside the marked range, for spotting what changed.
   - Ranges over 6 frames are sampled to 6. Ask the user if you need another frame.
   - Cite frames as "frame 142 @ 00:02.367".

Stop early: `node "SCRIPT" stop <session-id>`.
