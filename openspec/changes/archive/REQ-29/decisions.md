# REQ-29 Decisions：关键取舍记录

工单:REQ-29(等待态统一看护 watchdog——定时器死亡/CI 守望挂起/派发悬死三类
卡死的检测与自愈)。批准来源:Issue #47 评论 issuecomment-7668471011
(2026-12-13 Gate A 审批包,业主指令「我我需要修复是流水线的后台任务卡死
的问题」+ AskUserQuestion 确认三类全修)。以下为批准时已裁决事项(编排者按
已批准方案派发,非阻塞),实现按此执行,不再自行取舍。

## 六项边界裁决

### ① B 类采用 hybrid:保留裸 gh run watch 主通道,看护只做结论探测 + TTL 兜底

- 主通道(后台 `gh run watch`)不动;看护以带单次调用超时(约 20s)的
  `gh run view <id> --json status,conclusion` 周期探测结论,超时按
  `ci_ttl_minutes` 兜底。
- 全部失效模式的退化面:run 未结束而看护误报 → 一次幂等多余唤醒,醒后
  `gh run list` 复核即无操作;gh 连续失败 → 只容忍计数,由 ci_ttl/
  watchdog_max_runtime 兜底;看护整体失效 → 退回人工 resume。与 BUG-19
  「定时器是纯闹钟」哲学一致:检测器只负责唤醒,不做判定、不接管流程。

### ② 看护自身同死接受钩子层兜底,不加新层

- 看护与被看护者同死(整机重启后重新进入会话)由既有 SessionStart/
  UserPromptSubmit 断点提示注入兜底——本单不为「看护的看护」新增任何层级;
  漏清理的最坏后果为一次无操作唤醒。

### ③ C 类探查留编排者侧,脚本只做纯 TTL/死亡检测

- 看护脚本对 dispatch 只判定「断点 armed+in_flight+超 TTL」并输出标记;
  worktree 活动探查(find -mmin + git status/git diff 双证据)、续期决策
  (extend)与单写者检验后重派全部留在编排者侧(SKILL 醒后动作表),插件
  进程不接触 worktree。

### ④ 全复用 quota-resume 旁路体系

- 配置走同一份 `quota-resume/config.json`(追加 watchdog 子对象,缺失、
  损坏、非法类型逐键回默认);描述文件 `quota-resume/watchdogs/<ITEM>.json`
  原子写(同 atomicWrite 风格);审计沿用 audit.jsonl(watchdog_armed/
  watchdog_fired/watchdog_exit,无密钥);探活口径复用 isTimerAlive
  (kill(pid,0),EPERM 算存活)。

### ⑤ 宿主层边界诚实圈定

- 插件只做「检测 + 唤醒 + 安全重派纪律(以 SKILL 措辞交付)」;看护
  SHALL NOT 自行重派子代理、SHALL NOT 代替守卫或状态机判定、不读密钥、
  不调额度接口、不写 state.json 与断点文件。

### ⑥ 导入面纪律(看护核心库)

- `watchdog.mjs` 只 import quota-resume-store/state-store/state-machine 与
  守卫自检所需模块(guard.mjs 的 evaluateCommand、discipline.mjs 的
  evaluateDisciplineBash);禁止 import quota-resume.mjs(那是读密钥调
  额度接口的路径);唯一的子进程调用是 ci kind 的 gh 探测(可经
  HULANE_WATCHDOG_GH_BIN 注入,仅测试)。

## scope 三项裁决(采纳 Planner 建议)

1. `/hulane_release` 批量发版路径的 tag watch 不入本单——工单域内
   (pr_checking/building)圈定,release 人工发起人在场;如需覆盖另开小单。
2. C 类续期上限 2 次为 SKILL 常量,不进 config——免配置面膨胀。
3. 标记命名 `HULANE_WATCHDOG` 与既有 `HULANE_QUOTA_TIMER` 并列,无冲突。

## 两项口径澄清(Planner 已核实源码,非本单改动)

- `planTimer` 的 reuse 条件含 `isTimerAlive`,paused+死定时器在下次
  before_dispatch 确实重挂——缺口在静默期无入口调用它,看护补的正是这个入口
  (timer_dead 触发 → on_wake → 重挂)。
- `dispatch_done` 不带 session_model 的 `enabled=false`/`model_unknown` 只是
  信封回显,断点收账照常,不是 bug,本单不动。

## 取代语义与竞态说明(实现细节定案)

- planWatchdog arm 只铸 id 生成命令、不落描述文件;看护脚本启动写自己 pid
  ——「描述文件 pid 存活」永远对应真实进程;arm 后命令从未启动时下次调用
  重新 arm,幂等安全。
- reuse 要求:同 kind、pid 存活、截止未到;extend=true 一律跳过 reuse(续期
  必须以新截止换新 id,旧看护下一轮读到 id 非己即静默退出,无重复唤醒)。
- 双开关:config.json 顶层 `enabled` 是整个额度续跑体系(工具+钩子)的总
  开关,`watchdog.enabled` 是看护自己的开关;两者任一为 false 都不上挂。
- 全局 max_runtime_minutes 兜底对所有 kind 生效,但 kind 特定触发优先
  (首个命中即退);默认 240 分钟允许小数,便于测试以极小值验证兜底。
