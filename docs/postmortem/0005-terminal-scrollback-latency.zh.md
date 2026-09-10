# 事故复盘（postmortem） 0005：bash 工具延迟随保留的终端 scrollback 增长

[English](0005-terminal-scrollback-latency.md) | 中文

Status: resolved (fix in `perf/pty-scrollback-and-readiness`)

## 摘要

`minimal` 预设持久 shell 里的每一条命令都会从完整的保留值重新推导自己的 scrollback 窗口：`BoundedTextBuffer.append` 在每个 PTY 数据块上切分整个值来统计行数，而 `utf8Tail` 的字节定界是逐字符回退、每个字符调用一次 `Buffer.byteLength`，然后用 `Array.from` 与 `join` 重建保留串。因此一次追加或一次读取的成本与保留量成正比，而随产品交付的上限是 4 MiB——于是一条本地 `sed` 要 670 ms，一条输出 5 MiB 的命令把进程主线程占住了约 124 秒。该实现自 2026-07-21 引入以来一字未改；变的是暴露面：`minimal` 在 2026-09-03 变成只有 bash 一个工具，于是每一轮的每一步都要经过这个窗口。它得以逃逸，是因为单测把窗口定在 128 字节、真实组合测试从不填满窗口、没有任何性能门覆盖终端 I/O，而模型只看到被截断到 16 KiB 的输出，看不见后端保留的几兆字节。

## 概述

`minimal` 预设下的 bash 调用被报告为"一条本地 `sed` 花了 670 ms"。`~/.dsh/sessions/**/session.v3.jsonl.zstd` 里的 trace 显示同一会话呈两种状态：窗口小时 77–82 ms，一次持续 80 秒的 `grep -rn` 之后每条本地命令变成 460–1000 ms，而在服务重启、shell 被重建的瞬间又回到 75 ms。对真实 PTY 组合的归因剖析精确复现了这条曲线：空窗口 72 ms、4 MiB 窗口 521 ms、刚越过上限 2.2 秒。

这个窗口不只是历史记录。`tool-bash-persistent` 用起止 marker 包裹每条命令，并通过翻遍整段保留 scrollback 来重建模型可见的结果；于是一个成本随保留量增长的数据结构，坐在每一次工具调用的关键路径上——又因为 harness 用一个进程服务所有会话，它同时坐在整个产品的主线程上。

## 影响

本应在毫秒级返回的命令，按会话已产生输出的多少，变成数百毫秒到数秒。大输出不只是慢：在随产品交付的 30 秒发送上限下，5 MiB 的输出会占住进程整整一个上限，随后超时并重置 shell，用户看到的是"命令莫名失败"。在这段工作运行期间，模型流、其它会话与 Web UI 一并停摆。没有数据丢失；代价是延迟、一次被重置的 shell，以及为搞清一个已经随产品交付七周的机制所花掉的调试时间。

## 时间线

