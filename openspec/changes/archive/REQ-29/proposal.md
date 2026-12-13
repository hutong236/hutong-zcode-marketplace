# REQ-29 Proposal：等待态统一看护（watchdog）——定时器死亡 / CI 守望挂起 / 派发悬死

## What

流水线三类后台任务卡死统一修复（业主确认三类全修）：额度定时器死亡（A 类）、
CI 守望挂起（B 类）、子代理派发悬死（C 类）。共同根因：编排者结束 turn 后完全
依赖唤醒源续命，唤醒源死亡或悬死后静默等待期零探测——现有恢复面
（SessionStart `context.mjs`、UserPromptSubmit `quota-prompt.mjs` 的
`quotaResumeHint` 注入）都是被动的，只在用户新开会话或发消息时才跑。

实现清单（Planner 方案，Gate A 已批）：

1. **`hulane/scripts/lib/watchdog.mjs`**（新，核心库，依赖全注入）：配置归一复用
   `quota-resume-store.mjs` 的 `readConfig`（追加 `watchdog` 子对象：
   `enabled`/`dispatch_ttl_minutes=45`/`ci_ttl_minutes=120`/`ci_poll_seconds=60`
   （下限 30）/`max_runtime_minutes=240`/`quota_overdue_margin_minutes=5`，缺失、
   损坏、非法类型逐键回默认，导出 `WATCHDOG_DEFAULT_CONFIG`）；描述文件
   `quota-resume/watchdogs/<ITEM>.json`（原子写，`watchdog_id` 非己即静默退出的
   取代语义，脚本启动写自己 pid）；`planWatchdog` 上挂规划（quota_pause 要求
   断点 paused 未续跑；dispatch 要求 armed+in_flight；ci 要求 pr_checking/building
   +run id；命令先过 `evaluateCommand`+`evaluateDisciplineBash` 双自检，被拒降级
   `none`+`watchdog_command_rejected`）；纯条件判定 `evaluateWatchdogConditions`
   （优先级 A>C>B 首个命中即退；A 类 `timer_dead`=paused+定时器 PID 死亡、
   `timer_overdue`=过 next_reset+宽限+余量且不要求定时器存在——覆盖
   timer_command_rejected 降级路径，未过点不触发；C 类 `dispatch_ttl`=armed+
   in_flight+超截止，paused 残留 in_flight 不触发；B 类 `ci_concluded`=带单次
   超时的 gh run view 探得 completed，gh 失败只容忍计数，`ci_ttl`/
   `watchdog_max_runtime` 兜底）；标记 `HULANE_WATCHDOG` 前缀+六种 reason+醒后
   指令；`runWatchdog` 循环（取代→静默退出 / 触发→打印标记退出码 0 / 消解→
   静默退出）；审计 `watchdog_armed`/`watchdog_fired`/`watchdog_exit`，无密钥。
   导入面纪律：只 import store/state 模块与守卫自检，禁止 import
   `quota-resume.mjs`，不读密钥、不调额度接口。
2. **`hulane/scripts/hulane-watchdog.mjs`**（新，薄 CLI）：argv 解析
   （--cwd/--item/--kind/--id/--deadline/--ci-run/--ci-repo/--poll-seconds）→
   `runWatchdog`；启动参数错误输出 `HULANE_WATCHDOG reason=start_failed …` 并
   退出码 1；`HULANE_WATCHDOG_GH_BIN` 替换 gh 二进制（仅测试注入）。
3. **`hulane/scripts/lib/quota-resume-store.mjs`**：`readConfig` 追加归一化
   `watchdog` 子对象+导出 `WATCHDOG_DEFAULT_CONFIG`；既有三键行为零变化。
4. **`hulane/mcp/tools.mjs`**：注册 `hulane_watchdog`（id 必填、kind ∈
   {quota_pause,dispatch,ci}、ci_run_id、ci_repository、extend），`callTool`
   分支调 `planWatchdog`，pluginRoot 用 `context.pluginRoot`（server.mjs 已传，
   同 hulane_initialize 先例）；hooks/ 零改动。
