# BUG-20 Proposal：额度续跑钩子提示区分「额度暂停」与「派发进行中」

## What

钩子摘要 `quotaResumeHint` 的分支①（定时器进程存活且未到点）不再把两种断点当成一回事，
改动四处：

1. **`hulane/scripts/lib/quota-resume-store.mjs`**：分支①按断点状态分流——`state=paused`
   保留「已由定时器接手…请勿手动续跑」；派发进行中（`dispatch.in_flight=true`）改为
   「派发进行中；定时器只是到点闹钟（时刻），不接管也不打断当前流程，请勿重复派发」，
   不再声称已由定时器接手。分支②③逐字不变。本地 `formatBeijing`（北京时间）从工具
   模块原样搬来并 `export`，在役提示的时刻不再输出 UTC ISO；随之失去调用方的
   `formatTime`（UTC ISO）删除。函数头的三态说明同步改写。
2. **`hulane/scripts/lib/quota-resume.mjs`**：`formatBeijing` 改为 `import` 自 store 模块，
   删除本地副本；定时器 payload 文本逐字不变。
3. **`hulane/README.md`**：额度续跑一节里描述钩子提示的那一句同步为分流后的说法与
   北京时间。
4. **测试**：`test/quota-resume.test.mjs` 把 acceptance 17 拆成 paused / in_flight /
   resumed 三条独立用例，新增北京时间用例；`test/specs.test.mjs` 记账（归档清单、
   delta 分组、主规格落位的 9 个 scenario）。

规格：`hulane-work-item-lifecycle` MODIFIED 一条（「重启兜底与防撞车」），需求仍 13 条；
其余三个能力 spec 逐字节不变。决策史归档 `openspec/changes/archive/BUG-20/`。

## Why

真实事故：2026-12-03 00:06 / 00:07 / 00:09（hulane-opencode 仓库 REQ-3）。coder#1 正常
在跑、额度剩 97%，分支①却把 `state=armed`（`dispatch.in_flight=true`）与 `state=paused`
当成一回事，每条用户消息都被注入「已由定时器接手…请勿手动续跑」；编排者据此把
「等定时器唤醒」当成解卡选项报给用户。定时器在派发进行中的断点上只是到点闹钟
（BUG-19 的定位），不接管也不打断流程，提示却声称已接手。

另外，提示里的时刻是 UTC ISO（`2026-12-02T20:46:32.000Z`），实际是北京时间 04:46，
对用户和模型都易误读。

主规格：`hulane-work-item-lifecycle` MODIFIED「重启兜底与防撞车」——正文改为按断点
状态提示并补北京时间口径；原「定时器在役或已续跑」一个 scenario 拆成「额度暂停且
定时器在役」「派发进行中且定时器在役」「已续跑」三个，其余 6 个 scenario 逐字不变。
