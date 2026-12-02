# BUG-19 Proposal：定时器去锁化——派发路径不再被自家定时器阻塞，降级为纯闹钟

## What

把「上定时器」从抢锁改回纯闹钟，改动三处：

1. **`hulane/scripts/lib/quota-resume.mjs`**：删除整条锁链路——`lockVerdict` /
   `leaseFor` / `judgeLock` / `lockedResult` / `leaseAudit` / `renewLock` /
   `transferLock` / `LockLost` / `concurrentHolder` 与 `LOCK_LEASE_MS` import，
   结果信封去掉 `lock` 字段（locked 决策随之消失）；`persistCheckpoint` 去掉写后
   回读 rival 分支；`settleCheckpoint` 去掉 lock 参数；`before_dispatch` 不再验
   凭证（同窗口存活定时器 reuse，不带 timer 一样）；`dispatch_done` 只记账不验
   凭证；`on_wake` 删锁判定（stale 校验原样保留），`resumed_at` 与 `session_hint`
   改写进断点顶层；入口校验收窄为仅 on_wake 必带 timer。
2. **`hulane/scripts/lib/quota-resume-store.mjs`**：删 `LOCK_LEASE_MS` 与
   `lockView`；`normalizeCheckpoint` 归一顶层 `resumed_at` + `session_hint`（旧文件
   遗留 lock 块容忍读入、不再输出）；`quotaResumeHint` 四分支并为三态——①定时器在役
   提示「已由定时器接手」（原样）②顶层 `resumed_at` 有值提示「正在续跑」（吸收原
   「已续跑过不再提示」）③其余注入续跑指令（原样）。钩子薄入口零改动。
3. **`hulane/mcp/tools.mjs`（仅 description 文案）、`hulane/skills/hulane-development/SKILL.md`
   （before_dispatch 签名去 timer、dispatch_done 去 timer、locked 处置整条删除、
   单写者规则补软兜底措辞）、`hulane/README.md`（锁与审计枚举清理 + 纯闹钟一句）**。
   `hulane_verify_pr_checks`（BUG-18 领域）、`timer_rejected`/`degraded` 行为、
   额度接口调用与解析零改动。

规格：`hulane-work-item-lifecycle` MODIFIED 两条（「重启兜底与防撞车」「接口降级
与审计」），需求仍 13 条；其余三个能力 spec 逐字节不变。决策史归档
`openspec/changes/archive/BUG-19/`。

## Why

真实事故：2026-12-02 上午 hulane-opencode 仓库 REQ-1。锁实现把持有者定为 timer_id，
`dispatch_done` 记账还会续租 30 分钟——Coder 10:09 跑完、记账续租到 10:39，重派
Tester/Reviewer 的 before_dispatch 被自家定时器拒成 `locked` 两次，会话按 SKILL 的
locked 处置规则干等 70 分钟。定时器的定位本就是纯闹钟（睡到重置+宽限，退出唤醒会话），
锁语义与之冲突；凭证线程化把防撞车押在所有调用方自觉带凭证上，零兜底。

用户裁决（2026-12-02）：定时器降级为纯闹钟，派发路径全面去锁；防撞车从「代码强制」
降级为「钩子提示 + SKILL 单写者规则」软约束（REQ-17 裁决⑲钩子自愈、㉑单写者规则
背书，用户明确接受）。on_wake 保留 timer 匹配 → stale：唤醒 payload 印着 timer id，
被取代的旧定时器唤醒仍得到确定答案。

主规格：`hulane-work-item-lifecycle` MODIFIED「重启兜底与防撞车」（删「防撞车」
场景，新增「派发路径凭证无关」「记账不验凭证」「异币唤醒按 stale」「定时器在役或
已续跑（改写）」）与「接口降级与审计」（SHALL 句去锁、4 场景保留）。
