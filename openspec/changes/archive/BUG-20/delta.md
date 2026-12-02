# BUG-20 Delta：已批准 delta 全文快照

批准来源：Issue #29（2026-12-03 用户裁决「都开」；同日 Gate A 开单同轮 auto_intake，
actor=orchestrator，审批包 = Issue #29 评论 7351941738）。
capability：hulane-work-item-lifecycle，对
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的「重启兜底与防撞车」一条需求做
MODIFIED 替换。以下为该 delta 的逐字快照，主规格智能合并以此为准（替换后的主规格
该需求与下文对应块逐字一致）。

## MODIFIED Requirements

### Requirement: 重启兜底与防撞车

`UserPromptSubmit` 与 `SessionStart` 钩子 SHALL 只读扫描断点并按断点状态提示：定时器进程存活且未到 nextResetTime + 宽限时，state=paused 的断点 SHALL 提示「已由定时器接手，请勿手动续跑」并给出到点时刻，state=armed（派发进行中，in_flight=true）的断点 SHALL 提示「派发进行中，定时器只是到点闹钟，不接管也不打断当前流程，请勿重复派发」且 SHALL NOT 声称已由定时器接手；断点已续跑（resumed_at 有值）时 SHALL 提示「正在续跑」；其余（定时器进程已不在或已过 nextResetTime + 宽限且未续跑）SHALL 注入含工单号、子步骤与 timer_id 的自动续跑提示。前三种提示 SHALL NOT 给出续跑指令，其中出现的时刻 SHALL 以北京时间（`YYYY-MM-DD HH:mm:ss +08:00`）展示、SHALL NOT 以 UTC ISO 形式输出。定时器 SHALL 为纯闹钟：上定时器与派发记账 SHALL NOT 因定时器或凭证缺失拒绝、延迟任何派发或记账——`before_dispatch` 在同一额度窗口已有存活定时器时 SHALL 返回 timer_action=reuse（无论调用方是否出示 timer 凭证），否则 arm；`dispatch_done` SHALL 在缺 timer 凭证时照常记账。on_wake 的 timer 匹配校验 SHALL 保留：出示的 timer 不是断点当前定时器时 SHALL 返回 stale 且断点不动。钩子 SHALL NOT 读密钥、SHALL NOT 调额度接口、SHALL NOT 联网，自身出错时 SHALL 静默放行、SHALL NOT 拦截用户输入。

#### Scenario: 到期或定时器丢失时注入续跑
- WHEN 用户进入会话或发送消息，存在 state=paused 的断点且（now ≥ nextResetTime + 2 分钟或定时器进程已不在）且未续跑
- THEN 钩子注入含工单号、子步骤与 timer_id 的自动续跑提示

#### Scenario: 无断点零副作用
- WHEN 控制目录下没有额度暂停或派发进行中的断点
- THEN 两个钩子都不读密钥、不调接口，UserPromptSubmit 不输出任何上下文

#### Scenario: 额度暂停且定时器在役
- WHEN state=paused 的断点未到点（now < nextResetTime + 2 分钟）且定时器进程存活
- THEN 钩子只提示「已由定时器接手（timer_id），将于某时刻自动续跑，请勿手动续跑」，时刻为北京时间，不给续跑指令

#### Scenario: 派发进行中且定时器在役
- WHEN state=armed（in_flight=true）的断点未到点且定时器进程存活
- THEN 钩子只提示「派发进行中，定时器只是到点闹钟，不接管也不打断当前流程，请勿重复派发」，不含「已由定时器接手」，不给续跑指令

#### Scenario: 已续跑
- WHEN 断点已续跑（resumed_at 有值）
- THEN 钩子只提示「正在续跑，请勿手动续跑」，不给续跑指令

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
