# BUG-19 Decisions：关键取舍记录

工单:BUG-19(定时器去锁化——派发路径不再被自家定时器阻塞,降级为纯闹钟)。
批准来源:Issue #27 正文八条验收标准 + 用户裁决原文(2026-12-02,见 ⑥)。
以下为批准时已裁决事项(编排者按已批准方案派发,非阻塞),实现按此执行,不再自行取舍。

## ① 派发路径全面去锁(方向定案)

- 锁语义与纯闹钟定位冲突:定时器只该睡到重置+宽限、退出唤醒会话,不该对派发路径
  有关断权。凭证线程化依赖模型自觉,零兜底——REQ-1 实证 70 分钟白等(Coder 10:09
  跑完、记账续租到 10:39,重派被自家定时器拒成 locked 两次)。
- 防撞车降级为「钩子提示 + SKILL 单写者规则」软约束:REQ-17 裁决⑲(钩子自愈)与
  ㉑(单写者规则)背书,用户明确接受。
- 同窗口内下一次 before_dispatch 无需凭证——同窗口存活定时器自动 reuse(planTimer
  的 reuse 判定本来就不看凭证,锁是唯一挡路的东西)。

## ② on_wake 保留 timer 匹配 → stale

- 唤醒 payload 里印着 timer id,不存在「丢了凭证」的问题;校验继续给出确定答案:
  被取代的旧定时器唤醒返回 stale,当前定时器唤醒照常续跑。
- 入口校验随之收窄:仅 on_wake 必带 timer(timerless 断点例外保留);
  before_dispatch / dispatch_done 的 timer 降级为可选携带(带了只验格式,
  不参与任何决策)。

## ③ dispatch_done timer 可选

- 记账不验凭证:派发返回后的记账照常把断点记为 idle,不带 timer 不报错、不拒绝。
- 原实现记账还会续租 30 分钟,正是 REQ-1 事故的直接推手;去锁后记账只写
  state=idle / in_flight=false / ended_at / session_hint。

## ④ 写后回读校验随锁移除

- persistCheckpoint 的写后回读核对手持者,其并发防护价值由 planTimer 的
  isTimerAlive 复用(凭证无关)+ on_wake stale 兜底接住;随锁一并移除,
  不加替代机制。

## ⑤ session_hint 保留为断点顶层诊断字段

- 从 lock 块挪到断点顶层,arm / pause / resume / 记账 / 收尾时尽力记录,不参与判定。
- normalizeCheckpoint 对旧文件遗留的 lock 块容忍读入:resumed_at / session_hint
  若还在旧 lock 里则迁移到顶层(保证「已续跑」提示不丢),其余字段丢弃、不再输出。

## ⑥ 用户裁决原文

「我要求启动定时器不能影响现在运行的流程,只有当到重置时间,定时器才会触发」
(2026-12-02)。