5. **`hulane/skills/hulane-development/SKILL.md`**：新增「Hulane watchdog
   （等待态看护）」节——上挂时机表（结束 turn 进入被动等待前：额度暂停→
   quota_pause；派发后→dispatch；启动守望后→ci 带 run id）、醒后动作表
   （先复核事实；timer_*→不问用户直接 on_wake；dispatch_ttl→find -mmin+git
   status/diff 双证据探查，新鲜则 extend 续期（同一派发最多 2 次自动续期，
   超限人工升级），悬死则单写者检验后重派并告知「上次派发可能未死，可能有
   半成品」；ci_*→先 gh run list 复核再续走；迟到通知一律先复核；无标记退出=
   无操作；消解后顺手 kill 看护任务）、能力边界（看护同死由钩子层兜底；看护
   不重派不替代守卫）；第 9/13 步与派发流程处加交叉引用句。
6. **`hulane/commands/hulane_resume.md`**：pr_checking/building 重挂守望处
   补一句——同轮调用 `hulane_watchdog(kind=ci)` 上看护。
7. **`hulane/README.md`**：看护段（三类场景/标记词汇表/config 新键与默认值/
   watchdogs 文件/审计事件/HULANE_WATCHDOG_GH_BIN 仅测试用/能力边界）。
8. **`test/watchdog.test.mjs`**（新）：单元（配置缺省回默认、planWatchdog 三
   kind 前置/arm/reuse/none/extend、命令双自检零误拒+被拒降级、条件判定全分支
   含 timer_overdue 未过点不触发、paused 残留 in_flight 不触发、gh 失败只计数、
   标记拼装）+ 集成（spawn 薄 CLI，poll-seconds=1：死 PID 触发 timer_dead、
   dispatch 超时触发/收账静默、假 gh 触发 ci_concluded 带 conclusion、假 gh
   持续失败静默+极小 max_runtime 触发、取代静默退出）。
9. **规格**：决策历史落 `openspec/changes/archive/REQ-29/`；delta→主规格智能
   合并：`hulane-work-item-lifecycle` 追加两个 ADDED Requirement（需求 14→16）；
   `test/specs.test.mjs` 钉扎随动（本仓 dogfood 惯例，BUG-28 刚做过同款）。

## Why

编排者结束 turn 后完全依赖三类唤醒源续命（定时器 echo / 守望任务通知 / 派发
完成通知）；唤醒源死亡或悬死后静默等待期零探测——现有恢复面（SessionStart、
UserPromptSubmit 的 quotaResumeHint 注入）都是被动的，只在用户新开会话或发消息
时才跑。额度定时器进程死亡（机器重启或被杀）、`gh run watch` 挂起而 run 已在
GitHub 侧结束、子代理派发完成通知悬死，三类场景下流水线无限期停滞。

两项口径澄清（Planner 已核实源码）：`planTimer` 的 reuse 条件含
`isTimerAlive`，paused+死定时器在下次 before_dispatch 确实重挂——缺口在静默期
无入口调用它，看护补的正是这个入口；`dispatch_done` 不带 session_model 的
`enabled=false`/`model_unknown` 只是信封回显，断点收账照常，不是 bug，本单不动。

## Scope 裁决（Gate A 三项，采纳 Planner 建议）

1. `/hulane_release` 批量发版的 tag watch 悬死不入本单——工单域内
   （pr_checking/building）圈定，release 人工发起人在场；如需覆盖另开小单。
2. C 类续期上限 2 次为 SKILL 常量，不进 config——免配置面膨胀。
3. 标记命名 `HULANE_WATCHDOG` 与既有 `HULANE_QUOTA_TIMER` 并列，无冲突。

主规格：`hulane-work-item-lifecycle` ADDED 两个需求（看护任务与唤醒标记 9
Scenario；看护唤醒处置与单写者保护 8 Scenario，合计 17 个 Scenario），其余
三个能力不动。
