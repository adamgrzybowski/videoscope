---
name: videoscope
description: Opens a local web UI where the user steps through a video frame by frame, marks exact frames or frame ranges with comments, and sends them back to the agent as full-resolution PNGs. Use when the user shares a video or screen recording and asks for videoscope, or wants to point out specific frames, for example a glitch that is only visible on a few frames.
---

# Videoscope

The user reviews a video frame by frame in the browser and marks what matters. You get their comments plus the exact frames as images.

Requirements: Node.js 18+ and `ffmpeg`/`ffprobe` on PATH (or `VIDEOSCOPE_FFMPEG` / `VIDEOSCOPE_FFPROBE` set to their paths).

`SCRIPT` below is `scripts/videoscope.mjs` inside this skill's directory. Always use its absolute path.

## Steps

1. **Get the video path from the user's message.** Use only a path the user gave you (typed, pasted, or an attachment path). Never search Downloads, Desktop, or other folders for a video. If there is no path, ask for one and stop.

2. **Start a session:**

   ```bash
   node "SCRIPT" start "/absolute/path/to/video.mov"
   ```

   It prints `STATUS: ready` with a `URL:` and a `Session:` id, then returns right away (the server keeps running in the background).
   If it prints `STATUS: error`, show the user the error text and the likely fix (for example installing ffmpeg), and stop.

3. **Give the user the link.** Put the URL in your message as a clickable link. Tell them that **Send** hands you the comments made so far while the review stays open, and **Finish** closes it. If your environment has a built-in browser tool (for example T3 Code's `preview_open`), also open the URL there.

4. **Wait for the review:**

   ```bash
   node "SCRIPT" wait <session-id>
   ```

   - It blocks for up to 9 minutes (`--timeout SECONDS` to change).
   - If your harness can run commands in the background and notify you when they finish, run it that way. Otherwise run it in the foreground with a timeout above 9 minutes.
   - The first line of output is the status:
     - `STATUS: waiting`: nothing new yet. Run the same `wait` command again. Do not restart the session.
     - `STATUS: submitted`: one part of the review is in the rest of the output, and the review is still open. Start working on these comments now, and run the same `wait` command again right away (in the background if you can) to receive the rest.
     - `STATUS: finished`: the user closed the review. Any last comments are in the rest of the output. Do not run `wait` again.
     - `STATUS: cancelled` or `STATUS: expired`: tell the user, and ask how to continue.
     - `STATUS: error`: show the error to the user.

   When a new part arrives while you are working, finish the step you are on, then take the new comments into account. They may change how you read earlier ones. Do not wrap up (final summary, commit, pull request) before `STATUS: finished`.

5. **Use the review.** Each part lists its comments with frame number, timestamp and PNG paths. Comment numbers continue across parts:
   - Open every `marked` image before you act on the comments. Images are the ground truth. Do not guess from the text alone.
   - `annotated` images are the marked frame with the user's drawing on top. They show where to look. Use the `marked` image for the real pixels.
   - `before` and `after` frames are context. Compare them with the marked frames to see what changed.
   - Long ranges are sampled to 6 frames. If you need a specific frame, ask the user.
   - Refer to frames by number and timestamp when you talk about them (for example "frame 142 @ 00:02.367").

To stop a session early: `node "SCRIPT" stop <session-id>`.
