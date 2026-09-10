# Agent Note: Terminal window accounting and prompt readiness

Status: implemented

English | [中文](2026-09-11-terminal-window-accounting-and-prompt-readiness.zh.md)

## Problem

A persistent PTY session retains command output in a bounded scrollback window, and `tool-bash-persistent` reconstructs each settled command's result from that window. Every PTY chunk re-derived the window from the complete retained value: `BoundedTextBuffer.append` split the whole value to count lines and then called `utf8Tail`, whose byte bound walked backwards one character at a time with a `Buffer.byteLength` call per character and, once over the bound, materialized the value with `Array.from`. The cost of one append or one read therefore grew with the retained size, and the shipped bound (4 MiB) made the constant enormous — profiling a real PTY session attributed ~85 s of a 5 MiB fill to that walk, `Array.from`, and the re-join. A settled `sed` after the window filled answered in ~520 ms instead of milliseconds, and a trivial `true` while the window was just over its bound answered in ~2.2 s. The harness serves every session from one process, so that work also stalled Model streams and the Web UI.

Readiness had the same shape in miniature. A completed controlled prompt was accepted only after a full `pollIntervalMs` of silence, even when the subprocess provider had already proven that the shell owned the foreground process group and was blocked reading its terminal. That quiet interval is the weaker of two evidences the same polling pass computes.

## Decision

`BoundedTextBuffer` accounts for appended text instead of re-deriving the window. It tracks UTF-8 bytes and newline count, projects the window back inside its bounds when an append crosses twice either bound, and projects unconditionally before an observation (`snapshot`, `consume`). Projection is a tail cut, so deferring it cannot change what an observation returns; a read or a settled send still holds exactly the newest text that fits `scrollbackLines` and `scrollbackMaxBytes`.

`utf8Tail` bounds on encoded bytes: one `Buffer.from` encode, a start offset of `length - maxBytes`, and a step forward past at most three continuation bytes. It requires well-formed text; the terminal's streaming `TextDecoder` never emits an unpaired surrogate, and an ill-formed one would decode as U+FFFD.

A completed controlled prompt schedules an immediate readiness-only inspection. That probe skips the provider's descendant-tracking refresh, which only teardown, signalling, and ordinary polls need, and a foreground process group already proven to wait on stdin settles it without the ordinary one-poll quiet interval. Prompt text, the shell's foreground process group, and the stdin wait remain the three evidences behind `stdin_read`; a host that cannot prove the wait keeps the quiet interval, and the silence, handoff-grace, and timeout tiers are unchanged.

The Linux stdin probe checks the shell's own threads before walking `/proc`, because the shell is the usual waiter; the answer rests on the same syscall and terminal-device evidence either way.

This refines, and partially supersedes, the readiness and retained-buffer facts in [persistent PTY sessions](../feature/2026-07-16-persistent-pty-sessions.md). That note remains active for the send lifecycle, cancellation, teardown, sandbox-mode fence, and the tier definitions; this note owns the window's accounting rule and the prompt-triggered readiness probe. [Native subprocess containment](../architecture/2026-08-28-subprocess-native-containment.md) still owns the range, scope, and bootstrap decisions behind the provider facts this note consumes.

## Alternatives considered

**Keep the full-value window and only make `utf8Tail` cheaper.** Rejected. The byte-bound walk dominated the profile, but `append` still re-derived the whole window per chunk, so a long enough output stayed quadratic.

**Store the window as a chunked rope with lazy joins.** Rejected for now. It removes the remaining per-append copy, but adds per-chunk byte and newline metadata, cross-chunk partial-line handling, and a second representation of the same text; the measured cost after incremental accounting does not justify that complexity.

**Trim the window below its bound to amortize the copy.** Rejected. It would retain less than the configured bound and so change what `terminal_read` returns.

**Lower `scrollbackMaxBytes` or `scrollbackLines`.** Rejected. That relocates the quadratic cost instead of removing it, and drops retained history the bound promises.

**Settle on prompt text alone, without the foreground-group or stdin evidence.** Rejected. A child shell or REPL inherits `PROMPT_COMMAND` and prints the same marker, so prompt text alone cannot prove the shell owns the terminal.

**Keep the quiet interval even when the stdin wait is proven.** Rejected. The quiet period is the weaker evidence, and a proven stdin wait already implies the shell consumed the command and is blocked for input.

**Move per-command capture into the send operation instead of reading the scrollback.** Rejected for this change. It would remove the read entirely, but the operation's window is bounded by `maxReadBytes`, so a command producing more than that would lose the head of its output that the larger scrollback window currently preserves; that is a separate contract change.

## Consequences

A settled command, a read, and an append no longer cost anything proportional to the retained window. Measured through a real Loader composition with the shipped retention bounds, raising only the send bound so the fill could complete: a 5 MiB fill into the 4 MiB window fell from ~124 s to ~195 ms, a settled `true` right after it from ~355 ms to ~36 ms, and a warm `true` on an empty window from ~68 ms to ~11 ms. Under the shipped 30 s send bound that fill instead reached the timeout after blocking the process for the whole bound, so the defect surfaced as a reset shell and a stalled Web UI rather than only as latency. Memory between projections holds the window plus the appends that crossed twice the bound, so the retained value stays below twice `scrollbackMaxBytes` before an observation trims it back.

The byte bound still encodes the retained value once per projection, so a very large output does linear native work per window's worth of appended bytes instead of per chunk. ASCII and well-formed multi-byte text are byte-identical to the previous implementation.

## Testing

- `packages/terminal/terminal-bash/tests/bounded-buffer.spec.ts` runs the previous full-value algorithm as an oracle over randomized chunk sequences, bound configurations, multi-byte boundary cuts, line-only trims, and consume/reobserve cycles, and separately fails the previous implementation's per-append cost at the shipped window size.
- `packages/terminal/terminal-bash/tests/session.spec.ts` pins the prompt-triggered readiness-only probe, settlement from a proven stdin wait without a poll interval, the retained quiet interval when the wait cannot be proven, and the return to descendant tracking on ordinary polls.
- `packages/shell/tool-bash-persistent/tests/loader-composition.spec.ts` drives the real Loader composition through a 5 MiB fill and bounds both the fill and the following settled command.
