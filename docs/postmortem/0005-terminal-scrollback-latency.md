# Post-mortem 0005: Bash tool latency grew with the retained terminal scrollback

English | [中文](0005-terminal-scrollback-latency.zh.md)

Status: resolved (fix in `perf/pty-scrollback-and-readiness`)

## Executive summary

Every command in the `minimal` preset's persistent shell re-derived its scrollback window from the complete retained value: `BoundedTextBuffer.append` split the whole value to count lines on each PTY chunk, and `utf8Tail` bounded bytes by walking backwards one character at a time with a `Buffer.byteLength` call per character before rebuilding the retained string with `Array.from` and `join`. The cost of one append or read was therefore proportional to the retained size, and the shipped bound is 4 MiB, so a local `sed` took 670 ms and a 5 MiB command output held the process main thread for ~124 s. The implementation is unchanged since the buffer landed on 2026-07-21; what changed is exposure — `minimal` became bash-only on 2026-09-03, so every step of every turn now goes through that window. It escaped because unit tests bound the window at 128 bytes, the real-composition test never filled it, no performance gate covered terminal I/O, and the model only ever sees a 16 KiB truncation of the megabytes being retained.

## Summary

`minimal`-preset bash calls were reported as "a local `sed` taking 670 ms". The trace in `~/.dsh/sessions/**/session.v3.jsonl.zstd` showed a two-regime session: 77–82 ms while the terminal scrollback was small, then 460–1000 ms for every local command after an 80-second `grep -rn`, returning to 75 ms the moment the server restarted and the shell was recreated. Attribution profiling of a real PTY composition reproduced the curve exactly: 72 ms empty, 521 ms at a 4 MiB window, 2.2 s just past it.

The window is not merely history. `tool-bash-persistent` wraps each command in start and end markers and reconstructs the model-facing result by paging through the whole retained scrollback, so a data structure whose cost grew with retained size sat on the critical path of every tool call — and, because the harness serves every session from one process, on the main thread of the whole product.

## Impact

Commands that should answer in milliseconds answered in hundreds of milliseconds to seconds, in proportion to how much output the session had already produced. Large outputs were worse than slow: under the shipped 30-second send bound a 5 MiB output blocked the process for the entire bound, then timed out and reset the shell, so the user-visible symptom was a mysteriously failed command. While that work ran, Model streams, other sessions, and the Web UI were stalled with it. No data was lost; the cost was latency, a reset shell, and the debugging time to find a mechanism that had been shipping for seven weeks.

## Timeline

