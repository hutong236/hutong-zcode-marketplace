# hulane-work-item-lifecycle Specification

## Purpose

承载 hulane 工单生命周期的离线韧性行为基线：开单本地优先（零 gh 调用、本地号自增、
Issue 补建延后）、pending 态不变量与回填写入通道收口（`issue_created` 自环是
`issue_number`/`issue_pending` 的唯一写入通道）、sync 统一降级与 pending 的
remote-truth-wins 语义，以及 `hulane_flush` 在线窗口（幂等预查→补建/复用 Issue→
标题落位→回填→按最终状态一次同步）。GitHub 写操作从每个 transition 压缩到最后一次
在线窗口；push/PR/CI/合并/关单仍走既有逐环节守卫流程，守卫零改动。

## Requirements

### Requirement: 开单本地化与本地号自增

hulane_open_work_item SHALL NOT 调用 gh issue create/edit；SHALL 本地创建工单，编号取 store 内全部工单（REQ 与 BUG 合并）数字最大值+1、前缀由 type 决定；新工单 SHALL 置 issue_pending=true、issue_number=null、github_issue_url=null，并把 planner_summary 与 acceptance_criteria 持久化进工单供 flush 重建 Issue 正文。

#### Scenario: 断网开单成功

- WHEN gh 不可达时调用 open_work_item
- THEN 本地落 waiting_approval 工单，issue_pending=true、issue_number=null，零 gh 调用

#### Scenario: 本地号自增不撞号

- WHEN store 已有 REQ-9 与 BUG-8 再开 feature
- THEN id 为 REQ-10

#### Scenario: 存量工单祖父回填

- WHEN 读取缺 issue_pending 的存量工单
- THEN normalizeWorkItem 回填 false，行为不变

### Requirement: pending 态不变量与回填写入通道收口

issue_pending=true 时 issue_number/github_issue_url 必为 null、issue_state 必为 open；issue_number/issue_pending 仅 issue_created 事件可写；issue_created 仅对 pending 生效；issue_closed、Done 不变式、pr_created 及 pr-merge/issue-close 授权 SHALL 要求 Issue 已建。

#### Scenario: 状态机拒绝 pending 关单

- WHEN 对 pending 应用 issue_closed
- THEN 抛错状态不变

#### Scenario: 伪造回填被拒

- WHEN 非 issue_created patch 携带 issue_number/issue_pending
- THEN 抛 Unsupported state patch field

#### Scenario: issue_created 自环回填

- WHEN 对 pending 应用 issue_created
- THEN issue_pending=false、状态/next_action 不变、history 留痕

#### Scenario: issue_created 对非 pending 抛错

- WHEN 对非 pending 工单应用 issue_created
- THEN 抛错，状态不变

#### Scenario: pr_created 对 pending 抛错

- WHEN 对 pending 工单应用 pr_created
- THEN 抛错，PR 不得挂在不存在的 Issue 上

#### Scenario: 授权层拒绝 pending 关单

- WHEN issue-close 遇 pending
- THEN 拒绝并提示先 flush

### Requirement: sync 降级与 pending 的 remote-truth-wins 语义

syncItemToGitHub 对 pending 返回 skipped 而非抛错；全部控制面工具默认 sync 经统一降级不阻塞；status 刷新与 hydrate 对 pending 只读本地，不清本地不报错。

#### Scenario: 离线流转不阻塞

- WHEN pending 工单连续 transition
- THEN 每次成功，github.skipped="issue_pending"

#### Scenario: hydrate 尊重 pending

- WHEN pending 调 status(refresh=true)
- THEN 返回本地状态，本地未动

### Requirement: flush 在线窗口

hulane_flush 在一次串行在线窗口完成：标题幂等预查→补建 Issue→改标题→issue_created 回填→一次 sync 打最终标签。push/PR/CI/合并/关单仍走既有逐环节守卫流程，guard 零改动。

#### Scenario: flush 补建回填一气呵成

- WHEN 对 pending 工单调用 hulane_flush 且远端无既有 Issue
- THEN Issue 建立、回填、最终标签与状态注释一次到位

#### Scenario: flush 幂等

