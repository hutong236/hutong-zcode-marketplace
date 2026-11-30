# REQ-17 Delta：已批准 delta 全文快照

批准来源：Issue #23 评论 7182560989，2026-11-26 人工通道 /hulane_approve。
capability：hulane-work-item-lifecycle，追加进
`openspec/specs/hulane-work-item-lifecycle/spec.md` 的 `## Requirements` 末尾。
以下为该 delta 的逐字快照，主规格智能合并以此为准。

## ADDED Requirements

### Requirement: 额度预检与读密钥可见提示

hulane SHALL 提供编排者专用的 MCP 工具 `hulane_quota_resume`：仅当调用方声明的会话模型是 BigModel coding plan 的 GLM（provider 标识同时含 `bigmodel` 与 `coding-plan` 两段、modelId 以 `GLM` 开头）时启用；启用时每次调用 SHALL 先从 ZCode 配置 `provider["builtin:bigmodel-coding-plan"].options.apiKey` 读取密钥一次，把读密钥提示作为结果的第一个字段，并追加一条不含密钥的审计记录，然后才以 `Authorization: Bearer` 调用额度接口并解析 5 小时窗口（`unit=3,number=5`）与每周窗口（`unit=6,number=1`）的已用百分比与 `nextResetTime`；密钥 SHALL NOT 出现在工具结果、断点、审计、钩子输出、进程输出与错误信息中；会话模型不匹配或无法判定时 SHALL 返回 enabled=false，不读密钥、不调接口、不返回定时器命令，流水线照常派发。

#### Scenario: GLM 会话派发前查询
- WHEN 会话模型为 BigModel coding plan 的 GLM，以 mode=before_dispatch 调用 hulane_quota_resume
- THEN 结果第一个字段 notice 是读密钥提示，quota 含 5 小时与每周窗口的已用百分比及 nextResetTime，审计新增一条 key_read 记录

#### Scenario: 非 GLM 或判定不了不启用
- WHEN 会话模型声明为 builtin:bigmodel-start-plan、builtin:zai-coding-plan、builtin:bigmodel 按量、非 GLM 模型，或未声明
- THEN enabled=false（reason=model_mismatch 或 model_unknown），不读密钥、不调接口、不返回定时器命令，decision=proceed

#### Scenario: 密钥不外泄
- WHEN 任意 mode 调用成功或失败
- THEN 工具结果、断点文件、审计文件、钩子输出、抛出的错误信息里都找不到密钥字符串

### Requirement: 派发断点与定时器

编排者 SHALL 在 Gate A 之后每次派发子代理之前（Coder、Tester 与 Reviewer 的同一轮并行派发、快车道合并验证员、Build Checker）调用 `hulane_quota_resume(mode=before_dispatch)`；额度充足时工具 SHALL 先写一条「派发进行中」断点（工单号、派发时的工单状态、子步骤、开始时间、nextResetTime），再返回一条后台定时器命令（等到 nextResetTime + 2 分钟宽限才退出，输出含工单号、子步骤与续跑指令），定时器 SHALL 由主会话编排者以后台 Bash 任务启动，子代理内 SHALL NOT 启动，同一定时器 SHALL 在同一额度窗口内跨多轮派发复用；定时器命令 SHALL 被既有纪律检查与特权守卫零误拒；派发正常结束后编排者 SHALL 调用 `hulane_quota_resume(mode=dispatch_done)` 把断点记为该子步骤已完成，SHALL NOT 让定时器在宽限期结束前退出；断点 SHALL 保留「派发进行中」标记直到 dispatch_done，供会话或 App 重启后识别被打断的派发并重新派发。

#### Scenario: 先写断点再返回定时器
- WHEN 额度充足，即将派发 Coder 时调用 before_dispatch
- THEN 断点先落盘（state=armed、dispatch.in_flight=true、含 next_reset_ms），随后返回 timer_action=arm 与 timer_command，命令退出时刻等于 nextResetTime + 2 分钟，输出文本含工单号、子步骤与续跑指令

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

### Requirement: 额度暂停

当 5 小时窗口剩余百分比 ≤ 阈值（默认 10，读取控制目录下的 quota-resume 配置，缺省即 10）时，`before_dispatch` SHALL 返回 decision=pause：编排者不派发长任务，工具把断点写成 state=paused（含 nextResetTime），定时器保留，编排者向用户说明预计恢复时间后结束回合；定时器 SHALL NOT 在 nextResetTime + 宽限之前退出。

#### Scenario: 剩余低于阈值暂停
- WHEN 5 小时窗口已用 93%（剩余 7% ≤ 10%）时调用 before_dispatch
- THEN decision=pause，断点 state=paused 且含 nextResetTime，编排者不派发