| Date | Change | Effect |
|---|---|---|
| 2026-07-21 | [`58cde5103a`](https://github.com/deepseek-ai/deepseek-harness/commit/58cde5103a) `feat: add persistent PTY sessions` | Introduces `utf8Tail` and `BoundedTextBuffer` with their current cost, and the `scrollbackLines: 10_000` / `scrollbackMaxBytes: 4 MiB` defaults. |
| 2026-07-29 | [`665c21693b`](https://github.com/deepseek-ai/deepseek-harness/commit/665c21693b) `feat(tools): add persistent bash and str-replace editor` | The tool that reconstructs every command's output from that window, and that overrides `PS1` with its own marker. |
| 2026-08-03 – 08-05 | `91b55b9245`, `2886c6391b` preset work | The `two-tool` preset becomes `minimal`; the shipped default stays `standard`. |
| 2026-08-15 | [`a8dc6f9776`](https://github.com/deepseek-ai/deepseek-harness/commit/a8dc6f9776) `fix(pty): keep the controlled prompt` | Ends a separate 3.5 s regression (the `PS1` override fell through to `idleSilenceMs + handoffGraceMs`) that ran from 2026-07-29. |
| 2026-08-18 | `7ecd6742c4`, pushed to `origin/dsh-main` | The prompt fast path and lightweight probe that reached ~11 ms, landed on the then-current 0.1.0-rc.7 lineage; the `dsh-main` lineage that later became this repository's main line never contained it, so the fix did not survive the move. |
| 2026-08-20 | [`894f6aeb8a`](https://github.com/deepseek-ai/deepseek-harness/commit/894f6aeb8a) `fix(subprocess): contain escaped descendants with native owners` | Every ordinary spawn becomes a user-systemd scope plus a private Node runner; on a source launch the runner boots through `tsx`, so one-shot bash went from ~19 ms to ~185 ms. |
| 2026-09-03 | [`63795eaa5c`](https://github.com/deepseek-ai/deepseek-harness/commit/63795eaa5c) `feat(minimal): remove str_replace_editor from minimal profiles` | `minimal` becomes bash-only, so every step of every turn runs through the retained window. |
| 2026-09-11 | Incident report; fix landed in two commits on `perf/pty-scrollback-and-readiness` | The window accounts for appended text, and a verified prompt settles from proven stdin readiness. |

## Root cause

### The retained window re-derived itself from the whole value on every chunk

`BoundedTextBuffer.append` split the entire retained value to enforce the line bound and then called `utf8Tail` on the entire value to enforce the byte bound. `utf8Tail` implemented "keep the newest N UTF-8 bytes" as `Array.from(text)` followed by a backward walk accumulating `Buffer.byteLength(chars[start - 1])` per character, then rebuilt the string with `chars.slice(start).join('')`. Measured per call: 0.53 µs per character walked, ~16 ms for `Array.from` of 4 MiB, 9–21 ms for the re-join. The equivalent operation on encoded bytes — one `Buffer.from`, a start offset, and a step past at most three continuation bytes — costs ~2.4 ms.

Byte-bounding a tail is legitimately a per-chunk obligation: one oversized line must not bypass the backend bound. What made it catastrophic was doing it by re-deriving the window from scratch, with a per-character constant, every time.

### The persistent bash tool reads that window on every command

The tool wraps each command in start and end markers and reconstructs the result by paging backward through the retained scrollback until it has the whole window. Each page read was itself proportional to the retained size, so one settled command cost `O(total² / page)`; the rebuild step alone measured ~850 ms at a 4 MiB window. This is the structural reason a "history buffer" sat on the critical path: the scrollback is the tool's source of truth for command output, not an optional history view.

### Readiness ignored the proof it had already computed

A completed controlled prompt settled only after `idleFor >= pollIntervalMs`, even though the same polling pass had already computed the stronger evidence: the foreground process group equals the shell and is provably blocked reading the terminal (`/proc/<pid>/task/*/syscall`). The quiet interval is the weaker of the two, and it was charged on every prompt-bearing send.

## Why it surfaced now

The defect is old and exposure-dependent; it is not a recent regression, and the difference matters for what to fix.

- **Latent since 2026-07-21.** A line-level history of `utf8Tail` lists exactly one commit — its introduction. The 4 MiB default is original too. The cost is invisible until a terminal's retained window approaches its bound, which is why an August session with small outputs measured a 26 ms median while the same code measured 670 ms in September.
- **Exposure grew twice.** `minimal` became a shipped preset on 2026-08-05 and bash-only on 2026-09-03; the reporting session filled its window with a `grep -rn` that ran for 80 seconds.
- **Two real regressions sit on top.** Native containment (2026-08-20) added ~130 ms per spawn on a source launch, which is what made one-shot `bash` in `standard` go from ~19 ms to ~185 ms. The unmerged fast path left the persistent shell's floor at ~70 ms instead of ~11–25 ms.

## Why it escaped

- **Unit tests bounded the window at 128 bytes.** `O(retained)` work is imperceptible at that size, and the tests asserted correctness, never cost.
- **The real-composition test never filled the window.** It set `idleSilenceMs: 30000` and used small fixtures, so no case reached the capped path or the saturated read.
- **No performance gate covered terminal I/O.** The benchmark tree measures session open, conversation folding, and browser paths; the terminal had none.
- **The retained megabytes are invisible.** The model sees a 16 KiB truncation of the command output, so no transcript, snapshot, or review ever showed the size of what was being retained and re-derived.
- **A prior investigation's fix did not survive a lineage move.** The 3.5 s variant of this problem was diagnosed in August, and its performance half was pushed to `origin/dsh-main`; the main line then moved to a new release lineage that never contained it, so the same code had to be re-derived from scratch.

## Guardrails added

- `packages/terminal/terminal-bash/tests/bounded-buffer.spec.ts` runs the previous full-value algorithm as a differential oracle over randomized chunk sequences, bound configurations, multi-byte boundary cuts, and consume/reobserve cycles, and separately fails the previous implementation's per-append cost at the shipped window size.
- `packages/shell/tool-bash-persistent/tests/loader-composition.spec.ts` drives the real Loader composition through a 5 MiB fill into the shipped window and bounds both the fill and the following settled command.
- `packages/terminal/terminal-bash/tests/session.spec.ts` pins the prompt-triggered readiness-only probe, settlement from a proven stdin wait without a poll interval, the retained quiet interval when the wait cannot be proven, and the return to descendant tracking on ordinary polls.
- [Terminal window accounting and prompt readiness](../../.agents/notes/implemented/bug-fix/2026-09-11-terminal-window-accounting-and-prompt-readiness.md) records the decision, the rejected alternatives, and the measured evidence; [persistent PTY sessions](../../.agents/notes/implemented/feature/2026-07-16-persistent-pty-sessions.md) now links it for the facts it refines.

## Lessons

- **A bounded buffer on a hot path needs a cost gate, not only a correctness test.** The contract was fully covered and completely silent about a 100× constant; the guardrail that would have caught this is a scaling assertion at the shipped bound.
- **Check whether a retained window is on the critical path before choosing its default.** This one is the source of truth for every command's output, so its bound is a per-call budget, not a memory setting.
- **A fix is only durable on the lineage that continues.** The August work reached ~11 ms on a branch the main line later left behind, and the September incident is the same code path rediscovered from zero.
- **Per-phase attribution beats a single tool-call duration.** `tool/call → tool/result` showed the symptom; only instrumenting `append`, `utf8Tail`, `read`, and the tool's rebuild separated the real cost from the plausible one (`split('\n')`, which measured 0.06 ms and was initially blamed).