- WHEN Issue 已建但回填未落（flush 中途中断）重跑 flush
- THEN 预查命中复用，不重复建

#### Scenario: flush 不越权

- WHEN flush 完成后进入 push/merge/close 环节
- THEN 仍走原令牌与状态自证，守卫行为不变

### Requirement: 作废终态(abandoned)

状态机 SHALL 提供 done 之外的第二个终态 abandoned:人工确认的 `abandon` 事件 SHALL 加入 HUMAN_EVENTS(actor 必须 human:身份 形式,requireHumanActor 拒绝 orchestrator),SHALL 从任何非终态(含 blocked、waiting_tag_confirm 等)可达;abandon SHALL 要求非空 evidence(写明作废原因),SHALL NOT 要求任何测试/评审/合并/镜像/规格同步证据。done 与 abandoned SHALL 均为终态:block、resume、abandon 均无法离开任一终态。abandoned 工单的 GitHub Issue 关单 SHALL 以 `gh issue close <n> --reason "not planned"` 完成,守卫的状态自证 SHALL 认可 abandoned 终态:从 abandoned 关单必须携带该 reason、从 waiting_close 常规关单必须不携带;reason 的识别 SHALL 锚定引号外的真实 `--reason` 旗标(引号可有可无、`--reason=` 粘连形态与既有宽容度一致,其它 reason 值一律视为不携带,fail-closed),引号内的注释体等数据值出现 `--reason` 字样时 SHALL 一律拒绝并提示改写该文本(两种终态路径同语义);出现两个及以上真实 `--reason` 旗标时 SHALL 一律按歧义命令拒绝(gh 旗标语义为 last-wins,不得按『任一旗标携带』放行),拒绝理由 SHALL 指明只保留一个旗标;真实旗标自身的值词元内含 `--reason` 字样(如 `--reason "--reason not planned"`)SHALL 同样按歧义拒绝并提示改写,不得判为不携带而在 waiting_close 侧放行;两条路径的既有约束(点名精确 Issue 号、单操作、pending 拒绝、规格门禁仅适用 waiting_close)SHALL 保持。`issue_closed` SHALL 在 abandoned 上作为自环(仅回填 issue_state=closed、状态保持 abandoned)。issue_pending=true 的工单 SHALL 可直接作废(无 Issue 可关),其后的 issue_closed 仍 SHALL 被拒(先 flush)。同步 SHALL 为 abandoned 工单打 `hulane:abandoned` 标签;SessionStart 上下文与 Stop 完成声明钩子 SHALL 把 abandoned 视为终态。

#### Scenario: 任意非终态人工作废

- WHEN 对 doing/blocked/waiting_tag_confirm 等非终态工单以 actor=human:身份 应用 abandon,evidence 写明作废原因
- THEN 状态直达 abandoned,next_action=none,history 留痕,无任何交付证据要求

#### Scenario: 非人类 actor 被拒

- WHEN 以 actor=orchestrator 应用 abandon
- THEN 抛错,状态不变

#### Scenario: 终态不可再作废或阻塞

- WHEN 对 done 或 abandoned 工单应用 abandon 或 block
- THEN 抛错,状态不变

#### Scenario: 守卫认可 not planned 关单

- WHEN 工单处于 abandoned 且执行带 `--reason "not planned"` 的关单命令
- THEN 守卫状态自证放行(仍要求单操作、点名 Issue 号)

#### Scenario: 守卫强制关单 reason

- WHEN abandoned 工单不带 not planned 关单,或 waiting_close 工单带该 reason 关单
- THEN 守卫拒绝

#### Scenario: issue_closed 自环回填

- WHEN 对 Issue 已实际关闭的 abandoned 工单应用 issue_closed
- THEN issue_state=closed、状态保持 abandoned、history 留痕

#### Scenario: pending 工单作废

- WHEN 对 issue_pending=true 工单应用 abandon(随后应用 issue_closed)
- THEN abandon 成功;issue_closed 抛错要求先 flush

#### Scenario: 标签与钩子终态语义

- WHEN 同步 abandoned 工单,或 SessionStart/Stop 钩子读取含 abandoned 工单的 store
- THEN Issue 打 hulane:abandoned 标签;abandoned 不出现在活跃工单上下文,也不触发 Stop 的完成声明拦截

