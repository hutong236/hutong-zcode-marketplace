# REQ-29 Delta：已批准 delta 全文快照

批准来源：Issue #47 评论 issuecomment-7668471011（2026-12-13 Gate A 审批包，业主指令「我我需要修复是流水线的后台任务卡死的问题」+ AskUserQuestion 确认三类全修）。
capability：hulane-work-item-lifecycle，追加进
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的 `## Requirements` 末尾。
以下为该 delta 的逐字快照，主规格智能合并以此为准。

## ADDED Requirements

### Requirement: 看护任务与唤醒标记

hulane SHALL 提供等待态看护能力,覆盖三类静默等待的唤醒源死亡场景:额度定时器死亡(A 类)、CI 守望挂起(B 类)、子代理派发悬死(C 类)。MCP 工具 hulane_watchdog SHALL 由编排者在每次结束回合进入被动等待前调用:kind=quota_pause 要求断点 state=paused 且未续跑,kind=dispatch 要求断点 state=armed 且 dispatch.in_flight=true,kind=ci 要求工单处于 pr_checking 或 building 且给出 run id;前置不满足 SHALL 返回 none 与原因,SHALL NOT 抛错、SHALL NOT 阻断流水线(无看护仅降级为照常等待)。工具 SHALL 生成一条单次调用的 node 后台命令(随包脚本、绝对路径、含看护 id 与截止时刻),命令 SHALL 先通过既有特权守卫与执行纪律守卫自检,被拒即不返回命令并以 watchdog_command_rejected 降级;同 kind 看护进程存活且截止未到 SHALL 返回 reuse 不再启动。看护脚本 SHALL 周期探测并在取代(描述文件换 id)或消解(断点 idle/closed/已续跑、工单终态、CI 等待状态已离开)时静默退出、不输出标记;触发 SHALL 以 HULANE_WATCHDOG 前缀输出 reason/item/step/timer(或 run/conclusion)与醒后处置指令。A 类 SHALL 在断点 paused 且未续跑时,定时器 PID 死亡或已过 next_reset + 宽限 + 余量(不要求定时器存在)触发;C 类 SHALL 在断点 armed 且派发进行中超过派发 TTL 触发,paused 断点上残留的进行中标记 SHALL NOT 触发;B 类 SHALL 以带单次调用超时的 gh run view 轮询,run 已结束或守望 TTL 超时触发,gh 调用失败 SHALL 容忍计数而不触发;最长运行时间到点 SHALL 触发 watchdog_max_runtime。看护 SHALL 不读密钥、不调额度接口、不写状态机存储;配置 SHALL 复用 quota-resume 的 config.json 可选键(enabled、dispatch_ttl_minutes、ci_ttl_minutes、ci_poll_seconds、max_runtime_minutes、quota_overdue_margin_minutes,缺失回默认);每次上挂与触发 SHALL 各记一条不含密钥的审计。

#### Scenario: 定时器死亡的暂停断点唤醒
- WHEN 断点 state=paused 且未续跑、工单非终态,其定时器 PID 已死亡(机器重启或被杀),看护在轮询中探测到
- THEN 看护退出并输出 HULANE_WATCHDOG reason=timer_dead(含 item/step/timer 与续跑指令),后台任务完成唤醒会话

#### Scenario: 过重置时刻的无定时器降级路径也唤醒
- WHEN 暂停断点因 timer_command_rejected 无定时器而从未有唤醒源,now 越过 next_reset + 宽限 + 余量
- THEN 看护触发 reason=timer_overdue 唤醒;未过点时即使无定时器也不触发,不产生唤醒循环

#### Scenario: 在役定时器与正常等待不误触
- WHEN 断点 paused 且定时器进程存活未到点,或断点已续跑(resumed_at 有值)、已 idle/closed、工单已终态
- THEN 看护保持静默轮询或静默退出,不输出任何标记

#### Scenario: 派发超 TTL 唤醒、记账后不误触
- WHEN 断点 state=armed 且 dispatch.in_flight=true 超过 dispatch_ttl_minutes,或 dispatch_done 已把断点记为 idle
- THEN 前者触发 reason=dispatch_ttl;后者静默退出不触发;paused 断点上残留的 in_flight 标记不触发

#### Scenario: CI 结论探测与网络悬死容忍
- WHEN 后台 gh run watch 挂起而 run 已在 GitHub 侧结束,或 gh run view 连续调用失败,或超过 ci_ttl_minutes
- THEN 结束触发 reason=ci_concluded(携带 conclusion);调用失败只容忍计数不触发;超时触发 reason=ci_ttl

#### Scenario: 取代与复用
- WHEN 同 kind 看护进程存活且截止未到时再次调用 hulane_watchdog,或编排者续期以新截止重挂
- THEN 前者返回 reuse 且不发新命令;后者旧看护在下一轮检查中静默退出,不重复唤醒

