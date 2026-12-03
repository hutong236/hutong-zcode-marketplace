# BUG-25 Proposal：工单终态后额度断点不收口

## What

工单进入终态（done / abandoned）后，额度续跑断点不再依赖定时器到点 + on_wake 终态分支
的迟到收口，改动三处：

1. **`hulane/scripts/lib/quota-resume-store.mjs`**：新增 `closeTerminalCheckpoint(root, id,
   { now })`——把该单断点写为 state=closed（dispatch.in_flight=false、ended_at 有值、
   其余字段原样保留），形状与 on_wake 终态分支一致；审计沿用 checkpoint_written
   （purpose=transition，键形与三个 mode 的写断点记录相同）。契约绝不抛错：断点文件
   缺失或已 closed 静默跳过（缺失连审计都不留）；损坏 JSON、IO 错误、工单号非法降级为
   一条 checkpoint_close_failed 审计。写入走 store 既有 atomicWrite（缩进 JSON）。
2. **`hulane/mcp/tools.mjs`**：`hulane_transition` 在 persist（状态转换完全落库）之后、
   返回之前，若结果状态是终态则调用上述收口函数。收口不进工具返回值（响应形状不变），
   只留旁路审计。before_dispatch / dispatch_done / on_wake 三模式、审计事件形状、
   钩子三态提示、守卫、schema 全部不动。
3. **`hulane/scripts/lib/quota-resume.mjs`**：`buildTimerCommand` 新增 checkpointFile
   入参，sleep 循环每轮顺带 `grep -q '"state": *"closed"' '<断点文件>'`——命中即置
   closed 旗标提前退出且不输出唤醒 payload；文件缺失或读不了时 grep 非零，照旧等满。
   纯 POSIX shell、无 jq 依赖，退出码恒为 0。`planTimer` 负责把本单断点文件路径传进来
   （before_dispatch 与 on_wake 两个调用点各传 args.id），payload 文本逐字不变。

测试：`test/quota-resume.test.mjs` 新增 7 条 BUG-25 用例（issue_closed→done 收口、
abandon 收口 + abandoned 自环幂等、非终态不动、无断点静默、损坏降级、收口函数幂等/
注入时刻、真实短定时器提前退出且无输出）；acceptance 4 的命令精确串与守卫自证夹具
随命令格式同步更新。

规格：`hulane-work-item-lifecycle` MODIFIED 两条——「派发断点与定时器」（终态收口 +
定时器自杀 + 先写断点 scenario 补 closed 例外，新增 3 个 scenario）与「额度暂停」
（SHALL NOT 提前退出补 closed 例外，2 个 scenario 逐字保留），需求仍 13 条；其余
三个能力 spec 逐字节不变。决策史归档 `openspec/changes/archive/BUG-25/`。

## Why

真实事故：2026-12-03 两张已完结工单收尾后，在役额度闹钟继续空跑到额度重置 + 2 分钟
宽限才退出、把会话无效唤醒一次，on_wake 终态分支才 noop 收口断点；编排者被迫提前
手工 on_wake + TaskStop 两个闹钟。每张已完结工单都多一次无效会话唤醒。

两个互补收口点，组合后才闭合：

- **① transition 侧收口**是主修复：状态机落终态事件的当下就把断点置 closed，任何
  时刻在役的定时器都有了统一的「已完结」信号源。
- **② 定时器自杀**是兜底：已在跑的定时器（进程模型决定无法被外部撤销，只能等它
  自己退出）每轮盯一下断点，发现 closed 就安静退出。没有 ① 时 ② 只对 on_wake
  迟到收口的场景有效；没有 ② 时 ① 收口后定时器仍要空跑到宽限结束。
