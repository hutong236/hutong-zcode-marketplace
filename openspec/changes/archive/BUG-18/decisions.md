# BUG-18 Decisions：关键取舍记录

工单:BUG-18(merging 态无法重新校验致合并死锁——verify 允许从 merging 重钉 PR head)。
批准来源:Issue #25 评论 7285038943(2026-11-30 同轮 auto_intake,用户原话「开单修复」)。
以下为批准时已裁决事项(编排者按已批准方案派发,非阻塞),实现按此执行,不再自行取舍。

## ① 修复方向选 A(merging 自环重钉),拒绝 B(checks_failed 返工重走)

- B 被拒的三个理由:`checks_failed` 是 REWORK_EVENTS 返工事件,从 merging 发出要么
  无路(merging 无该转移)要么耗 rework 预算;整个 do→test→review→pr→merge 链条
  重走一遍只为了追一个前移的 head,会制造第二个死锁(rework limit 打满即 blocked,
  而合并死锁恰恰需要人救);语义也不一致——head 前移不是代码返工,是合并窗口的
  正常竞态,不该付返工代价。
- A 的代价可控:自环只重钉守卫证据字段,校验链全程照走,Gate B 已过的高风险单
  不重新审批(见 ②)。

## ② merging 自环置于风险分流之前,高风险单不弹回 waiting_human_merge

- 依据:进入 merging 的两条路——pr_checking 低/中风险直通、waiting_human_merge 经
  Gate B `approve_merge`——都已完成人工/守卫裁决;head 前移不改变 risk_level,
  弹回等待门只会造出「已批了合并却又等人再批」的循环。
- 实现:`targetFor` 的 `checks_passed` 分支先判 `item.status === "merging"`
  返回自环,再走既有 pr_checking 风险分流。

## ③ 规格缺口一步 ADDED 补全

- lifecycle 规格从无「PR 检查核验」条目——verify 工具与 checks_passed 的行为早于
  规格层存在(先有实现后有规格)。本次一并补:状态门(pr_checking/merging)、自环
  语义、通用 transition 的 reserved 拒绝、rework 预算豁免、守卫读重钉后字段、
  authorization 零改动,一个 Requirement 五个 Scenario 收口。

## ④ waiting_human_merge 态的 head 变更不处理

- 场景:高风险单停在 Gate B 等人,期间 head 前移。此时 `approve_merge` 落进
  merging 后即可立即调用 verify 重钉(本工单能力已覆盖),不为该态单开校验入口,
  不扩范围。

## ⑤ legacy CLI 自动继承

- 兼容 CLI(hulane-state.mjs)复用同一 state-machine.mjs,merging 自环与放宽的
  状态门自动生效,无单独适配。

## ⑥ 「分支落后」旧变体由既有通道覆盖

- update-branch→verify 重钉→正常合并已覆盖分支落后场景;极端情况(GitHub 拒绝
  常规合并)的 `--admin` 逃生通道保留,本工单不触碰。
