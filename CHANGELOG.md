# Changelog

## Unreleased

- Exported frames are picked by timestamp and checked, so MPEG-TS and long-GOP files no longer export the wrong frame. AVI and MPEG-PS files without packet timestamps now open.
- Annotated frames with the user's drawing are listed first, and the skill tells the agent to open them first.
- A comment is never delivered twice, even after a reload, a retried send or two open tabs. Comment numbers in the UI match the agent's report.
- `stop` shuts the server down with a `stopped` status and ffmpeg processes end with the server.
- Fixes for non-ASCII text in large sends, idle expiry with an open tab, parallel `wait` calls and oversized requests.
- Sessions live in a private per-user directory, and sessions older than 7 days are deleted.
- Shorter `SKILL.md`.

## 1.0.0

First public release.

- Frame-accurate review UI: stepping, forward and backward playback, filmstrip timeline, zoom
- Comments on single frames or ranges, plus a general note
- Rectangles, ellipses, arrows and freehand drawings, exported as annotated PNGs
- Reviews arrive in parts with Send, and Finish closes the review
- Playback proxy for codecs the browser cannot play
- The review URL carries a random token, and the server checks Host, Origin and Content-Type
- Claude Code plugin and marketplace manifests
