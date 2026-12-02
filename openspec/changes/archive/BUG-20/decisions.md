# BUG-20 Decisions：关键取舍记录

工单:BUG-20(额度续跑钩子提示区分「额度暂停」与「派发进行中」)。
批准来源:Issue #29 正文六条验收标准 + 用户裁决原文(2026-12-03,见 ⑥)+ Gate A 预授权
(2026-12-03 开单同轮 auto_intake,审批包 = Issue #29 评论 7351941738,见 ⑦)。
①–⑦ 为批准时已裁决事项(编排者按已批准方案派发,非阻塞),实现按此执行,不再自行取舍;
⑧ 为实现期澄清,不是批准时裁决。

## ① 分支①按断点状态分流

- 「定时器在役」对两种断点含义相反:paused 是额度不足、确实在等定时器到点续跑;
  in_flight 是子代理正在正常跑,定时器只是到点闹钟(BUG-19 的定位)。给同一句
  「已由定时器接手」会让编排者把正常跑着的派发当成卡死(REQ-3 事故)。
- state=paused:保留现有句子,只把时刻换成北京时间。
- 其余在办断点(dispatch.in_flight=true):改说「派发进行中;定时器只是到点闹钟,
  不接管也不打断当前流程,请勿重复派发」,不得出现「已由定时器接手」。

## ② 分支②③逐字不变

- 分支②(resumed_at 有值 → 「正在续跑，请勿手动续跑。」)与分支③(定时器不在或已过点
  未续跑 → 注入含工单号、子步骤、timer_id 的续跑提示)一个字不改。

## ③ 时刻统一北京时间,formatBeijing 单一来源

- 输出 `YYYY-MM-DD HH:mm:ss +08:00`;不再输出 UTC ISO(`20:46:32Z` 实为次日 04:46)。
- 做法:把 `quota-resume.mjs` 里现有的本地 `formatBeijing` 原样搬到 store 模块并
  `export`,`quota-resume.mjs` 改为 `import` 并删除本地副本;定时器 payload 的文本必须
  逐字不变(现有 payload 断言不改就能过)。

## ④ 测试口径

- acceptance 17 拆成三条独立用例(paused / in_flight / resumed),沿用同一套夹具;
  新增一条北京时间用例,并断言 `formatBeijing(1796244392000) === "2026-12-03 04:46:32 +08:00"`。
- 变异敏感:分流条件对调、`formatBeijing` 换回 `toISOString()` 都必须有用例失败。
- 其余用例(定时器 payload 文本、acceptance 15/16/19、enabled=false、hooks.json 接线)不改。

## ⑤ 范围红线

- 不动 `hulane/skills/` 下的 SKILL.md、`hulane/hooks/*`、`hulane/mcp/*`、
  `state-machine.mjs`、schema、guard、`CHANGELOG.md`、`package.json` / `plugin.json` 版本号。
- 不 commit、不 push、不建 PR,由编排者负责。

## ⑥ 用户裁决原文

「都开」(2026-12-03)——答复编排者复盘建议:「两处都值得开单，都是 small / low：1. 钩子文案：暂停态保留现话术；派发进行中改为『派发进行中，定时器只是到点闹钟』，时间改北京时间。2. 纪律守卫：合并提交时跳过对既有行的误拦。」

- 「都开」= 两处各开一张工单。本单(BUG-20)只承接第 1 项钩子文案;第 2 项纪律守卫
  是另一张工单,不在本单范围内。
- 落到本单的三点:暂停态保留现话术、派发进行中改说「派发进行中,定时器只是到点
  闹钟」(见 ①);时间改北京时间(见 ③)。

## ⑦ Gate A 预授权

- 2026-12-03 开单同轮 auto_intake(actor=orchestrator),审批包 = Issue #29 评论
  7351941738。

## ⑧ 实现期澄清(非批准时裁决)

- paused 先判(原列在 ①):由已批准 delta「按 state 分流(state=paused 的断点 SHALL 提示
  已由定时器接手)」直接推出,审批包与 Issue 正文都按 state 分流说话,未单列这个角落。
  这个角落真实存在——唤醒后额度仍不足而重新暂停的断点带着旧的 in_flight 标记
  (on_wake 的 paused 沿用原 dispatch 块)。Coder#1 补了一条用例钉住:
  state=paused 且 in_flight=true → 已由定时器接手。