#### Scenario: 命令零误拒与被拒降级
- WHEN 生成命令分别交 evaluateCommand 与 evaluateDisciplineBash 自检
- THEN 两者放行且命令不含受保护操作;控制根路径含引号或触发守卫误判时返回 none + watchdog_command_rejected,不返回命令、不启动看护

#### Scenario: 配置缺省回默认与开关
- WHEN config.json 缺失、损坏或不含 watchdog 键,或 watchdog.enabled=false
- THEN 前者逐键回默认值正常上挂;后者不上挂、不生成命令,流水线照常

#### Scenario: 看护旁路无副作用
- WHEN 任一次上挂、触发或静默退出
- THEN state.json 与断点文件不被改写,审计新增不含密钥的 watchdog 事件

### Requirement: 看护唤醒处置与单写者保护

编排者 SHALL 在收到 HULANE_WATCHDOG 开头的后台任务输出时按 reason 处置,且 SHALL 先复核当前事实:等待对象已消解(断点已收账/工单已流转)时一句话结束回合。reason=timer_dead/timer_overdue SHALL 不询问用户,直接调用 hulane_quota_resume(mode=on_wake, id, timer=断点当前定时器, session_model=当前会话模型) 自动续跑,与 HULANE_QUOTA_TIMER 同语义(额度仍不足即重挂定时器,人工门禁照旧 stop)。reason=dispatch_ttl SHALL 先做单写者检验:在记录的 worktree 探查近期文件改动与 git status/git diff;活动新鲜 SHALL 调用 hulane_watchdog(kind=dispatch, extend=true) 续期并继续等待,同一派发 SHALL 最多自动续期两次;悬死 SHALL 按既有单写者纪律检验后重派并告知「上次派发可能未死,worktree 可能有半成品」;超过续期上限 SHALL 停止自动重挂并向用户汇报。reason=ci_concluded/ci_ttl/watchdog_max_runtime SHALL 按既有 resume 纪律先以 gh run list 复核 run 事实,再续走 hulane_verify_pr_checks、Build Checker 派发或 checks_failed 退路;原守望任务迟到的通知一律同样先复核再行动。无标记的看护任务退出 SHALL 视为无操作。看护死亡(与被看护者同死,如整机重启)SHALL 由既有 SessionStart/UserPromptSubmit 提示层兜底;看护 SHALL NOT 自行重派子代理、SHALL NOT 代替守卫或状态机判定;等待消解后编排者可清理对应看护后台任务,漏清理的最坏后果为一次无操作唤醒。

#### Scenario: A 类标记走 on_wake
- WHEN 收到 reason=timer_dead 或 timer_overdue 标记
- THEN 编排者不询问用户,调用 on_wake(出示断点当前定时器 id)自动续跑;仍不足按返回命令重挂定时器,人工门禁照旧 stop

#### Scenario: C 类活动新鲜续期
- WHEN 收到 reason=dispatch_ttl 且 worktree 近期文件改动新鲜(子代理仍在写)
- THEN 编排者不重派,调用 hulane_watchdog(kind=dispatch, extend=true) 续期看护后结束回合

#### Scenario: C 类悬死重派带警示
- WHEN 收到 reason=dispatch_ttl 且 worktree 长时间无任何改动、完成通知未到达
- THEN 编排者先做单写者检验再重派,派发提示中告知上次派发可能未死、worktree 可能有半成品

#### Scenario: C 类续期上限人工升级
- WHEN 同一派发步骤已自动续期两次仍未返回
- THEN 编排者停止自动续期重挂,向用户汇报悬死事实,不再无人值守重派

#### Scenario: B 类先复核再续走
- WHEN 收到 reason=ci_concluded、ci_ttl 或 watchdog_max_runtime
- THEN 编排者先以 gh run list 复核 run 当前事实,再按 pr_checking/building 既有路径续走或退路,不凭标记直接流转

#### Scenario: 迟到守望通知幂等
- WHEN 挂起的 gh run watch 任务在会话已按看护标记续走之后才返回通知
- THEN 编排者对迟到通知同样先复核现状,已消解即无操作,不产生重复流转

#### Scenario: 消解后的标记与无标记退出均为无操作
- WHEN 标记到达时断点已收账或工单已流转,或看护任务无标记退出
- THEN 编排者复核后一句话结束回合,不做重派、不上定时器、不流转

#### Scenario: 看护不越权且自死有兜底
- WHEN 看护进程与被看护者同死(整机重启后重新进入会话)
- THEN 既有 SessionStart/UserPromptSubmit 断点提示注入自动续跑指令兜底;看护在任何情况下都未重派子代理或替代守卫判定