#### Scenario: 注释体 reason 字样不构成携带

- WHEN abandoned 工单执行注释体含 `--reason not planned` 字样、无真实旗标的关单命令
- THEN 守卫拒绝(该命令实际将以 completed 关单,不得当作携带 not planned 放行),拒绝原因指明缺少真实的 `--reason "not planned"` 旗标

#### Scenario: 注释体 reason 字样对 waiting_close 亦 fail-closed

- WHEN waiting_close 工单执行注释体含 `--reason` 字样的关单命令
- THEN 守卫拒绝并提示改写注释文本,不得误报为携带 not planned

#### Scenario: 重复 reason 旗标按歧义拒绝

- WHEN abandoned 工单执行 `gh issue close 25 --reason "not planned" --reason completed`
- THEN 守卫拒绝(gh last-wins 实际以 completed 关单,不得按任一旗标放行),理由指明重复 `--reason` 歧义、只保留一个;waiting_close 同款同样拒绝;令牌路径与状态自证路径一致

#### Scenario: 旗标值内嵌 reason 字样按歧义拒绝

- WHEN 执行 `--reason "--reason not planned"` 形态的关单命令
- THEN 守卫按歧义拒绝并提示改写该值,不得判为不携带而在 waiting_close 侧放行;abandoned 侧同样以歧义拒绝,不再误报为缺少 `--reason "not planned"`

#### Scenario: 受控关单形态与注释并存零误拒

- WHEN waiting_close 工单执行带 `--comment "Done"` 的常规关单,或 abandoned 工单执行带 `--reason "not planned" --comment "Abandoned"` 的关单
- THEN 两种形态分别按各自终态语义照常裁决,注释参数不触发拒绝

### Requirement: 特权操作单调用与受控形态零误拒

hulane 的 PreToolUse 特权守卫 SHALL 按同一次 Bash 调用内的受保护操作计数(不去重)强制单操作约束:两个及以上受保护操作——无论同动作链式(如 `gh issue close A && gh issue close B`、双 push、双 tag、双 merge)还是异动作链式——SHALL 在任何仓库/状态/令牌校验之前被拒绝,拒绝理由 SHALL 指明一次调用恰好一个操作;SHALL NOT 因同动作去重而按首个目标号放行链式中的其余操作。SKILL 受控命令形态单调用 SHALL 全部零误拒:push 令牌形态、tag 令牌形态、`gh pr merge <n> --squash --match-head-commit <sha>`、常规关单、not planned 关单、release 双令牌(refspec 推送)形态、白名单远端显式推送,均 SHALL 原样进入既有豁免/状态自证/令牌通道,单操作计数本身不产生新的拒绝。git 的 -m/-am/--message 消息体剥离与只读 tag 形态(-l/--list/--contains 等)SHALL 保持不计入操作计数。点名校验(commandHasNumber)SHALL 同样锚定引号外片段——数据值内出现目标号字样不构成点名。守卫的全部目标点名与钉死校验(commandHasNumber 的目标号、`--match-head-commit` 的 pr_head_sha、git-tag 的 merged_sha、building 态 tag/push 的 image_tag、release 令牌的 version 与 sha)SHALL 锚定引号外词元——词元恰等于目标值,或为旗标的粘连/分离值形态;`-m` 消息体、`--comment`/`--body` 等数据值内出现目标字样不构成点名或钉死。状态自证的目标号提取(actionTargetNumber)SHALL 取首个引号外的 gh 点名形态,引号内的命令字样不参与匹配。

#### Scenario: 链式同动作被拒

- WHEN 执行双关单、双推送、双 tag、双 merge 之一
- THEN deny,reason 指明一次调用恰好一个受保护操作,不得按首个目标号放行其余操作

#### Scenario: 链式异动作仍拒

- WHEN 执行 `gh issue close 66 && git push origin main`
- THEN deny(既有行为不变)

#### Scenario: SKILL 受控形态零误拒

- WHEN SKILL 五种受控形态逐条单调用执行
- THEN 每条都通过操作计数检查,原样进入各自既有状态自证/令牌校验通道

#### Scenario: release 双令牌形态零误拒