#### Scenario: 阈值可配
- WHEN 配置 threshold_pct=25 且剩余 20%，或配置文件缺失且剩余 11%
- THEN 前者 pause，后者 proceed

### Requirement: 定时唤醒与自动续跑

定时器退出把会话唤醒后，编排者 SHALL 调用 `hulane_quota_resume(mode=on_wake)`（续跑前再查一次额度），SHALL NOT 向用户追问是否继续：额度足够时按 `/hulane_resume` 语义续跑（`hulane_status` 刷新 + `hulane_validate`，再按状态只走下一步），仍不足时按返回的命令重新上定时器，断点无在办事项或工单已终态时返回 noop，人工门禁状态返回 stop；自动续跑 SHALL NOT 改变任何人工门禁：waiting_approval、waiting_human_merge、需要交付的 waiting_tag_confirm 与 blocked 照旧停下等人，`/hulane_resume` SHALL 保留为人工兜底。

#### Scenario: 到点额度已恢复
- WHEN 定时器到点退出，on_wake 查得剩余 > 阈值
- THEN decision=resume，编排者自动续跑，全程无需人工输入

#### Scenario: 到点仍不足
- WHEN on_wake 查得剩余 ≤ 阈值
- THEN decision=pause 并返回新的 timer_command，编排者不派发

#### Scenario: 无事可做
- WHEN 断点 state=idle，或工单已是 done/abandoned，或 timer_id 已被更新的定时器取代
- THEN 返回 noop 或 stale，编排者一句话结束回合

#### Scenario: 人工门禁不变
- WHEN 续跑时工单处于 waiting_human_merge、waiting_approval、blocked，或 delivery_required=true 的 waiting_tag_confirm
- THEN 返回 stop 并点名该门禁，编排者不执行任何合并、打标签或关单流转

### Requirement: 重启兜底与防撞车

`UserPromptSubmit` 与 `SessionStart` 钩子 SHALL 只读扫描断点：发现「未续跑，且定时器进程已不在或已过 nextResetTime + 宽限」的额度暂停或派发进行中断点时，SHALL 注入自动续跑提示（工单号、子步骤、timer_id）；定时器仍在役或已被接手（锁租约有效）时，SHALL 改为提示「该单已由定时器接手 / 正在续跑，请勿手动续跑」；钩子 SHALL NOT 读密钥、SHALL NOT 调额度接口、SHALL NOT 联网，自身出错时 SHALL 静默放行、SHALL NOT 拦截用户输入；锁 SHALL 以「最近一次为本单上定时器的 timer_id + 租约」实现并记录在断点里，租约有效期内持有者以外的调用 SHALL 被拒绝并返回持有信息，同一 timer_id 重复调用 SHALL 幂等。

#### Scenario: 到期或定时器丢失时注入续跑
- WHEN 用户进入会话或发送消息，存在 state=paused 的断点且（now ≥ nextResetTime + 2 分钟或定时器进程已不在）且未续跑
- THEN 钩子注入含工单号、子步骤与 timer_id 的自动续跑提示

#### Scenario: 无断点零副作用
- WHEN 控制目录下没有额度暂停或派发进行中的断点
- THEN 两个钩子都不读密钥、不调接口，UserPromptSubmit 不输出任何上下文

#### Scenario: 定时器在役或已接手
- WHEN 断点未到点且定时器进程存活，或断点已被某编排者接手且租约有效
- THEN 钩子只提示「已由定时器接手，将于某时刻自动续跑」或「正在续跑」，不给续跑指令

#### Scenario: 防撞车
- WHEN 租约有效期内，另一个编排者以不同的 timer_id 对同一工单调用 before_dispatch 或 on_wake
- THEN 返回 decision=locked 与 held_since / lease_until，断点不被改写

#### Scenario: 钩子出错不拦人
- WHEN 钩子读取断点时抛异常
- THEN 退出码 0、输出里没有 decision=block

### Requirement: 接口降级与审计

额度接口超时、报错或密钥缺失时，`hulane_quota_resume` SHALL NOT 抛错也 SHALL NOT 阻断流水线：返回 decision=proceed 并用 degraded 标明原因，nextResetTime 优先回退到当天 ZCode 日志里最近一条 1308 记录（`event=model.request.failed`，`context.statusMessage` 含「已达到 5 小时的使用上限」与重置时间），仍不可得时不上定时器；每次读密钥、查额度、上定时器、写断点、锁的获取与拒绝 SHALL 各记一条审计（append-only，不含密钥）。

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
