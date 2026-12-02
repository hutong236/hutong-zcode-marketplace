# BUG-19 Delta：已批准 delta 全文快照

批准来源：Issue #27（2026-12-02 用户裁决，定时器降级为纯闹钟、派发路径全面去锁）。
capability：hulane-work-item-lifecycle，对
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的「重启兜底与防撞车」与
「接口降级与审计」两条需求做 MODIFIED 替换。以下为该 delta 的逐字快照，主规格
智能合并以此为准（替换后的主规格两条需求与下文对应块逐字一致）。

## MODIFIED Requirements

### Requirement: 重启兜底与防撞车

`UserPromptSubmit` 与 `SessionStart` 钩子 SHALL 只读扫描断点并按三态提示：定时器进程存活且未到 nextResetTime + 宽限时 SHALL 提示「已由定时器接手，请勿手动续跑」；断点已续跑（resumed_at 有值）时 SHALL 提示「正在续跑」且 SHALL NOT 给出续跑指令；其余（定时器进程已不在或已过 nextResetTime + 宽限且未续跑）SHALL 注入含工单号、子步骤与 timer_id 的自动续跑提示。定时器 SHALL 为纯闹钟：上定时器与派发记账 SHALL NOT 因定时器或凭证缺失拒绝、延迟任何派发或记账——`before_dispatch` 在同一额度窗口已有存活定时器时 SHALL 返回 timer_action=reuse（无论调用方是否出示 timer 凭证），否则 arm；`dispatch_done` SHALL 在缺 timer 凭证时照常记账。on_wake 的 timer 匹配校验 SHALL 保留：出示的 timer 不是断点当前定时器时 SHALL 返回 stale 且断点不动。钩子 SHALL NOT 读密钥、SHALL NOT 调额度接口、SHALL NOT 联网，自身出错时 SHALL 静默放行、SHALL NOT 拦截用户输入。

#### Scenario: 到期或定时器丢失时注入续跑
- WHEN 用户进入会话或发送消息，存在 state=paused 的断点且（now ≥ nextResetTime + 2 分钟或定时器进程已不在）且未续跑
- THEN 钩子注入含工单号、子步骤与 timer_id 的自动续跑提示

#### Scenario: 无断点零副作用
- WHEN 控制目录下没有额度暂停或派发进行中的断点
- THEN 两个钩子都不读密钥、不调接口，UserPromptSubmit 不输出任何上下文

#### Scenario: 定时器在役或已续跑
- WHEN 断点未到点且定时器进程存活，或断点已续跑（resumed_at 有值）
- THEN 钩子只提示「已由定时器接手，将于某时刻自动续跑」或「正在续跑」，不给续跑指令

#### Scenario: 派发路径凭证无关
- WHEN 同一额度窗口内已有存活定时器，编排者不带 timer 凭证再次调用 before_dispatch（重派下一轮 Tester/Reviewer）
- THEN 返回 timer_action=reuse 与原 timer_id，绝不返回 locked，流水线照常派发

#### Scenario: 记账不验凭证
- WHEN 派发返回后调用 dispatch_done 且不带 timer 凭证
- THEN 照常把断点记为 idle（in_flight=false、ended_at 有值），不报错、不拒绝

#### Scenario: 异币唤醒按 stale
- WHEN on_wake 出示的 timer 不是断点里的当前定时器
- THEN 返回 stale，断点不动；被取代的旧定时器与当前定时器各自唤醒都得到确定答案

#### Scenario: 钩子出错不拦人
- WHEN 钩子读取断点时抛异常
- THEN 退出码 0、输出里没有 decision=block

### Requirement: 接口降级与审计

额度接口超时、报错或密钥缺失时，`hulane_quota_resume` SHALL NOT 抛错也 SHALL NOT 阻断流水线：返回 decision=proceed 并用 degraded 标明原因，nextResetTime 优先回退到当天 ZCode 日志里最近一条 1308 记录（`event=model.request.failed`，`context.statusMessage` 含「已达到 5 小时的使用上限」与重置时间），仍不可得时不上定时器；每次读密钥、查额度、上定时器、写断点 SHALL 各记一条审计（append-only，不含密钥）。

#### Scenario: 接口超时或报错降级
- WHEN 额度接口超时、非 200 或返回非法 JSON
- THEN decision=proceed、degraded=api_unavailable，不抛错，编排者照常派发并提示用户

#### Scenario: 密钥缺失降级
- WHEN ZCode 配置里没有该 provider 或没有 apiKey
- THEN decision=proceed、degraded=key_missing，不发起任何请求

#### Scenario: 日志回退
- WHEN 接口不可用，而当天日志里最近一条 1308 记录的重置时间为 R
- THEN next_reset 取 R；now < R 时 decision=pause 并给出到点的定时器命令

#### Scenario: 审计完整
- WHEN 完成一次 before_dispatch
- THEN 审计文件按序出现 key_read、quota_checked、checkpoint_written、timer_armed 记录，全文不含密钥