- WHEN release-tag 与 release-push(显式 refspec 形态)各自单调用执行
- THEN 分别进入 release 令牌通道,单操作计数不产生新的拒绝

#### Scenario: 消息体剥离与只读 tag 保持不计数

- WHEN 执行 `git tag -a v1.0.0 -m "match upstream push"` 或含 `git commit -m "... push ..."` 的命令或 `git tag --list`
- THEN 操作计数分别为 1、0、0,-m 消息体剥离与只读 tag 判定行为不变

#### Scenario: 白名单远端推送回归

- WHEN 含 `cd` 与 `git -c credential.helper=...` 前缀的白名单远端显式推送单调用执行
- THEN 照常豁免放行,不受单操作计数影响

#### Scenario: 注释体数字不构成点名

- WHEN 以 A 单令牌执行目标号仅出现在注释体的关单/合并命令
- THEN 守卫拒绝点名校验,不得凭数据值内的数字放行

#### Scenario: 钉死 SHA 与 tag 名锚定引号外

- WHEN merging 工单执行 `gh pr merge <n> --squash --body "pin --match-head-commit <pr_head_sha>"`(SHA 仅在引号内),或 building 工单以令牌执行 `git tag -a <其它tag> -m "Release <image_tag> <merged_sha>" <其它sha>`
- THEN 守卫拒绝钉死/点名校验;`--match-head-commit <sha>` 与 `=<sha>` 两受控形态、tag 令牌形态与 building 态 tag 推送形态零误拒

#### Scenario: 状态自证目标号取首个引号外点名

- WHEN 状态自证路径收到引号内含 `gh issue close <B>` 字样、其后为真实 `gh issue close <A>` 点名的命令
- THEN 目标号提取锚定首个引号外点名(按 A 查工单并照常裁决)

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

`UserPromptSubmit` 与 `SessionStart` 钩子 SHALL 只读扫描断点并按断点状态提示：定时器进程存活且未到 nextResetTime + 宽限时，state=paused 的断点 SHALL 提示「已由定时器接手，请勿手动续跑」并给出到点时刻，state=armed（派发进行中，in_flight=true）的断点 SHALL 提示「派发进行中，定时器只是到点闹钟，不接管也不打断当前流程，请勿重复派发」且 SHALL NOT 声称已由定时器接手；断点已续跑（resumed_at 有值）时 SHALL 提示「正在续跑」；其余（定时器进程已不在或已过 nextResetTime + 宽限且未续跑）SHALL 注入含工单号、子步骤与 timer_id 的自动续跑提示。前三种提示 SHALL NOT 给出续跑指令，其中出现的时刻 SHALL 以北京时间（`YYYY-MM-DD HH:mm:ss +08:00`）展示、SHALL NOT 以 UTC ISO 形式输出。定时器 SHALL 为纯闹钟：上定时器与派发记账 SHALL NOT 因定时器或凭证缺失拒绝、延迟任何派发或记账——`before_dispatch` 在同一额度窗口已有存活定时器时 SHALL 返回 timer_action=reuse（无论调用方是否出示 timer 凭证），否则 arm；`dispatch_done` SHALL 在缺 timer 凭证时照常记账。on_wake 的 timer 匹配校验 SHALL 保留：出示的 timer 不是断点当前定时器时 SHALL 返回 stale 且断点不动。钩子 SHALL NOT 读密钥、SHALL NOT 调额度接口、SHALL NOT 联网，自身出错时 SHALL 静默放行、SHALL NOT 拦截用户输入。

#### Scenario: 到期或定时器丢失时注入续跑
- WHEN 用户进入会话或发送消息，存在 state=paused 的断点且（now ≥ nextResetTime + 2 分钟或定时器进程已不在）且未续跑
- THEN 钩子注入含工单号、子步骤与 timer_id 的自动续跑提示

#### Scenario: 无断点零副作用
- WHEN 控制目录下没有额度暂停或派发进行中的断点
- THEN 两个钩子都不读密钥、不调接口，UserPromptSubmit 不输出任何上下文

