# Raven TUI rendering implementation

Follow [the rendering specification](../specs/2026-12-04-tui-rendering.md). Keep the preceding composer and resume work in its own commit.

1. Commit the specification and plan after confirming Ink's redraw behavior and reviewing OpenCode's renderer and scrollbox lifecycle.
2. Commit the bounded session layout with terminal resize, wrapped-line transcript navigation, and paged auxiliary panels. Verify with narrow and short terminal dimensions and existing composer tests.
3. Commit the buffered terminal writer and renderer lifecycle. Exercise unchanged frames, changed and removed rows, resize, shell restoration, and the existing exit hint.
4. Commit stream batching and regression coverage. Exercise boundary ordering, abrupt turn completion, and idle polling. Run the full CLI and TUI suites and use a PTY smoke run to inspect escape sequences with a long transcript, terminal resize, and both quit paths.

## Verification

The CLI and TUI suites passed 807 tests. A 64-column, 12-row PTY smoke run replayed 100 streamed lines after loading 80 saved lines. The preceding TUI emitted 27 full clears across 111,505 bytes of stream output. The updated TUI emitted zero full clears across 2,866 bytes. A separate run paged away from the stream, resized the terminal, jumped back to the latest output, and confirmed terminal restoration. Both `/quit` and Ctrl+C printed the active session's resume command after leaving the interactive screen.
