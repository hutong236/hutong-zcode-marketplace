# BUG-18 Proposal：merging 态无法重新校验致合并死锁——verify 允许从 merging 重钉 PR head

## What

放宽 PR 检查核验的状态门，允许 merging 态重验并以当次实查结果重钉 head，改动三处：

1. **`hulane/scripts/lib/pr-checks.mjs`**：`verifyPullRequestChecks` 的状态门从只允许
   `pr_checking` 放宽为 `pr_checking` 或 `merging`；其余校验链（PR open、非 draft、
   head SHA 有效、指名 check 成功带 GitHub details URL、服务端强制/控制面守卫）零改动。
2. **`hulane/scripts/lib/state-machine.mjs`**：`targetFor` 的 `checks_passed` 分支新增
   merging 自环（仿 `specs_synced` / `issue_closed`-on-abandoned 先例），置于风险分流
   之前——merging 里的高风险单已过 Gate B 的 `approve_merge`，重钉不得弹回
   `waiting_human_merge`。patch 证据强制（applyEvent）与收尾 `validateWorkItem` 零改动
   自然生效；自环不消耗 rework 预算（`checks_passed` 本就不在 REWORK_EVENTS）。
3. **`hulane/mcp/tools.mjs`**：`hulane_verify_pr_checks` 的 description 补一句 merging
   态重钉语义；verify→applyEvent 链路与 reserved 拒绝零改动。

authorization 层零改动：合并守卫的 `--match-head-commit` 钉定校验读取的是状态里的
`pr_head_sha`，重钉后自然自证。

## Why

真实事故：2026-11-30 REQ-17 合并时发生，最终人工修缓存解围。守卫要求合并命令钉定状态里
的旧 `pr_head_sha`（authorization.mjs 的 pr-merge 分支），gh 客户端校验远端实际新
head——PR head 因 update-branch 变更后两者无交集；verify 只能在 pr_checking 跑，
状态机 merging 只有 pr_merged 一条出路。结果：head 一旦前移，合并命令永远过不了守卫，
verify 又进不去 merging，形成合并死锁。

主规格：`hulane-work-item-lifecycle` ADDED 一个需求（PR 检查核验与 merging 态重钉，
需求 12→13），其余三个能力不动。