#### Scenario: 额度暂停且定时器在役
- WHEN state=paused 的断点未到点（now < nextResetTime + 2 分钟）且定时器进程存活
- THEN 钩子只提示「已由定时器接手（timer_id），将于某时刻自动续跑，请勿手动续跑」，时刻为北京时间，不给续跑指令

#### Scenario: 派发进行中且定时器在役
- WHEN state=armed（in_flight=true）的断点未到点且定时器进程存活
- THEN 钩子只提示「派发进行中，定时器只是到点闹钟，不接管也不打断当前流程，请勿重复派发」，不含「已由定时器接手」，不给续跑指令

#### Scenario: 已续跑
- WHEN 断点已续跑（resumed_at 有值）
- THEN 钩子只提示「正在续跑，请勿手动续跑」，不给续跑指令

#### Scenario: 派发路径凭证无关
- WHEN 同一额度窗口内已有存活定时器，编排者不带 timer 凭证再次调用 before_dispatch（重派下一轮 Tester/Reviewer）
- THEN 返回 timer_action=reuse 与原 timer_id，绝不返回 locked，流水线照常派发

#### Scenario: 记账不验凭证
- WHEN 派发返回后调用 dispatch_done 且不带 timer 凭证
- THEN 照常把断点记为 idle（in_flight=false、ended_at 有值），不报错、不拒绝

#### Scenario: 异币唤醒按 stale
- WHEN on_wake 出示的 timer 不是断点里的当前定时器
- THEN 返回 stale，断点不动；被取代的旧定时器与当前定时器各自唤醒都得到确定答案

#### Scenario: 钩子出错不拦人
- WHEN 钩子读取断点时抛异常
- THEN 退出码 0、输出里没有 decision=block

### Requirement: 接口降级与审计

额度接口超时、报错或密钥缺失时，`hulane_quota_resume` SHALL NOT 抛错也 SHALL NOT 阻断流水线：返回 decision=proceed 并用 degraded 标明原因，nextResetTime 优先回退到当天 ZCode 日志里最近一条 1308 记录（`event=model.request.failed`，`context.statusMessage` 含「已达到 5 小时的使用上限」与重置时间），仍不可得时不上定时器；每次读密钥、查额度、上定时器、写断点 SHALL 各记一条审计（append-only，不含密钥）。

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

### Requirement: PR 检查核验与 merging 态重钉

hulane_verify_pr_checks SHALL 在 pr_checking 与 merging 两种状态可用：工具 SHALL 以当次 GitHub 实查（PR open、非 draft、head SHA 有效、指名 check 在当前实际 head 上成功且带 GitHub details URL、公开仓库必须服务端强制或私有仓库控制面守卫且全部上报检查成功）的结果落 checks_passed patch；从 pr_checking SHALL 按既有 risk_level 流转（waiting_human_merge/merging），从 merging SHALL 为自环——校验全过时原地更新 pr_head_sha 等守卫证据字段、状态保持 merging、next_action=merge_pr，任何一项不满足 SHALL 抛错且状态与全部字段不动；checks_passed SHALL NOT 经通用 transition 工具提交；merging 态重钉 SHALL NOT 消耗 rework 预算；合并守卫对 --match-head-commit 的钉定校验 SHALL 读取重钉后的 pr_head_sha，authorization 层 SHALL 零改动。

#### Scenario: head 未变时从 merging 重验幂等
- WHEN merging 工单在 head 未变时调用 hulane_verify_pr_checks 且完整校验通过
- THEN 状态保持 merging，pr_head_sha 等守卫证据字段值不变，revision+1 且 history 留自环痕迹，next_action=merge_pr

#### Scenario: head 变更后重钉成功
- WHEN merging 工单的 PR head 已前移，新 head 上指名 check 成功且服务端强制/控制面守卫条件满足时调用 hulane_verify_pr_checks
- THEN pr_head_sha 更新为新 head，状态保持 merging，随后钉定新 SHA 的合并命令通过守卫状态自证

#### Scenario: 新 head 校验不过状态与字段不动
- WHEN merging 工单的新 head 上指名 check 未成功，或 PR 非 open/为 draft、details URL 缺失、公开仓库无服务端强制、控制面模式存在非成功上报检查
- THEN 工具抛错，状态保持 merging，pr_head_sha 等全部字段保持原值，revision 不变

