# BUG-28 Decisions：关键取舍记录

工单:BUG-28(状态机合并门后 CI 异红合法回退——checks_failed→doing)。
批准来源:Issue #45 评论 7667852557(2026-12-13 Gate A 审批包,用户指令
「按这个任务里问题一样,开始修复」)。以下为批准时已裁决事项(编排者按已批准
方案派发,非阻塞),实现按此执行,不再自行取舍。

## ① 回退目标选 doing,拒绝分析原文建议的 pr_checking

- `checks_failed` 是 REWORK_EVENTS 返工事件,每次恰扣一;落 pr_checking 意味着
  返工链尾的 `checks_passed` 需要二次 checks_failed 类事件再扣一次,预算双扣。
- 副作用 `next_action=return_to_coder` 与 doing 的「回 Coder」语义吻合;
  pr_checking 语义是「等检查结论」,与回退场景不符。
- 假红抖动不改走回退:已由 BUG-18 的 merging 自环覆盖(红 run 重跑转绿经
  verify 重钉,不扣预算);回退只服务真红返工。分工:自环服务抖动重钉、
  checks_failed 出边服务真红返工。

## ② scope 裁决一:hulane_merge_approve 补「批准前先查红」纪律

- `approve_merge` 前先 `gh run list` 查 PR 分支红 run,红则记 checks_failed
  而非继续批准——关闭「人工批准窗口期红 run 盲区」。

## ③ scope 裁决二:evidence 引用红色 run 只落 SKILL 措辞,不做状态机硬校验

- 与 pr_checking 路径对称(该路径同样不硬校验 evidence 内容),不为本单单开
  事件专属校验分支。

## ④ scope 裁决三:点明「仅当 PR 尚未实际合并」

- 已合并单见红记 `pr_merged` 走 build 段失败路径,不得记 checks_failed——
  防止已合并的工单被误回退到 doing。

## ⑤ 零改动面逐一核实

- authorization.mjs(REQUIRED_STATE 不动:回退后修复推送走既有 pr_open 态授权
  通道)、pr-checks.mjs、mcp/tools.mjs(checks_failed 本就不在 reserved 名单,
  通用通道即达)、schemas/work-item-state.schema.json、hooks/guard.mjs、
  github-state/hulane-state、架构文档、README 均零改动。
- checks_passed 分支结构与顺序保持(自环判断仍在风险分流之前),BUG-18 行为
  逐字不变。

## ⑥ 主规格一步 ADDED

- lifecycle 追加「合并门后 CI 异红的合法回退(checks_failed)」一个 Requirement
  七个 Scenario(需求 13→14),其余三个能力不动;归档 BUG-28 三件套
  (proposal/delta/decisions)。