| 日期 | 变更 | 影响 |
|---|---|---|
| 2026-07-21 | [`58cde5103a`](https://github.com/deepseek-ai/deepseek-harness/commit/58cde5103a) `feat: add persistent PTY sessions` | 引入 `utf8Tail` 与 `BoundedTextBuffer`（连同其当前成本），以及 `scrollbackLines: 10_000` / `scrollbackMaxBytes: 4 MiB` 默认值。 |
| 2026-07-29 | [`665c21693b`](https://github.com/deepseek-ai/deepseek-harness/commit/665c21693b) `feat(tools): add persistent bash and str-replace editor` | 引入从该窗口重建每条命令输出的工具，并让它用自己的标记覆盖 `PS1`。 |
| 2026-08-03 – 08-05 | `91b55b9245`、`2886c6391b` 预设相关改动 | `two-tool` 预设改名为 `minimal`；随产品交付的默认预设仍是 `standard`。 |
| 2026-08-15 | [`a8dc6f9776`](https://github.com/deepseek-ai/deepseek-harness/commit/a8dc6f9776) `fix(pty): keep the controlled prompt` | 结束另一段自 2026-07-29 起、长达 3.5 秒的 regression（`PS1` 覆盖退化到 `idleSilenceMs + handoffGraceMs`）。 |
| 2026-08-18 | `7ecd6742c4`，推到 `origin/dsh-main` | 把就绪快路径与轻量探测做到约 11 ms 的补丁，落在当时基于 0.1.0-rc.7 的血统上；后来成为本仓库主线的 `dsh-main` 血统从未包含它，修复没能随血统迁移存活。 |
| 2026-08-20 | [`894f6aeb8a`](https://github.com/deepseek-ai/deepseek-harness/commit/894f6aeb8a) `fix(subprocess): contain escaped descendants with native owners` | 每次普通 spawn 变成 user-systemd scope 加一个私有 Node runner；源码启动时该 runner 还要经过 `tsx`，一次性 bash 从约 19 ms 变成约 185 ms。 |
| 2026-09-03 | [`63795eaa5c`](https://github.com/deepseek-ai/deepseek-harness/commit/63795eaa5c) `feat(minimal): remove str_replace_editor from minimal profiles` | `minimal` 只剩 bash 一个工具，于是每一轮的每一步都经过这个保留窗口。 |
| 2026-09-11 | 事故报告；修复落在 `perf/pty-scrollback-and-readiness` 的两个 commit 上 | 窗口改为为新到文本记账；被验证的提示符可凭已证明的 stdin 就绪直接结算。 |

## 根因

### 保留窗口在每个数据块上从整条值重新推导自己

`BoundedTextBuffer.append` 为执行行上限切分整条保留值，再对整条值调用 `utf8Tail` 执行字节上限。`utf8Tail` 把"保留最新 N 个 UTF-8 字节"实现为 `Array.from(text)` 加上一次逐字符累加 `Buffer.byteLength(chars[start - 1])` 的回退，最后用 `chars.slice(start).join('')` 重建字符串。单次实测：每回退一个字符 0.53 µs、`Array.from` 对 4 MiB 约 16 ms、重新拼接 9–21 ms。而等价的按编码字节做法——一次 `Buffer.from`、一个起始偏移、向前跨过至多三个续接字节——只要约 2.4 ms。

对尾部做字节定界本身是每个数据块的合法义务：一条超长行不能绕过后端上限。让它变成灾难的，是每次都从零重新推导窗口，而且带着逐字符的常数。

### 持久 bash 工具在每条命令上读取该窗口

工具用起止 marker 包裹每条命令，并通过向后翻页整段保留 scrollback 来重建结果。每次翻页本身就与保留量成正比，于是一条已结算命令的成本是 `O(总量²/页大小)`；仅"重新拼接"这一步在 4 MiB 窗口下就实测约 850 ms。这就是一个"历史缓冲"为何坐在关键路径上的结构性原因：这个 scrollback 是工具命令输出的真源，而不是可选的回看视图。

### 就绪判定忽略了它已经算出的证据

一条完整的受控提示符只有在 `idleFor >= pollIntervalMs` 之后才结算，尽管同一轮轮询已经算出了更强的证据：前台进程组就是 shell，且被证明阻塞在读该终端（`/proc/<pid>/task/*/syscall`）。静默间隔是两者中较弱的一个，却要在每一次带提示符的发送上被收取。

## 为何现在才暴露

这个缺陷很旧，且依赖暴露面；它不是近期引入的 regression，而这一区分决定了该修什么。

- **自 2026-07-21 起潜伏。** 对 `utf8Tail` 的行级历史只列出一条 commit——就是引入它的那一条；4 MiB 默认值同样是原始的。只有当某个终端的保留窗口接近上限时成本才可见，这解释了为什么八月份小输出的会话中位数是 26 ms，而九月份同一份代码是 670 ms。
- **暴露面增长了两次。** `minimal` 于 2026-08-05 成为随产品交付的预设，于 2026-09-03 变成只有 bash 一个工具；而出问题的会话用一次跑了 80 秒的 `grep -rn` 把窗口填满了。
- **上面还叠着两笔真实的 regression。** 原生收容（2026-08-20）在源码启动下给每次 spawn 加了约 130 ms，这正是 `standard` 里一次性 `bash` 从约 19 ms 变成约 185 ms 的原因；而未合并的快路径让持久 shell 的地板停在约 70 ms，而不是约 11–25 ms。

## 为何得以逃逸

- **单测把窗口定在 128 字节。** 在这个规模上 `O(保留量)` 完全不可见，而测试断言的是正确性，从不涉及成本。
- **真实组合测试从不填满窗口。** 它把 `idleSilenceMs` 设成 30000 并只使用小 fixture，没有任何用例走到越界裁剪或饱和读取那条路径。
- **没有任何性能门覆盖终端 I/O。** 基准树度量的是会话打开、对话折叠与浏览器路径；终端一条都没有。
- **保留的兆字节不可见。** 模型看到的是被截断到 16 KiB 的命令输出，于是没有任何 trace、快照或评审展示过后端正在保留并重新推导的规模。
- **上一轮调查的修复没能随血统迁移存活。** 同一问题 3.5 秒版本在八月被诊断过，其性能部分被推到了 `origin/dsh-main`；主线随后迁移到一条从未包含它的新发布血统，于是同一段代码必须从头再推导一次。

## 已添加的防护措施

- `packages/terminal/terminal-bash/tests/bounded-buffer.spec.ts` 把上一版全值算法当作差分预言机，覆盖随机数据块序列、多种上限配置、多字节边界截断与 consume/重新观察循环，并单独让上一实现在随产品交付的窗口尺寸下的逐追加成本测试失败。
- `packages/shell/tool-bash-persistent/tests/loader-composition.spec.ts` 驱动真实 Loader 组合把 5 MiB 灌进随产品交付的窗口，并对该填充与其后的已结算命令都设上限。
- `packages/terminal/terminal-bash/tests/session.spec.ts` 钉住提示符触发的仅就绪探测、无需轮询间隔即由已证明的 stdin 等待结算、无法证明该等待时保留静默间隔，以及常规轮询恢复后代跟踪。
- [终端窗口记账与提示符就绪](../../.agents/notes/implemented/bug-fix/2026-09-11-terminal-window-accounting-and-prompt-readiness.zh.md)记录了决策、被否决的替代方案与实测证据；[持久 PTY 会话](../../.agents/notes/implemented/feature/2026-07-16-persistent-pty-sessions.zh.md)现已链接它，指向被其细化的那些事实。

## 教训

- **热路径上的有界缓冲需要成本门，而不只是正确性测试。** 契约被完整覆盖，却对一个 100 倍的常数完全沉默；本可拦住它的防护，是在随产品交付的上限处做缩放断言。
- **在为保留窗口选默认值之前，先确认它是否在关键路径上。** 这里是每条命令输出的真源，因此它的上限是每次调用的预算，而不是一个内存设置。
- **修复只有在延续下去的那条血统上才算修复。** 八月的工作曾在一条被主线后来抛下的分支上达到约 11 ms，而九月的事故是同一段代码路径从零被重新发现。
- **分阶段归因胜过单个工具调用时长。** `tool/call → tool/result` 只显示症状；只有给 `append`、`utf8Tail`、`read` 与工具侧重建分别计时，才能把真实成本与貌似合理的那个（`split('\n')`，实测 0.06 ms，且最初被误判）区分开。