#### Scenario: 其它状态不得走 merging 自环
- WHEN 对 pr_checking 与 merging 以外的状态调用 hulane_verify_pr_checks，或以通用 transition 工具提交 checks_passed
- THEN 前者抛状态错误，后者按既有 reserved 拒绝；pr_checking 路径的 risk_level 流转行为不变

#### Scenario: merging 自环不消耗返工预算
- WHEN merging 工单连续多次重验重钉
- THEN rework_count 不变，不触发 rework limit 的 blocked

### Requirement: 合并门后 CI 异红的合法回退(checks_failed)

状态机 SHALL 提供 `checks_failed` 自 `merging` 与 `waiting_human_merge` 到 `doing` 的合法回退转移:工单已进入合并门后发现 CI 检查失败(如第二个工作流转红)且 PR 尚未实际合并时,SHALL 以通用 `hulane_transition(checks_failed)`(evidence 引用红色 run)一次事件回到 doing 返工,SHALL NOT 经 block→resume 绕行。该转移 SHALL 复用既有 checks_failed 副作用(清空 pr_check_name/pr_check_run_url/pr_head_sha、merge_guard_mode=unverified、required_checks_enforced=false、next_action=return_to_coder)与 REWORK_EVENTS 返工预算(每次恰扣一,超限转 blocked 并记 `Rework limit <N> exhausted after checks_failed`)。checks_passed 的 merging 自环(BUG-18)SHALL 保持既有优先级与行为;高风险单经回退返工后再次 checks_passed SHALL 重新落入 waiting_human_merge 并要求新的 Gate B 人工 approve_merge(旧批准仅存 history,不得复用);authorization 的 REQUIRED_STATE SHALL 零改动。

#### Scenario: merging 态 CI 异红回退返工
- WHEN 未合并的 merging 工单以 evidence 引用红色 run 应用 checks_failed
- THEN 状态落 doing,rework_count 恰 +1,守卫证据字段全部清空,next_action=return_to_coder,history 单条留痕

#### Scenario: waiting_human_merge 态对称回退
- WHEN waiting_human_merge 工单应用 checks_failed
- THEN 同款副作用后落 doing,与 merging 源行为一致

#### Scenario: 预算超限转 blocked
- WHEN rework_count 已达 rework_limit 的 merging/waiting_human_merge 工单应用 checks_failed
- THEN 转 blocked,block_reason 记 `Rework limit <N> exhausted after checks_failed`,previous_status 记原状态,next_action=human_intervention

#### Scenario: 抖动仍走自环而非回退
- WHEN merging 工单红 run 重跑转绿并调用 hulane_verify_pr_checks 且校验全过
- THEN 既有 checks_passed 自环重钉行为不变,rework 预算不动

#### Scenario: 高风险返工后重新过 Gate B
- WHEN 高风险单自 waiting_human_merge 回退返工,重走链路再次 checks_passed
- THEN 落 waiting_human_merge 而非 merging,须新的 human approve_merge 才进 merging,旧批准不可复用

#### Scenario: 其余事件仍拒绝
- WHEN 对 merging 应用 tests_failed/changes_requested/pr_created,或对 waiting_human_merge 应用 pr_merged/tests_failed/changes_requested
- THEN 按既有 Invalid transition 拒绝,状态不变

#### Scenario: 授权与守卫零改动
- WHEN 回退返工后需要推送修复提交
- THEN 走既有 pr_open 态授权通道;merging 之外的 pr-merge 仍被守卫状态自证拒绝

### Requirement: 看护任务与唤醒标记

