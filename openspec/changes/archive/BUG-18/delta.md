# BUG-18 Delta：已批准 delta 全文快照

批准来源：Issue #25 评论 7285038943，2026-11-30 同轮 auto_intake（用户原话「开单修复」）。
capability：hulane-work-item-lifecycle，追加进
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的 `## Requirements` 末尾。
以下为该 delta 的逐字快照，主规格智能合并以此为准。

## ADDED Requirements

### Requirement: PR 检查核验与 merging 态重钉

hulane_verify_pr_checks SHALL 在 pr_checking 与 merging 两种状态可用：工具 SHALL 以当次 GitHub 实查（PR open、非 draft、head SHA 有效、指名 check 在当前实际 head 上成功且带 GitHub details URL、公开仓库必须服务端强制或私有仓库控制面守卫且全部上报检查成功）的结果落 checks_passed patch；从 pr_checking SHALL 按既有 risk_level 流转（waiting_human_merge/merging），从 merging SHALL 为自环——校验全过时原地更新 pr_head_sha 等守卫证据字段、状态保持 merging、next_action=merge_pr，任何一项不满足 SHALL 抛错且状态与全部字段不动；checks_passed SHALL NOT 经通用 transition 工具提交；merging 态重钉 SHALL NOT 消耗 rework 预算；合并守卫对 --match-head-commit 的钉定校验 SHALL 读取重钉后的 pr_head_sha，authorization 层 SHALL 零改动。

#### Scenario: head 未变时从 merging 重验幂等
- WHEN merging 工单在 head 未变时调用 hulane_verify_pr_checks 且完整校验通过
- THEN 状态保持 merging，pr_head_sha 等守卫证据字段值不变，revision+1 且 history 留自环痕迹，next_action=merge_pr

#### Scenario: head 变更后重钉成功
- WHEN merging 工单的 PR head 已前移，新 head 上指名 check 成功且服务端强制/控制面守卫条件满足时调用 hulane_verify_pr_checks
- THEN pr_head_sha 更新为新 head，状态保持 merging，随后钉定新 SHA 的合并命令通过守卫状态自证

#### Scenario: 新 head 校验不过状态与字段不动
- WHEN merging 工单的新 head 上指名 check 未成功，或 PR 非 open/为 draft、details URL 缺失、公开仓库无服务端强制、控制面模式存在非成功上报检查
- THEN 工具抛错，状态保持 merging，pr_head_sha 等全部字段保持原值，revision 不变

#### Scenario: 其它状态不得走 merging 自环
- WHEN 对 pr_checking 与 merging 以外的状态调用 hulane_verify_pr_checks，或以通用 transition 工具提交 checks_passed
- THEN 前者抛状态错误，后者按既有 reserved 拒绝；pr_checking 路径的 risk_level 流转行为不变

#### Scenario: merging 自环不消耗返工预算
- WHEN merging 工单连续多次重验重钉
- THEN rework_count 不变，不触发 rework limit 的 blocked
