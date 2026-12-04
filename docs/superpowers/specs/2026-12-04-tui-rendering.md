# Raven interactive TUI rendering

## Problem

The default Ink host builds a single document containing the transcript, panels, composer, and status. The transcript limit counts messages, so a single long tool result or assistant response can exceed the terminal height. Ink 5 clears the terminal on each such render. Its normal renderer also erases the preceding output before redrawing it. During streaming, Raven creates a new transcript array for each token event.

## Design

[OpenCode's renderer](https://github.com/anomalyco/opencode/blob/dev/packages/tui/src/app.tsx) has a scoped terminal lifecycle and a frame rate limit. Its [session route](https://github.com/anomalyco/opencode/blob/dev/packages/tui/src/routes/session/index.tsx) keeps the composer outside a sticky transcript scrollbox and preserves the reading position when it leaves the bottom. Raven will apply those patterns using its existing Ink components and session host.

- On a sized terminal, occupy the available screen with a fixed composer and a bounded transcript. Wrap and page by display lines so an individual message can span multiple pages. Follow new output by default. Page Up and Page Down browse the transcript, and Ctrl+L returns to the latest output. Existing Shift+arrow selection and Ctrl+O tool details remain available.
- Use the transcript area for permission details, questions, the resume picker, diffs, and multiline notices. Tall content can be paged with the composer or permission controls still visible. Resize from the current terminal dimensions and retain the selected transcript or panel position.
- In interactive ANSI terminals, paint into the alternate screen at a bounded rate. Compare consecutive frames and replace changed rows in one synchronized update. Repaint on resize, restore the normal screen and cursor on exit, and print the existing resume hint in the normal shell. Keep Ink's existing output path for CI, redirected output, and dumb terminals.
- Combine consecutive text and thinking deltas in short batches. Apply tools, usage, status, errors, permission boundaries, and end-of-turn events in order. Flush or discard pending paint work at the corresponding session and renderer boundaries.

## Acceptance

- A long streamed response, a large result, and a long draft stay within a short terminal. The composer and status remain visible. Older lines of a single long message remain reachable.
- While reading earlier output, new assistant text does not move the viewport. Returning to the end resumes following. Tool selection, permission answers, diff navigation, and session resume remain usable.
- Streamed frames emit no full-screen clears. An unchanged frame emits no paint. Resize refreshes the framebuffer, and both quit paths restore the terminal before printing the active session's resume command.
- A synthetic turn that interleaves deltas, tools and errors preserves the transcript and sends the same text to the existing session engine. The headless CLI and line-oriented OpenTUI host keep their output protocol.