hulane SHALL 提供等待态看护能力,覆盖三类静默等待的唤醒源死亡场景:额度定时器死亡(A 类)、CI 守望挂起(B 类)、子代理派发悬死(C 类)。MCP 工具 hulane_watchdog SHALL 由编排者在每次结束回合进入被动等待前调用:kind=quota_pause 要求断点 state=paused 且未续跑,kind=dispatch 要求断点 state=armed 且 dispatch.in_flight=true,kind=ci 要求工单处于 pr_checking 或 building 且给出 run id;前置不满足 SHALL 返回 none 与原因,SHALL NOT 抛错、SHALL NOT 阻断流水线(无看护仅降级为照常等待)。工具 SHALL 生成一条单次调用的 node 后台命令(随包脚本、绝对路径、含看护 id 与截止时刻),命令 SHALL 先通过既有特权守卫与执行纪律守卫自检,被拒即不返回命令并以 watchdog_command_rejected 降级;同 kind 看护进程存活且截止未到 SHALL 返回 reuse 不再启动。看护脚本 SHALL 周期探测并在取代(描述文件换 id)或消解(断点 idle/closed/已续跑、工单终态、CI 等待状态已离开)时静默退出、不输出标记;触发 SHALL 以 HULANE_WATCHDOG 前缀输出 reason/item/step/timer(或 run/conclusion)与醒后处置指令。A 类 SHALL 在断点 paused 且未续跑时,定时器 PID 死亡或已过 next_reset + 宽限 + 余量(不要求定时器存在)触发;C 类 SHALL 在断点 armed 且派发进行中超过派发 TTL 触发,paused 断点上残留的进行中标记 SHALL NOT 触发;B 类 SHALL 以带单次调用超时的 gh run view 轮询,run 已结束或守望 TTL 超时触发,gh 调用失败 SHALL 容忍计数而不触发;最长运行时间到点 SHALL 触发 watchdog_max_runtime。看护 SHALL 不读密钥、不调额度接口、不写状态机存储;配置 SHALL 复用 quota-resume 的 config.json 可选键(enabled、dispatch_ttl_minutes、ci_ttl_minutes、ci_poll_seconds、max_runtime_minutes、quota_overdue_margin_minutes,缺失回默认);每次上挂与触发 SHALL 各记一条不含密钥的审计。

#### Scenario: 定时器死亡的暂停断点唤醒
- WHEN 断点 state=paused 且未续跑、工单非终态,其定时器 PID 已死亡(机器重启或被杀),看护在轮询中探测到
- THEN 看护退出并输出 HULANE_WATCHDOG reason=timer_dead(含 item/step/timer 与续跑指令),后台任务完成唤醒会话

#### Scenario: 过重置时刻的无定时器降级路径也唤醒
- WHEN 暂停断点因 timer_command_rejected 无定时器而从未有唤醒源,now 越过 next_reset + 宽限 + 余量
- THEN 看护触发 reason=timer_overdue 唤醒;未过点时即使无定时器也不触发,不产生唤醒循环

#### Scenario: 在役定时器与正常等待不误触
- WHEN 断点 paused 且定时器进程存活未到点,或断点已续跑(resumed_at 有值)、已 idle/closed、工单已终态
- THEN 看护保持静默轮询或静默退出,不输出任何标记

#### Scenario: 派发超 TTL 唤醒、记账后不误触
- WHEN 断点 state=armed 且 dispatch.in_flight=true 超过 dispatch_ttl_minutes,或 dispatch_done 已把断点记为 idle
- THEN 前者触发 reason=dispatch_ttl;后者静默退出不触发;paused 断点上残留的 in_flight 标记不触发

#### Scenario: CI 结论探测与网络悬死容忍
- WHEN 后台 gh run watch 挂起而 run 已在 GitHub 侧结束,或 gh run view 连续调用失败,或超过 ci_ttl_minutes
- THEN 结束触发 reason=ci_concluded(携带 conclusion);调用失败只容忍计数不触发;超时触发 reason=ci_ttl

#### Scenario: 取代与复用
- WHEN 同 kind 看护进程存活且截止未到时再次调用 hulane_watchdog,或编排者续期以新截止重挂
- THEN 前者返回 reuse 且不发新命令;后者旧看护在下一轮检查中静默退出,不重复唤醒

#### Scenario: 命令零误拒与被拒降级
- WHEN 生成命令分别交 evaluateCommand 与 evaluateDisciplineBash 自检
- THEN 两者放行且命令不含受保护操作;控制根路径含引号或触发守卫误判时返回 none + watchdog_command_rejected,不返回命令、不启动看护

#### Scenario: 配置缺省回默认与开关
- WHEN config.json 缺失、损坏或不含 watchdog 键,或 watchdog.enabled=false
- THEN 前者逐键回默认值正常上挂;后者不上挂、不生成命令,流水线照常

