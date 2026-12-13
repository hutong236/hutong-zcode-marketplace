# BUG-28 Proposal：状态机合并门后 CI 异红合法回退（checks_failed→doing）

## What

为状态机新增 `merging` 与 `waiting_human_merge` 的 `checks_failed`→`doing` 合法回退
转移，消除「CI 异红落在合并门之后」时的 `block`→`resume(to=pr_open)` 绕行：

1. **`hulane/scripts/lib/state-machine.mjs`**：`STATIC_TRANSITIONS` 补两条出边
   （`waiting_human_merge: { approve_merge: "merging", checks_failed: "doing" }`、
   `merging: { checks_failed: "doing", pr_merged: "waiting_tag_confirm" }`）并附注释；
   BUG-18 注释块补「自环服务抖动重钉、checks_failed 出边服务真红返工」分工说明；
   `checks_failed` 副作用分支注明三个源状态（pr_checking/waiting_human_merge/merging）
   共用 return_to_coder 语义。`checks_passed` 分支结构与顺序零改动（自环判断仍在
   风险分流之前）。
2. 落 **doing 而非 pr_checking**：`checks_failed` 属 REWORK_EVENTS 每次恰扣一，落
   pr_checking 需二次事件再扣一次；副作用 `next_action=return_to_coder` 与 doing
   语义吻合；假红抖动已由 BUG-18 的 merging 自环覆盖，回退只服务真红返工。
3. **流程文档**：`hulane-development/SKILL.md`（After explicit approval 第 9-10 步
   之间补回退指引；Isolation and authority 的返工预算句点名三个合法源状态）、
   `commands/hulane_approve.md`、`commands/hulane_resume.md`、
   `commands/hulane_merge_approve.md` 同步回退指引。
4. **测试**：`test/state-machine.test.mjs` 新用例组（两态正向回退、高风险重过
   Gate B 全链、预算恰扣一次、超限 blocked、其余事件拒绝、自环优先不受扰，新增
   `waitingHumanMergeItem` 夹具）；`test/mcp.test.mjs` 一条 `hulane_transition`
   通用通道集成用例。

零改动面（逐一核实）：authorization.mjs、pr-checks.mjs、mcp/tools.mjs、
schemas/work-item-state.schema.json、hooks/guard.mjs、github-state/hulane-state、
架构文档、README。

## Why

hulane-opencode 执行 C0-C6 计划时两次实发绕行（该仓 BUG-46/REQ-51）：工单经
`checks_passed` 进入 merging（高风险单为 waiting_human_merge）后第二个 CI 工作流
转红，状态机无 checks_failed 出边，git-push 令牌又仅限 pr_open/building 态发放，
被迫走 `block`→`resume(to=pr_open)`→重领令牌→重走 pr_created 三步绕行，污染审计
留痕。回退转移让通用 `hulane_transition(checks_failed)` 一次事件回到 doing 返工，
REWORK_EVENTS 预算照常计数、超限照常 blocked。

## Scope 裁决（Gate A 三项，采纳 Planner 建议）

1. `hulane_merge_approve` 增加「approve_merge 前先 gh run list 查红」纪律——
   采纳，关闭批准窗口期红 run 盲区。
2. evidence 引用红色 run 写入 SKILL 措辞（不做状态机硬校验）——采纳，与
   pr_checking 路径对称。
3. 点明「仅当 PR 尚未实际合并；已合并见红记 pr_merged 走 build 段失败路径」——
   采纳，防误回退。

主规格：`hulane-work-item-lifecycle` ADDED 一个需求（合并门后 CI 异红的合法回退
（checks_failed），需求 13→14），其余三个能力不动。
