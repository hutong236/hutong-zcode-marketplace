# BUG-25 Decisions：关键取舍记录

工单:BUG-25(工单终态后额度断点不收口,在役定时器空跑到额度重置 + 2 分钟宽限才由
on_wake 终态分支 noop 收口,每张已完结工单多一次无效会话唤醒)。
批准来源:Issue #36 评论 7364147462(Gate A 审批包,2026-12-03)。
派单方案给了两步(① transition 侧收口必做;② 定时器命令自杀,组合由编码实测决定);
①② 组合实施,理由见 ①。

## ① ①② 组合实施(方向定案)

- **① transition 侧收口是主修复**:状态机落终态事件(issue_closed / abandon)的当下
  就把断点置 closed,给所有在役定时器一个统一的「已完结」信号源。
- **② 定时器自杀是兜底**:定时器是后台 sh 进程,模型无法外部撤销,只能让它自己退出;
  sleep 循环每轮盯断点,发现 closed 就安静退出。没有 ②,① 收口后定时器仍要空跑到
  宽限结束才退出(输出 payload 又是一次无效唤醒);没有 ①,② 只覆盖 on_wake 迟到
  收口的旧场景。两步各有对方覆盖不到的窗口,组合才闭合。

## ② 收口函数落点在 store 模块,不经 quota-resume.mjs

- `closeTerminalCheckpoint` 放 `quota-resume-store.mjs`(断点读写的旁路存储层),复用
  模块私有 readJsonFile / normalizeCheckpoint / atomicWrite / appendAudit。
  tools.mjs(handler 层)直接调 store 帮助函数,不碰 quota-resume.mjs 的
  ctx/密钥/异步机器——收口与额度查询无关。
- tools.mjs 在 persist 之后才收口:转换完全落库(state.json + 投影)才动旁路文件;
  persist 抛错时不收口,断点语义与未完成的转换保持一致。收口契约绝不抛错,放哪一步
  都不影响转换结果,选「落库后」只是语义更干净。

## ③ 缺失静默、损坏留痕(对「当作不存在」口径的细化)

- store 的容错口径:ENOENT 与损坏 JSON 都「当作不存在」。收口沿用但细分:文件确实
  不在 → 静默跳过(大多数工单根本没有断点,连审计文件都不建,不留任何痕迹);
  文件在但 JSON 不可解析 → 旁路文件出过错,降级为一条 checkpoint_close_failed 审计,
  损坏文件原样保留。损坏文件归一化后是 null,钩子本来就不提示,不收口也没有副作用,
  留痕只为排查。
- 断点已 closed → 幂等空操作:不重写、不加审计行。abandoned 上的 issue_closed 自环
  会再次触发终态收口,不幂等就会每次自环都刷一条重复审计。

## ④ grep 模式与落盘格式

- store 的 atomicWrite 用 `JSON.stringify(value, null, 2)`(缩进 JSON + 尾换行),顶层
  state 字段渲染成 `"state": "closed"`。grep 模式取 `'"state": *"closed"'`:
  ` *` 同时容忍紧凑写法(`"state":"closed"`),以后格式变化也不脆断。
- 不会误判:断点里其余含 state 字样内容的位置只有字符串值内的转义形态
  (`\"state\": \"closed\"`),转义符恰好破坏模式序列,匹配不上;dispatch 子对象没有
  state 键。grep 失败(文件缺失、读不了)按「未收口」处理,照旧等满宽限——宁可
  多等,不可误杀在役闹钟。
- 纯 POSIX shell:closed 旗标 + `[ ... ] || echo payload` 保证退出码恒为 0,不引 jq。

## ⑤ 零改动面的落实

- before_dispatch / dispatch_done / on_wake 三模式语义逐字未动(on_wake 终态分支
  保留,作为无 transition 通道时的兜底收口路径);审计既有事件形状未动(新增的
  checkpoint_written 只多一个 purpose 取值 transition,checkpoint_close_failed 是
  新事件新形状);钩子三态提示、守卫、schema、hooks.json 未动;定时器 payload 文本
  逐字未变。
- 工具响应形状未动:收口结果不进 hulane_transition 返回值,只落旁路审计。
- SKILL.md 未改:grep 全文无「定时器等到重置 + 宽限才退出」之类的表述,无 stale 文案。
  CHANGELOG 未改(定版属发布流程,本单不动版本号)。

## ⑥ 规格 MODIFIED 两条的裁决(为什么动规格)

- ② 与主规格两处 SHALL NOT 直接冲突:「派发断点与定时器」正文与「先写断点再返回
  定时器」scenario 钉了「命令退出时刻等于 nextResetTime + 2 分钟」,「额度暂停」钉了
  「定时器 SHALL NOT 在 nextResetTime + 宽限之前退出」。不改规格,代码与规格打架。
- ① 是新行为(transition 工具顺带写旁路断点),值得被规格钉住:收口形状、静默跳过、
  降级审计、幂等都是编排者可依赖的契约。
- 落法:「派发断点与定时器」正文补终态收口与自杀条款、scenario 先写断点再返回定时器
  补 closed 例外、新增 3 个 scenario;「额度暂停」正文 SHALL NOT 补同一例外、
  2 个 scenario 逐字保留。需求总数仍 13(两条都是 MODIFIED,无 ADDED)。

## ⑦ 测试层的实现教训(记录给后人)

- 轮询子进程退出(child.exitCode)不能配 sleepSync:主线程被 Atomics.wait 占住时
  libuv 收不到 SIGCHLD,exitCode 永远不刷新,轮询撑满超时还误报「子进程没退」。
  既有 liveTimer/killTimer 之所以能用 sleepSync,是它们轮询直接系统调用
  (process.kill / statSync)。本单用例改 await setTimeout 让出事件循环。
- 真实短定时器用例把 target 改成 +12 秒(> 2×sleep 10),保证定时器至少完整跑过
  一轮 grep → sleep → 再 grep,提前退出才有判别力(修复后实测 ≈10.1 秒退出、
  stdout 为空)。

## ⑧ 与审批包的落点差异如实承认(② 的实现落点)

- 审批包原文写 ② 的落点是「改 timerPayloadFor 生成的命令文本」。实际落点:
  `buildTimerCommand` 新增 checkpointFile 入参、把 closed 检查铸进 sleep 循环,
  `planTimer` 负责把本单断点文件路径(`checkpointPath(root, args.id)`)传进去
  (before_dispatch / on_wake 两个调用点各传 args.id)。
- 偏移原因:sleep 循环实际由 buildTimerCommand 铸出;timerPayloadFor 只产出到点后
  的唤醒 payload 文本(嵌在命令末尾的 echo 里),不参与循环逻辑——closed 检查必须在
  循环内,落点只能是 buildTimerCommand + planTimer。
- timerPayloadFor 与 payload 文本逐字未动;两调用点的 itemId 均先经 quotaResume 入口的
  ITEM_ID_PATTERN 校验才进路径,路径构造与 pid 文件同一套白名单。
- 行为等价论证:命令文本照改(acceptance 4 以精确串钉住新格式);守卫自检
  (planTimer 内 evaluateCommand)覆盖整条命令文本,新增 grep 段无受保护操作字样;
  退出码恒为 0;对外接口不变(timer_action / timer_id / due_epoch_s / timer_command
  的语义与 payload 输出照旧)。proposal.md 第 3 条已按实际落点如实记载。