#### Scenario: 看护旁路无副作用
- WHEN 任一次上挂、触发或静默退出
- THEN state.json 与断点文件不被改写,审计新增不含密钥的 watchdog 事件

### Requirement: 看护唤醒处置与单写者保护

编排者 SHALL 在收到 HULANE_WATCHDOG 开头的后台任务输出时按 reason 处置,且 SHALL 先复核当前事实:等待对象已消解(断点已收账/工单已流转)时一句话结束回合。reason=timer_dead/timer_overdue SHALL 不询问用户,直接调用 hulane_quota_resume(mode=on_wake, id, timer=断点当前定时器, session_model=当前会话模型) 自动续跑,与 HULANE_QUOTA_TIMER 同语义(额度仍不足即重挂定时器,人工门禁照旧 stop)。reason=dispatch_ttl SHALL 先做单写者检验:在记录的 worktree 探查近期文件改动与 git status/git diff;活动新鲜 SHALL 调用 hulane_watchdog(kind=dispatch, extend=true) 续期并继续等待,同一派发 SHALL 最多自动续期两次;悬死 SHALL 按既有单写者纪律检验后重派并告知「上次派发可能未死,worktree 可能有半成品」;超过续期上限 SHALL 停止自动重挂并向用户汇报。reason=ci_concluded/ci_ttl/watchdog_max_runtime SHALL 按既有 resume 纪律先以 gh run list 复核 run 事实,再续走 hulane_verify_pr_checks、Build Checker 派发或 checks_failed 退路;原守望任务迟到的通知一律同样先复核再行动。无标记的看护任务退出 SHALL 视为无操作。看护死亡(与被看护者同死,如整机重启)SHALL 由既有 SessionStart/UserPromptSubmit 提示层兜底;看护 SHALL NOT 自行重派子代理、SHALL NOT 代替守卫或状态机判定;等待消解后编排者可清理对应看护后台任务,漏清理的最坏后果为一次无操作唤醒。

#### Scenario: A 类标记走 on_wake
- WHEN 收到 reason=timer_dead 或 timer_overdue 标记
- THEN 编排者不询问用户,调用 on_wake(出示断点当前定时器 id)自动续跑;仍不足按返回命令重挂定时器,人工门禁照旧 stop

#### Scenario: C 类活动新鲜续期
- WHEN 收到 reason=dispatch_ttl 且 worktree 近期文件改动新鲜(子代理仍在写)
- THEN 编排者不重派,调用 hulane_watchdog(kind=dispatch, extend=true) 续期看护后结束回合

#### Scenario: C 类悬死重派带警示
- WHEN 收到 reason=dispatch_ttl 且 worktree 长时间无任何改动、完成通知未到达
- THEN 编排者先做单写者检验再重派,派发提示中告知上次派发可能未死、worktree 可能有半成品

#### Scenario: C 类续期上限人工升级
- WHEN 同一派发步骤已自动续期两次仍未返回
- THEN 编排者停止自动续期重挂,向用户汇报悬死事实,不再无人值守重派

#### Scenario: B 类先复核再续走
- WHEN 收到 reason=ci_concluded、ci_ttl 或 watchdog_max_runtime
- THEN 编排者先以 gh run list 复核 run 当前事实,再按 pr_checking/building 既有路径续走或退路,不凭标记直接流转

#### Scenario: 迟到守望通知幂等
- WHEN 挂起的 gh run watch 任务在会话已按看护标记续走之后才返回通知
- THEN 编排者对迟到通知同样先复核现状,已消解即无操作,不产生重复流转

#### Scenario: 消解后的标记与无标记退出均为无操作
- WHEN 标记到达时断点已收账或工单已流转,或看护任务无标记退出
- THEN 编排者复核后一句话结束回合,不做重派、不上定时器、不流转

#### Scenario: 看护不越权且自死有兜底
- WHEN 看护进程与被看护者同死(整机重启后重新进入会话)
- THEN 既有 SessionStart/UserPromptSubmit 断点提示注入自动续跑指令兜底;看护在任何情况下都未重派子代理或替代守卫判定
