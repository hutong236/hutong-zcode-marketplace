# BUG-28 Delta：已批准 delta 全文快照

批准来源：Issue #45 评论 7667852557（2026-12-13 Gate A 审批包，用户指令「按这个任务里问题一样，开始修复」）。
capability：hulane-work-item-lifecycle，追加进
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的 `## Requirements` 末尾。
以下为该 delta 的逐字快照，主规格智能合并以此为准。

## ADDED Requirements

### Requirement: 合并门后 CI 异红的合法回退(checks_failed)

状态机 SHALL 提供 `checks_failed` 自 `merging` 与 `waiting_human_merge` 到 `doing` 的合法回退转移:工单已进入合并门后发现 CI 检查失败(如第二个工作流转红)且 PR 尚未实际合并时,SHALL 以通用 `hulane_transition(checks_failed)`(evidence 引用红色 run)一次事件回到 doing 返工,SHALL NOT 经 block→resume 绕行。该转移 SHALL 复用既有 checks_failed 副作用(清空 pr_check_name/pr_check_run_url/pr_head_sha、merge_guard_mode=unverified、required_checks_enforced=false、next_action=return_to_coder)与 REWORK_EVENTS 返工预算(每次恰扣一,超限转 blocked 并记 `Rework limit <N> exhausted after checks_failed`)。checks_passed 的 merging 自环(BUG-18)SHALL 保持既有优先级与行为;高风险单经回退返工后再次 checks_passed SHALL 重新落入 waiting_human_merge 并要求新的 Gate B 人工 approve_merge(旧批准仅存 history,不得复用);authorization 的 REQUIRED_STATE SHALL 零改动。

#### Scenario: merging 态 CI 异红回退返工
- WHEN 未合并的 merging 工单以 evidence 引用红色 run 应用 checks_failed
- THEN 状态落 doing,rework_count 恰 +1,守卫证据字段全部清空,next_action=return_to_coder,history 单条留痕

#### Scenario: waiting_human_merge 态对称回退
- WHEN waiting_human_merge 工单应用 checks_failed
- THEN 同款副作用后落 doing,与 merging 源行为一致

#### Scenario: 预算超限转 blocked
- WHEN rework_count 已达 rework_limit 的 merging/waiting_human_merge 工单应用 checks_failed
- THEN 转 blocked,block_reason 记 `Rework limit <N> exhausted after checks_failed`,previous_status 记原状态,next_action=human_intervention

#### Scenario: 抖动仍走自环而非回退
- WHEN merging 工单红 run 重跑转绿并调用 hulane_verify_pr_checks 且校验全过
- THEN 既有 checks_passed 自环重钉行为不变,rework 预算不动

#### Scenario: 高风险返工后重新过 Gate B
- WHEN 高风险单自 waiting_human_merge 回退返工,重走链路再次 checks_passed
- THEN 落 waiting_human_merge 而非 merging,须新的 human approve_merge 才进 merging,旧批准不可复用

#### Scenario: 其余事件仍拒绝
- WHEN 对 merging 应用 tests_failed/changes_requested/pr_created,或对 waiting_human_merge 应用 pr_merged/tests_failed/changes_requested
- THEN 按既有 Invalid transition 拒绝,状态不变

#### Scenario: 授权与守卫零改动
- WHEN 回退返工后需要推送修复提交
- THEN 走既有 pr_open 态授权通道;merging 之外的 pr-merge 仍被守卫状态自证拒绝
