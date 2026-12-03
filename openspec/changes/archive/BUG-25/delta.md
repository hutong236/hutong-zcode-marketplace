# BUG-25 Delta：已批准 delta 全文快照

批准来源：Issue #36（Gate A 审批包：评论 7364147462，2026-12-03）。
capability：hulane-work-item-lifecycle，对
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的「派发断点与定时器」「额度暂停」
两条需求做 MODIFIED 替换。以下为该 delta 的逐字快照，主规格智能合并以此为准
（替换后的主规格这两条需求与下文对应块逐字一致）。

## MODIFIED Requirements

### Requirement: 派发断点与定时器

编排者 SHALL 在 Gate A 之后每次派发子代理之前（Coder、Tester 与 Reviewer 的同一轮并行派发、快车道合并验证员、Build Checker）调用 `hulane_quota_resume(mode=before_dispatch)`；额度充足时工具 SHALL 先写一条「派发进行中」断点（工单号、派发时的工单状态、子步骤、开始时间、nextResetTime），再返回一条后台定时器命令（等到 nextResetTime + 2 分钟宽限才退出，输出含工单号、子步骤与续跑指令），定时器 SHALL 由主会话编排者以后台 Bash 任务启动，子代理内 SHALL NOT 启动，同一定时器 SHALL 在同一额度窗口内跨多轮派发复用；定时器命令 SHALL 被既有纪律检查与特权守卫零误拒；派发正常结束后编排者 SHALL 调用 `hulane_quota_resume(mode=dispatch_done)` 把断点记为该子步骤已完成，除断点已收口为 closed（见下）外 SHALL NOT 让定时器在宽限期结束前退出；断点 SHALL 保留「派发进行中」标记直到 dispatch_done，供会话或 App 重启后识别被打断的派发并重新派发。工单终态（done / abandoned）后断点 SHALL 收口：`hulane_transition` 落 issue_closed 或 abandon 事件成功后，SHALL 顺带把该单断点写为 state=closed（dispatch.in_flight=false、ended_at 有值、其余字段原样保留），形状与 on_wake 终态分支一致；工单没有断点文件时 SHALL 静默跳过、SHALL NOT 阻断转换；收口失败（断点损坏、读写出错）SHALL 降级为一条 checkpoint_close_failed 审计，SHALL NOT 抛错、SHALL NOT 影响转换结果；断点已 closed 时重复收口 SHALL 是幂等空操作（不重写、不加审计）。定时器命令的等待循环 SHALL 每轮顺带检查该单断点是否已收口为 closed：已收口 SHALL 在下一轮检查内退出且 SHALL NOT 输出唤醒文本；纯 shell 实现、纯文本 grep，SHALL 不引入 jq 等新依赖。

#### Scenario: 先写断点再返回定时器
- WHEN 额度充足，即将派发 Coder 时调用 before_dispatch
- THEN 断点先落盘（state=armed、dispatch.in_flight=true、含 next_reset_ms），随后返回 timer_action=arm 与 timer_command，命令退出时刻为 nextResetTime + 2 分钟（该单断点在此之前已收口为 closed 时除外：定时器提前退出且不输出唤醒文本），输出文本含工单号、子步骤与续跑指令

#### Scenario: 定时器命令零误拒
- WHEN 把生成的 timer_command 交给 evaluateDisciplineBash 与 evaluateCommand
- THEN 两者都放行，命令里不含受保护操作字样

#### Scenario: 同窗口复用
- WHEN 同一额度窗口内再次调用 before_dispatch（含 Tester 与 Reviewer 同轮并行派发）
- THEN 后一次返回 timer_action=reuse、timer_id 不变、不返回新命令；换到下一个额度窗口才返回 arm

#### Scenario: 派发正常结束只更新断点
- WHEN 派发返回后调用 dispatch_done
- THEN dispatch.in_flight=false、ended_at 有值、state=idle，定时器命令与 pid 文件都不动

#### Scenario: 被打断的派发可识别
- WHEN 断点 dispatch.in_flight=true 时调用 on_wake
- THEN 返回 redispatch.step 等于该子步骤且 interrupted=true，编排者重新派发时告知「上次派发被打断，worktree 可能有半成品」

#### Scenario: 终态转换收口断点
- WHEN hulane_transition 落 issue_closed 或 abandon 事件成功且工单进入终态，该单存在未收口断点
- THEN 断点被写为 state=closed、dispatch.in_flight=false、ended_at 有值，定时器与子步骤等其余字段保留，审计新增 purpose=transition 的 checkpoint_written 记录；工单没有断点文件时不建任何文件、不留审计痕迹

#### Scenario: 收口失败不阻断转换
- WHEN 断点文件损坏或读写出错时执行终态转换
- THEN 转换照常完成、无抛错，审计新增一条 checkpoint_close_failed 记录，损坏文件原样保留；断点已 closed 时重复收口不重写文件、不加审计行

#### Scenario: 终态后定时器提前自杀
- WHEN 在役定时器的等待循环检查到该单断点已收口为 closed
- THEN 定时器在下一轮检查内退出、不输出唤醒文本；断点未收口时保持既有等待与到点唤醒行为不变

### Requirement: 额度暂停

当 5 小时窗口剩余百分比 ≤ 阈值（默认 10，读取控制目录下的 quota-resume 配置，缺省即 10）时，`before_dispatch` SHALL 返回 decision=pause：编排者不派发长任务，工具把断点写成 state=paused（含 nextResetTime），定时器保留，编排者向用户说明预计恢复时间后结束回合；定时器 SHALL NOT 在 nextResetTime + 宽限之前退出（该单断点已被终态转换收口为 closed 时除外：定时器随即提前退出且不输出唤醒文本）。

#### Scenario: 剩余低于阈值暂停
- WHEN 5 小时窗口已用 93%（剩余 7% ≤ 10%）时调用 before_dispatch
- THEN decision=pause，断点 state=paused 且含 nextResetTime，编排者不派发

#### Scenario: 阈值可配
- WHEN 配置 threshold_pct=25 且剩余 20%，或配置文件缺失且剩余 11%
- THEN 前者 pause，后者 proceed
