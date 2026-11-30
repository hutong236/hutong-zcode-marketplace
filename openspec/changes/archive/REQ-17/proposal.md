# REQ-17 Proposal：GLM 套餐额度耗尽后的自动续跑——派发前额度预检与后台定时器唤醒

## What

BigModel coding plan 的 GLM 5 小时额度用完后，额度一恢复工单自动接着跑，不需要人敲
`/hulane_resume`（前提是 ZCode App 开着）。改动融进现有流水线，落点三处：

1. **新增 1 个 MCP 工具 `hulane_quota_resume`**（目录 15→16 个），三种 mode：
   - `before_dispatch`：Gate A 之后每次派发子代理之前（Coder、Tester 与 Reviewer 的
     同一轮、快车道合并验证员、Build Checker）查一次额度。额度充足就先写「派发进行中」
     断点、再返回一条后台定时器命令；剩余 ≤ 阈值就暂停并同样保留定时器。
   - `dispatch_done`：派发返回后把断点记为该子步骤已完成，定时器与 pid 文件不动。
   - `on_wake`：定时器退出唤醒会话后再查一次额度，足够就续跑，仍不足就重新上定时器。
2. **新增 `UserPromptSubmit` 钩子入口 `hooks/quota-prompt.mjs`**（钩子事件 3→4），并在
   既有 `SessionStart` 上下文钩子里追加同一段提示。两者只读扫描断点：定时器已不在或
   已过重置时刻加宽限、且还没续跑的工单，提示编排者调用 on_wake——App 退出后通知
   全部丢失，这一层是兜底。
3. **SKILL.md 新增一节编排规则**「GLM quota pre-check and timer resume」与 4 处步骤指针
   （第 4/5/6/13 步）；`/hulane_resume` 保留为人工兜底。

断点、锁、审计是控制目录 `quota-resume/` 下的旁路文件：不改状态机、不改 schema、不改守卫。
密钥只在 MCP 进程内存里存在一次调用的时长；读密钥当场提示（结果第一个字段）并记一条审计。

已拍板的约束：只管 BigModel coding plan 的 GLM；融进流水线自动触发；读密钥必须当场提示；
ZCode App 必须开。不做 ZCode 定时自动化（Cron），不做 ZCode 外部后台进程。

## Why

真实样本：2026-11-25 01:54 与 2026-11-26 00:03 两次额度都在 `hulane-coder` 子代理内耗尽。
额度耗尽的表现是主回合首次报错即停（provider 码 1308），模型随即不可用，hulane 的 `Stop`
钩子在失败路径不触发——事后拦不住，所以定时器和断点必须在派活之前就上好。11-25 那次额度
02:42 重置，13:02 才人工接上，中间十个多小时是纯等待。

为什么用后台 Bash 定时器：后台任务退出当秒唤醒会话；正在运行的后台任务阻止会话被
`idle_timeout` 卸载；主会话的后台任务又没有最长时限——一个睡到「重置时刻 + 宽限」的
until 循环就够，不需要 Cron 或外部进程。唤醒通知走 `background_task` 入口、不经过
`UserPromptSubmit` 钩子，所以续跑指令必须写在定时器任务的输出文本里。

主规格：`hulane-work-item-lifecycle` ADDED 六个需求（额度预检与读密钥可见提示、派发断点与
定时器、额度暂停、定时唤醒与自动续跑、重启兜底与防撞车、接口降级与审计），其余三个能力不动。
