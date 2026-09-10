# Agent Note: Terminal window accounting and prompt readiness

Status: implemented

[English](2026-09-11-terminal-window-accounting-and-prompt-readiness.md) | 中文

## Problem

持久 PTY 会话在有界 scrollback 窗口中保留命令输出，`tool-bash-persistent` 从该窗口重建每条已结算命令的结果。此前每个 PTY 数据块都会从完整的保留值重新推导该窗口：`BoundedTextBuffer.append` 为统计行数切分整个值，然后调用 `utf8Tail`；后者的字节定界每次回退一个字符并对每个字符调用一次 `Buffer.byteLength`，一旦越界还会用 `Array.from` 把整个值实体化。因此一次追加或一次读取的成本随保留量增长，而随产品交付的上限（4 MiB）让常数极其巨大——对真实 PTY 会话的剖析把一次 5 MiB 填充中约 85 秒归因于该逐字符回退、`Array.from` 与重新拼接。窗口填满后，一次已结算的 `sed` 需要约 520 ms 而非毫秒级；窗口刚越过上限时，一条平凡的 `true` 需要约 2.2 秒。harness 在一个进程内服务所有会话，因此这些工作同时会阻塞模型流与 Web UI。

就绪检测有同一问题的缩小版。一条完整的受控提示符只有在此后整整一个 `pollIntervalMs` 静默之后才被接受，即使子进程提供方已经证明 shell 拥有前台进程组、且正阻塞于读取自己的终端。该静默间隔是同一轮轮询已经算出的两种证据中较弱的一种。

## Decision

`BoundedTextBuffer` 改为为新到文本记账，而不是重新推导窗口。它跟踪 UTF-8 字节数与换行数，在某次追加速越过某个上限的两倍时把窗口投影回界内，并在任何一次观察（`snapshot`、`consume`）之前无条件投影。投影是尾部截断，因此推迟它不会改变观察结果；一次读取或一次已结算发送拿到的仍恰好是能容纳进 `scrollbackLines` 与 `scrollbackMaxBytes` 的最新文本。

`utf8Tail` 按编码后的字节定界：一次 `Buffer.from` 编码、起点 `length - maxBytes`，以及向前跨过至多三个续接字节。它要求文本是良构的；终端的流式 `TextDecoder` 绝不会产出孤立代理项，而非良构的代理项会被解码成 U+FFFD。

一条完整的受控提示符会立即安排一次仅就绪检查。该探测跳过提供方的后代跟踪刷新——只有关闭、发信号与常规轮询需要它——当前台进程组已被证明在等待 stdin 时，它无需常规的一轮静默间隔即可结算。提示符文本、shell 的前台进程组与 stdin 等待仍是支撑 `stdin_read` 的三项证据；无法证明该等待的宿主保留静默间隔，静默档、交接宽限与超时档均未改变。

Linux 的 stdin 探测会先检查 shell 自身的线程再遍历 `/proc`，因为 shell 通常正是等待者；两种路径依据的 syscall 与终端设备证据完全相同。

本记录细化并部分取代[持久 PTY 会话](../feature/2026-07-16-persistent-pty-sessions.zh.md)中的就绪与保留缓冲事实。该记录仍拥有发送生命周期、取消、关闭、沙箱模式围栏与各档位定义；本记录拥有窗口的记账规则与提示符触发的就绪探测。[原生子进程收容](../architecture/2026-08-28-subprocess-native-containment.zh.md)仍拥有本记录所消费的提供方事实背后的范围、scope 与引导决策。

## Alternatives considered

**保留全值窗口，只让 `utf8Tail` 更快。** 已否决。剖析显示字节定界回退是主要成本，但 `append` 仍会为每个数据块重新推导整个窗口，足够长的输出依然是二次的。

**把窗口存为分段 rope 并惰性拼接。** 暂已否决。它能去掉最后一次逐追加拷贝，但会引入每段的字节与换行元数据、跨段半行处理，以及同一文本的第二种表示；在改为增量记账之后，实测成本不足以支撑这些复杂度。

**把窗口裁到上限之下以摊还拷贝。** 已否决。那样保留量会少于配置的上限，从而改变 `terminal_read` 返回的内容。

**调低 `scrollbackMaxBytes` 或 `scrollbackLines`。** 已否决。那是把二次成本搬到别处而非消除它，并且会丢掉上限所承诺的保留历史。

**只凭提示符文本结算，不要前台进程组或 stdin 证据。** 已否决。子 shell 或 REPL 会继承 `PROMPT_COMMAND` 并打印同样的标记，因此单凭提示符文本无法证明 shell 拥有该终端。

**即使已证明 stdin 等待，也保留静默间隔。** 已否决。静默期是较弱的证据，而被证明的 stdin 等待已经意味着 shell 消费了命令并阻塞于输入。

**把每条命令的输出捕获移入发送操作，而不是读取 scrollback。** 本次已否决。那样可以完全去掉这次读取，但操作的窗口以 `maxReadBytes` 为界，因此输出超过该值的命令会丢掉当前由更大 scrollback 窗口保留的输出开头；那是一项独立的约定变更。

## Consequences

一条已结算命令、一次读取与一次追加都不再有任何与保留窗口成比例的成本。通过真实 Loader 组合、采用随产品交付的保留上限、仅把发送上限调高以便填充能够完成来实测：向 4 MiB 窗口填充 5 MiB 从约 124 秒降到约 195 ms，其后的已结算 `true` 从约 355 ms 降到约 36 ms，空窗口上的预热 `true` 从约 68 ms 降到约 11 ms。在随产品交付的 30 秒发送上限之下，同样的填充会在阻塞进程整整一个上限之后到达超时，因此该缺陷表现为 shell 被重置与 Web UI 卡顿，而不只是延迟。两次投影之间的内存在窗口之上再加越过两倍上限的那些追加，因此在一次观察把它裁回之前，保留值始终低于两倍 `scrollbackMaxBytes`。

字节定界每次投影仍需对保留值编码一次，因此极大的输出会按"每窗口量的追加字节"做一次线性原生工作，而不是按每个数据块。ASCII 与良构多字节文本与上一实现逐字节相同。

## Testing

- `packages/terminal/terminal-bash/tests/bounded-buffer.spec.ts` 以旧的全值算法为预言机，覆盖随机数据块序列、多种上限配置、多字节边界截断、仅行裁剪以及 consume/重新观察循环；并单独让上一实现在随产品交付的窗口尺寸下的逐追加成本测试失败。
- `packages/terminal/terminal-bash/tests/session.spec.ts` 钉住提示符触发的仅就绪探测、无需轮询间隔即由已证明的 stdin 等待结算、无法证明该等待时保留静默间隔，以及常规轮询恢复后代跟踪。
- `packages/shell/tool-bash-persistent/tests/loader-composition.spec.ts` 驱动真实 Loader 组合完成一次 5 MiB 填充，并对该填充与其后的已结算命令都设上限。
