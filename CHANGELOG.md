# Changelog

All notable changes to `hulane` (formerly `cmdb-dev`) are recorded here.
Versions follow Semantic Versioning.

## [3.18.0] - 2026-12-13

### Added

- 等待态统一看护 watchdog(REQ-29):流水线三类后台任务卡死(额度定时器进程死亡、CI 守望悬死、子代理派发悬死)的检测与自愈——编排者结束回合进入被动等待前经新增 MCP 工具 `hulane_watchdog`(第 17 工具)上后台看护任务,A 类探测 paused 断点定时器 PID 死亡(timer_dead)与过重置点(timer_overdue,覆盖无定时器降级路径),C 类派发超 TTL(dispatch_ttl,醒后 worktree 活动探查:新鲜则 extend 续期、同一派发最多自动续期 2 次,悬死才单写者检验后重派),B 类带单次超时的 `gh run view` 探 CI 结论(ci_concluded)与 TTL 兜底(ci_ttl),hybrid 保留裸 `gh run watch` 主通道。触发以 `HULANE_WATCHDOG` 前缀六种 reason 标记唤醒会话,醒后一律先复核事实再续走;全线 fail-open,误判最坏为一次幂等多余唤醒。核心库 `hulane/scripts/lib/watchdog.mjs`+薄 CLI,config 复用 quota-resume 六键(enabled/dispatch_ttl_minutes/ci_ttl_minutes/ci_poll_seconds/max_runtime_minutes/quota_overdue_margin_minutes,缺失回默认),hooks/守卫/状态机/令牌零改动。lifecycle 规格 +2 Requirement(9+8=17 Scenario)。
- 报销插件交付物打包硬要求(REQ-26,invoice-expense-report 0.3.0):多发票合并 zip 打包 + Excel 明细清单,出差报销必附出差审批 PDF,禁用截图贴 Word。

### Fixed

- 状态机合并门后 CI 异红合法回退(BUG-28):`merging` 与 `waiting_human_merge` 各新增 `checks_failed→doing` 出边,消除「CI 异红落在合并门之后」被迫 block→resume(to=pr_open) 三步绕行(实发例:hulane-opencode BUG-46/REQ-51);复用既有副作用与 REWORK 预算(每次恰扣一),落 doing 而非 pr_checking 避免双扣;假红抖动仍走 BUG-18 verify 自环;高风险单回退返工后须新的人工 approve_merge。authorization REQUIRED_STATE 与守卫零改动。
- 报销勾稽口径写死按文件名逐行核对(BUG-27,invoice-expense-report 0.3.0):佐证材料全部入包,多发票勾稽不再受文件名顺序影响。

### Changed

- 遗留收口(REQ-30):`planWatchdog` ci 分支对 `readItemStatus` 包 try/catch,非 ENOENT 环境级 IO 错误降级 `none+item_status_unreadable`(与规格 SHALL NOT 抛错一致化,ENOENT 路径零变化)+EISDIR 模拟用例;`FLOWCHARTS.md` 与 `Hulane_ZCode_AI_Dev_Workflow.md` 状态图补齐 BUG-28 两条回退出边与 BUG-18 自环标注,预算句点明 checks_failed 三个合法源状态。

## [3.17.0] - 2026-12-03

### Changed

- 测试临时目录登记制自清理（BUG-22）：新增共享夹具 `test/helpers/temp-dir.mjs`——`makeTempDir` 建目录即登记、`cleanupTempDirs` 只按本进程登记路径删除（无任何 glob/扫描删除）、强制 `hulane-` 前缀断言、argv 护栏兼容 node --test 默认发现；13 个既有套件的 mkdtemp 临时目录全部接入 + 文件级 after 清理并断言净增 0。新增卫生总账套件 `test/temp-hygiene.test.mjs`：递归枚举 test/ 套件（与 node --test 发现同口径），逐个在隔离 TMPDIR 沙箱真实重跑并断言沙箱内 `hulane-*` 条目净增 0，失败直接点名泄漏套件与目录；新增测试文件自动入账。实测全套跑完系统临时目录净增 0；全套耗时 13.4s→约 38s（沙箱重跑代价，CI 45 分钟上限内无压力）。存量约 2.3 万个历史残留目录不清理（属机器上的手工动作，按 `hulane-` 前缀 + 修改时间筛选手动删）。
- 纪律守卫扫描范围 .mjs 数据定案（BUG-23）：`CHECKABLE_EXTENSIONS` 保持不含 `.mjs`——真实 `scanStagedContent` 对全仓 46 个 `.mjs` 逐文件实测：53 条命中全部是守卫自身规则文本与测试夹具字面量（真实调试残留 0），纳入会让非合并提交触碰守卫源码/其测试/记账文件即被整文件扫描误拦（`specs.test.mjs` 为可检扩展名面内改动频率最高的文件）；审批包里「CLI 合法 console.log 误拦」的担忧被数据否定（全部 CLI 入口走 `process.stdout/stderr.write`）。裁决句与新场景「.mjs 暂存内容不在检测面」写入 execution-discipline 规格（原场景逐字保留），排除理由、两个口径快照（基线 53 条 / 本单夹具落地后 56 条，均 100% 夹具）与重新纳入前置条件（测试文件/夹具感知的豁免语义，另立工单）入归档 decisions 与 README 已知缺口。行为零改动。
- 纪律守卫扫 --continue 类提交（BUG-24）：`COMMIT_TRIGGER` 纯加法扩展覆盖 `git merge/cherry-pick/revert/rebase --continue`——冲突解决收尾不再绕过提交内容卫生检查。四形态行归属经真实临时仓实测定案：merge 复用 BUG-21 的 MERGE_HEAD 两侧父版本归属；cherry-pick 另一侧=CHERRY_PICK_HEAD（被拣提交树含带入行）；revert 另一侧=**REVERT_HEAD^**（恢复行只在被还原提交的父版本树里，取本体会把干净恢复的历史违规行整批误拦）；rebase --continue 无状态文件，按非合并整文件扫描（不造新豁免，fail-safe）。`mergeHeadOf` 泛化为 `otherSideOf`（探测序列 MERGE_HEAD → CHERRY_PICK_HEAD → REVERT_HEAD^，全不可得走整扫）；`git commit`/`--amend` 语义逐字不变，guard 解析硬化（单操作计数/引号外锚定）零改动。execution-discipline 规格 +5 场景（原 8 逐字保留），README Known gaps 收窄且如实保留残差（squash merge 与 rebase pick 冲突仍整扫；`git -c` 锚定绕过为既有同类残差）。
- 工单终态自动收口额度断点 + 定时器自杀（BUG-25）：`hulane_transition` 落终态事件（issue_closed / abandon）且 persist 完全落库后，自动把该单额度断点置 closed（形状与 on_wake 终态分支同构；断点缺失/已 closed 静默跳过，损坏 JSON/写盘失败降级为审计事件 `checkpoint_close_failed`，绝不阻断状态机转换、工具响应形状不变）；定时器命令 sleep 循环每轮检查断点已 closed 即提前退出且不输出唤醒 payload——已完结工单的在役闹钟不再空跑到额度重置 + 宽限、无效唤醒一次会话（2026-12-03 实证：BUG-20/21 收尾后两个闹钟原定 04:46 才收尾，编排者被迫提前手工收口+撤闹钟）。lifecycle 规格「派发断点与定时器」「额度暂停」MODIFIED（补 closed 例外），需求 13 条不变；三模式语义、既有审计事件形状、钩子三态提示零改动。已知过渡期现象：合入前已启动的旧定时器无自杀能力，跑到宽限结束为止。

## [3.16.0] - 2026-12-03

### Changed

- 额度续跑钩子提示按断点状态分流（BUG-20）：`quotaResumeHint` 分支①此前把「派发进行中（armed / in_flight）+ 定时器存活」与「额度暂停（paused）」统一说成「已由定时器接手…请勿手动续跑」——派发正常运行时每条用户消息都注入与事实不符的提示，编排者会把「等定时器唤醒」误当成解卡选项报给用户（REQ-3 当晚实证三次）。现按断点状态分流：paused 保留「已由定时器接手」；其余在办断点改为「派发进行中；定时器只是到点闹钟，不接管也不打断当前流程，请勿重复派发」；「正在续跑」与到期续跑分支不变。提示中的时刻由 UTC ISO 统一为北京时间 `YYYY-MM-DD HH:mm:ss +08:00`（`formatBeijing` 下沉到 store 模块并导出，定时器 payload 改为引用同一函数，文本不变）。lifecycle 规格「重启兜底与防撞车」MODIFIED（需求 13 条不变，场景 66→68）。SKILL、hooks、工具、状态机、schema、守卫零改动。
- 纪律守卫合并提交不再误拦既有行（BUG-21）：提交内容卫生检查 `scanStagedContent` 此前对暂存文件整份内容逐行扫描，合并 main 时 main 自带的历史 `console.log` 随合并进入暂存区，`git commit` 必被拦（REQ-3 实证：107 个文件已暂存零冲突仍被拒两次，流程停等约 7 分钟）。现合并进行中（`MERGE_HEAD` 可解析为提交）只报告 `HEAD` 与 `MERGE_HEAD` 两侧都不存在的行——来自任一侧的既有行不视为本次新增；冲突解决时新写入的 `console.log` / `debugger` / 密钥行照拦（行号取暂存区行号）；判定不可得按非合并处理（整文件扫描，行为不变）；无候选违规行的文件不取父版本（惰性，200 文件上限时约 3 秒降到 1 秒级，避开 PreToolUse 钩子 5 秒超时）。检查入口、触发判定、上限、逃生口、fail-closed 全部不动。已知残留如实写入 README（squash / cherry-pick / revert / rebase pick 冲突无 `MERGE_HEAD` 仍整文件扫描、章鱼合并只豁免首行父提交、蓄意伪造 `MERGE_HEAD` 等）。execution-discipline 规格「提交内容卫生检查」MODIFIED（需求 5 条不变，场景 23→25）。

## [3.15.0] - 2026-12-02

### Changed

- 定时器去锁化（BUG-19）：定时器降级为纯闹钟——派发路径（before_dispatch / dispatch_done）全面去锁，`decision=locked` 全仓消灭；同额度窗口已有存活定时器时 `before_dispatch` 凭证无关直接 `reuse`，`dispatch_done` 缺 timer 照常记账；`on_wake` 保留 timer 匹配校验（不匹配 → stale）；锁九件套（judgeLock/租约/lock 审计/写后回读校验）整体移除，防撞车降级为钩子提示 + SKILL 单写者规则软约束；钩子提示收敛三态；`resumed_at`/`session_hint` 迁断点顶层，旧锁格式断点向后容忍。解除「派发完被自家定时器锁住干等」问题（hulane-opencode REQ-1 实证：Coder 跑完后重派被自家定时器拒绝，白等约 70 分钟）。lifecycle 规格 MODIFIED 两条需求（13 条不变，场景 64→66）。schema、authorization、guard、状态机零改动。

## [3.14.0] - 2026-12-01

### Added

- 额度耗尽自动续跑（REQ-17）：新增第 16 个 MCP 工具 `hulane_quota_resume`（before_dispatch / dispatch_done / on_wake 三模式）——仅 BigModel coding plan 的 GLM 会话启用（provider 同含 `bigmodel` 与 `coding-plan` 且 modelId 以 `GLM` 开头，模型名由编排者声明传入）；Gate A 后每次派发子代理前查额度（读密钥当场提示 + 无密钥审计），5 小时窗口剩余 ≤10%（`threshold_pct` 可配）暂停不派发并告知恢复时间；充足则写断点并返回后台定时器命令（等到额度重置 + 2 分钟退出，同一额度窗口跨派发复用，派发结束只更新断点不撤定时器——后台任务退出即唤醒会话，提前撤等于白唤醒一次失败回合）；定时器退出唤醒会话后 `on_wake` 重查额度并按 `/hulane_resume` 语义自动续跑，无需人工输入。新增 `UserPromptSubmit` 钩子（钩子事件 3→4，`hulane/hooks/quota-prompt.mjs`）：只读扫描断点，对到期的额度暂停或定时器已丢失的派发进行中断点注入续跑提示——App 退出会同时丢定时器、杀子代理、丢通知（2026-11-26 实证），此兜底为必需项；钩子不读密钥、不联网，出错静默放行绝不拦截用户输入。防撞车：锁 = 最近一次为本单上定时器的 timer_id + 租约，写断点后回读校验。SKILL 新增额度编排一节（含单写者规则：本会话仍在等该子步骤的子代理时不重派）与 4 处步骤指针；`/hulane_resume` 保留人工兜底（同样受额度锁约束）。lifecycle 规格 ADDED 6 条需求 23 个场景（6→12）。配置位于控制目录 `quota-resume/config.json`（`enabled` / `threshold_pct`=10 / `grace_minutes`=2）。状态机、schema、守卫零改动。
- 合并死锁修复——merging 态重钉（BUG-18）：`hulane_verify_pr_checks` 状态门放宽为 pr_checking 或 merging，`checks_passed` 在 merging 态自环重钉 `pr_head_sha` 等守卫证据字段——解除「PR head 因 update-branch 追平 main 变更后，守卫钉定旧 head 与 gh 客户端钉定新 head 双向夹死」的合并死锁（REQ-17 合并时实证，连 --admin 都绕不开）。自环置于风险分流之前（Gate B 已过的高风险单不弹回 waiting_human_merge）、不消耗 rework 预算（checks_failed 回环方案因返工语义与预算耗尽被拒）、失败 fail-closed 抛错零写入；守卫/schema/tools 逻辑零改动（守卫读重钉后字段自然放行；重钉 revision+1 使重钉前签发的合并令牌经 state_revision 校验自动失效）。lifecycle 规格 ADDED「PR 检查核验与 merging 态重钉」1 条需求 5 个场景（12→13）——该行为早于规格层落地，本次连同既有基线一并补全。

## [3.13.0] - 2026-11-26

### Added

- 作废（abandoned）终态与人工 `abandon` 事件（REQ-14）：状态机新增 done 之外的第二个终态，`abandon` 进 HUMAN_EVENTS（actor 必须 `human:<身份>`，requireHumanActor 拒绝 orchestrator），从任何非终态（含 blocked、waiting_tag_confirm）可达，只要非空 evidence 写明作废原因、不要求任何测试/评审/合并/镜像/规格同步证据；done 与 abandoned 双终态封闭（block/resume/abandon 均无法离开）；守卫关单认可 abandoned 且双向强制 `--reason "not planned"`（waiting_close 常规关单必须不携带）；`issue_closed` 在 abandoned 上自环回填 issue_state；issue_pending 工单可直接作废；sync 打 `hulane:abandoned` 标签；SessionStart/Stop 钩子把 abandoned 视为终态；新增 `/hulane_abandon` 命令（CI 命令计数 10→11）、SKILL 第 16/17 步作废流程（分支默认保留可打捞）、看板 abandoned 列。
- 守卫解析层硬化（BUG-15）：`analyzeCommand` 去掉同动作去重，按受保护操作计数强制单操作——链式（双关单/双推送/双 tag/双 merge，含非 hulane 目录）在任何仓库/状态/令牌校验之前被拒且不烧令牌；零依赖 tokenizer `tokenizeShellWords`，`closeReasonState` 三态（注释体等数据值内 `--reason` 字样 tainted 优先拒绝并提示改写）、`commandHasNumber` 引号外词元匹配（数据值内数字不构成点名）；`TERMINAL_STATES` 改 frozen array + `isTerminalState()`；context.mjs 诊断拆分（store 读失败报真实原因，不再误报 not a Git worktree）；新增 `test/schema.test.mjs` 哨兵（status 枚举 deepEqual STATES、allOf 互补最小求值器）。
- 守卫解析硬化二期（BUG-16）：`closeReasonState` 扩五态——≥2 真实 `--reason` 旗标按歧义拒绝（gh pflag last-wins，语义反转不得放行）、旗标值词元内含 `--reason` 字样按歧义拒绝；全部钉定点名改词元锚定（新判定族 `commandNamesValue`/`commandPinsFlagValue`）：`--match-head-commit`（分离+粘连认、带引号值拒）、git-tag 的 merged_sha、building 态 image_tag、release 双腿 version/sha——`-m` 消息体/`--comment`/`-c note=` 等数据值字样不再构成点名或钉死；`actionTargetNumber` 改首个引号外点名；release push 腿 refspec 判等与三重验证链零改动。

### Changed

- **Breaking**（REQ-14）：交付政策互补不变量——`delivery_required === skip_allowed` 一律非法（validateWorkItemInput 输入层、validateWorkItem 持久层、schema allOf 三层一致，true+true 与 false+false 同拒）；代码与 legacy CLI 缺省对齐文档默认 `(false, true)`。**破坏性说明**：含矛盾两旗工单的存量 state store 将整体不可读（fail-closed，视作数据损坏信号）；已知两仓 15 单全部互补，零迁移，schema_version 保持 2。两旗仍不进事件 patch 白名单（开单即冻结不变）。

## [3.12.0] - 2026-11-19

### Added

- 设计环节界面文案克制原则（REQ-13）：`hulane/agents/hulane-designer.md` 的
  Design constraints (hard) 段新增 copy discipline 硬约束——不给单个功能配辅助
  标签或解释段落，布局、图标与交互自解释（用户凭视觉层次理解功能）；一级标题
  已明确名称的区域不再重复引导性说明文字；精力聚焦 UI 美观与交互流畅，不产出
  说明书式界面；目标风格=简洁现代、信息密度适中、留白合理、功能凭位置与图标
  即可辨识。`hulane-design-critic` 评审口径已有 over-explaining 惩罚钩子，
  评估回环天然强制该原则，故 critic 零改动；design_spec「文案要点」与 HTML
  原型自此默认遵循。

## [3.11.0] - 2026-11-16

### Added

- 文案级小单快速通道（REQ-12）：`hulane/skills/hulane-development/SKILL.md` 新增
  copy-level fast lane——small 工单满足零逻辑变化（不改控制流/函数签名/状态/数据/
  权限/构建配置）、改动 ≤10 行、不触碰流程关键文件（`hulane/mcp/`、`hulane/hooks/`、
  `hulane/schemas/`、`hulane/agents/`、`hulane/skills/`、`hulane/commands/`、
  `openspec/`、`.github/workflows/`）时，编排者可直改替代派发 `hulane-coder`
  （审计证据如实记 `orchestrator=self-implemented (copy-level fast lane)`，
  Gate A 审批包须声明走通道）；Tester+Reviewer 合并为单个合并验证员（默认
  `hulane-tester` 扩展评审职责，一轮回报测试+评审两方面结论），返工上限 3 轮不变；
  膨胀熔断：触逻辑/超行数/需改流程文件立即转派 Coder 走完整纪律。标准单双门派发
  规则不变；状态机/守卫/schema 零改动。背景：CMDB REQ-326 文案单实测 17 分钟，
  Coder 子代理与双重验证占约 9 分钟而实际编辑秒级。

## [3.10.0] - 2026-11-08

### Added

- 离线韧性——本地优先开单、sync 降级与 flush 上线（REQ-11）：`hulane_open_work_item`
  本地化（零 gh 调用，断网可开单）——编号取 store 内全部工单（REQ 与 BUG 前缀
  合并）数字最大值+1、前缀由 type 决定，与 GitHub Issue 号解耦；新工单置
  `issue_pending=true`、`issue_number=null`、`github_issue_url=null`，
  `planner_summary` 与 `acceptance_criteria` 持久化进工单供 flush 重建 Issue 正文
  （不再调 gh issue create/edit，孤儿回滚代码随之删除）。pending 不变量：
  `issue_number`/`github_issue_url` 必为 null、`issue_state` 必为 open；
  `issue_number`/`issue_pending` 写入通道收口为仅 `issue_created` 自环事件可写
  （其余 transition patch 携带即抛 "Unsupported state patch field"），
  `issue_closed`、Done 不变式、`pr_created` 与授权层 issue-close/pr-merge 均要求
  Issue 已补建（对 pending 抛错并提示先 flush）。sync 降级：
  `syncItemToGitHub` 对 pending 返回 `{skipped: "issue_pending"}` 而非抛错，
  全部控制面调用方经统一降级不被阻塞；`hulane_status(refresh_from_github=true)`
  对 pending 只读本地（remote-truth-wins 尊重 pending）。新增 MCP 工具
  `hulane_flush`（工具目录 14→15）与 `/hulane_flush` 命令：一次串行在线窗口完成
  幂等 `<ID> ` 标题预查→补建/复用 Issue→标题落位→`issue_created` 回填→按最终
  状态一次 sync（最终 `hulane:<status>` 标签 + 全量状态注释，不回放历史标签）；
  push/PR/CI/合并/关单仍走既有逐环节守卫，guard/discipline 零改动。配套：
  projection frontmatter 与 JSON schema 增 `issue_pending` 等字段与 pending 条件
  约束（pending 时 GitHub 节显示「Issue 待补建（flush）」）；preflight 把 GitHub
  依赖检查归入 `online_required` 分组并新增 `offline_open_ready` 布尔；
  兼容 CLI `new` 允许省略 `--issue`（本地号自增）、`sync`/`hydrate` 对 pending
  出降级文案；存量工单经 normalizeWorkItem 祖父回填 `issue_pending=false`，
  REQ-3/5/7/9 行为逐字节不变。离线开单时 Gate A 审批包（含 spec delta）评论
  义务展期至 flush 窗口、`issue_closed` 前发布，在线行为不变。主规格新增
  `openspec/specs/hulane-work-item-lifecycle/spec.md`。

## [3.9.0] - 2026-10-19

### Added

- 执行纪律守卫（REQ-9，检测面移植自 affaan-m/ECC，MIT，轻量重写）：在编码行为
  那一刻全局强制三类纪律检查，不依赖 hulane 管理状态。①Bash 侧（guard.mjs
  进程内前置，纪律 deny 优先于白名单远端与令牌授权）：受保护 git 子命令
  （commit/push/merge/cherry-pick/rebase/am）的钩子绕过拦截——`--no-verify`
  及 `--no-v` 起无歧义前缀、commit `-n` 短旗标簇分析（`-an` 拦、`-mn` 不拦）、
  `-c`/`--config-env` 的 hook-redirect 覆盖、`git config` 持久写入
  `core.hooksPath`/`include.path`/`includeIf.*.path`、同命令行 `GIT_CONFIG_*`
  注入；`git commit`（`--amend` 除外）时暂存区卫生检查——密钥形状（占位符
  豁免）、debugger、console.log 命中即 deny（reason 含文件:行号）。②Edit/Write
  侧（hooks.json 新增 `Edit|Write` matcher 挂 discipline.mjs 薄入口）：修改
  磁盘已存在的 lint/formatter 配置（ESLint/Prettier/Biome/Ruff/Stylelint/
  markdownlint 全家族 + 两条通配，大小写不敏感）被拒——应修代码而非弱化检查
  配置；首创放行；构建/测试配置不在保护面。**行为收紧提示**：console.log
  与密钥/debugger 同权全 deny（ZCode 协议无 warning 通道），暂存内容不干净
  的 commit 会被拦；逃生口 `HULANE_DISCIPLINE_DISABLE`（逗号分隔子集
  `git-bypass,config-protection,commit-quality`）仅认 hook 进程环境，命令
  内联同名赋值不可自禁。主流程异常 fail-closed deny。已知 v2 缺口（heredoc/
  管道/sed 生成、`env -S` 传播、Bash 重定向改写配置、`--amend` 夹带）见
  `openspec/changes/archive/REQ-9/decisions.md`。

## [3.8.0] - 2026-10-14

### Added

- Gate A 白名单化（REQ-7）：开单同轮默认自动放行——`approval_source` 枚举扩为
  `issue_stop` | `pre_authorized` | `auto_intake`（schema 同步），编排者开单同轮以
  actor="orchestrator"、`patch.approval_source="auto_intake"`（evidence 引用用户
  本轮原话）应用 `approve_requirement` 直达 ready；用户原话含明确批准措辞时仍走
  `pre_authorized`（actor=human:<身份>）。停等白名单收窄为三种——risk_level=high
  （状态机强制）、Planner 报告需求歧义/scope_questions 未闭合、用户显式暂停；
  `spec_sync_required=true` 不再构成停等理由（pre_authorized 硬边界同步放宽为仅
  high 拒，特权单调性）。actor 诚实性由状态机强制：`auto_intake` 的 actor 必须
  恰为 "orchestrator"（出现 human:<身份> 形式反而抛错），`pre_authorized` 的
  actor 必须匹配 human:<身份> 形式。审批包（含 spec delta 全文）仍必须先发
  Issue 评论留痕，自动放行不豁免；`/hulane_approve` 保留为人工覆盖通道
  （issue_stop 语义不变），`approval_source` 写入通道收口与存量工单祖父回填
  不受影响，policy_skip 的 evidence 措辞从「批准人」改为「approval_source」。

## [3.7.3] - 2026-10-12

### Fixed

- `hulane_authorize_release` 远端加固不再假设默认分支名为 main：`remoteMainHead`
  改用 `git ls-remote --symref origin HEAD` 解析 origin 真实默认分支 HEAD（取
  第一条非 `ref:` 行；老版本 git 无 `--symref` 输出时按 main → master 顺序探测），
  SHA 校验对象从硬编码的 `refs/heads/main` 改为实际默认分支。默认分支为 master
  的仓库此前无法签发批量发版授权（恒报 "must equal the current origin/main
  HEAD"），首次批量发版即被阻。错误文案同步改为 "origin default-branch HEAD"
  以便区分补丁是否加载。新增测试锚定：纯 master 仓库可签发；远端同时存在陈旧
  main 时以 symref 默认分支为准，陈旧 main 不参与校验。

## [3.7.2] - 2026-10-12

### Fixed

- `hulane_open_work_item` 输入校验前置于建 Issue：提取 `validateWorkItemInput`
  纯函数（risk/title 枚举、size 枚举、small⇒low、运行时发版禁 skip、non-runtime
  必带 delivery_reason、small 恒不要求规格同步），`createWorkItem` 复用同一份
  逻辑。参数不合法时不再产生 GitHub Issue——此前「先建 Issue 后校验且失败无
  回滚」的顺序在 delivery_reason 一项上已累计留下六个孤儿 Issue。
- `hulane_open_work_item` 建 Issue 之后任何一步失败（标题改名/状态初始化/落盘
  同步）自动关闭刚创建的 Issue 并留回滚评论；回滚自身失败不掩盖原始错误，两条
  信息一并抛出。MCP server 进程内部的 gh 调用不经 agent 侧 PreToolUse 守卫，
  自动回滚可行。
- 新增 fake-gh PATH 垫片测试锚定两条路径：校验失败时 gh 零调用；中途失败时
  错误含回滚结果且调用序列含 `issue close`。

## [3.7.1] - 2026-10-10

### Changed

- 设计环节品质标准锚定 Awwwards / Webby Awards / FWA 获奖品质：`hulane-designer`
  产出前按该标准自检、每轮修订以逼近该标准为目标；`hulane-design-critic` 评分
  锚从"顶级工作室执行水准"升级为获奖作品水准（9 分通过线 = 可与获奖作品同台
  竞争），不再以普通内部工具或上一轮表现为参照。
- `hulane_record_specs_synced` 主规格校验收窄为 `spec_delta_dir` 触达的
  capability（与规格同步"只重写被触达 capability"的语义对齐），delta 目录在
  提交树里无 `specs/` 快照时回退全量校验保持保守；校验结果新增 `scope` 字段
  区分 `delta`/`all`，工具描述同步更新。

## [3.7.0] - 2026-10-06

### Added

- Gate A 单单预授权：用户在需求原话中明确批准（如「直接做」「预授权」）且工单
  `risk_level ∈ {low,medium}`、`spec_sync_required=false` 时，编排者开单同轮以
  `human:<身份>` actor 应用 `approve_requirement`（`patch.approval_source="pre_authorized"`，
  evidence 引用用户原话），跳过 Gate A 停等直达 ready 并直接续跑 worktree/Coder 流程；
  硬边界由状态机强制——高风险与规格工单永远拒绝预授权且状态不变，预授权也不得
  同轮豁免规格要求；`approval_source`（枚举 `issue_stop` | `pre_authorized`）进工单
  状态、schema 与投影，写入通道收口到 `approve_requirement` 单一事件（其余事件
  携带即抛 `Unsupported state patch field`），V3.7.0 前的存量工单由
  `normalizeWorkItem` 回填 `issue_stop` 不阻断流转。
- 轻量批量发版 `/hulane_release [vX.Y.Z]`：无工单直达 tag 发版。缺版本号停等用户
  补充（不猜测）；带版本号先汇报自上个 tag 以来的合并清单（git log + gh pr
  merged）并回显目标版本与 origin/main HEAD SHA，再签发令牌、在 main HEAD 打
  annotated tag 并推送、后台 watch tag 触发的镜像构建，Build Checker 五源核验
  （tag commit / Actions run / Release / GHCR digest / SBOM+provenance）后汇报
  Release URL 与 digest；全程零工单、零 `hulane_verify_delivery`、零工单状态写入，
  构建失败汇报 run URL 停等人工。
- 新第 14 个 MCP 工具 `hulane_authorize_release`：签发仓库级（不挂工单）release
  令牌，一次返回 tag 创建与 tag 推送两枚单次令牌；scope 钉死
  {version（严格 SemVer，可带/裸 v 前缀，规范形 vX.Y.Z）, sha（40 位）}，TTL
  10–600 秒（默认 120）；签发前远端加固——`git ls-remote` 校验 sha 必须等于
  origin/main 当前 HEAD、目标 tag 在远端不存在；tag 创建腿消费须同时点名钉死的
  tag 与钉死 commit SHA，tag 推送腿只放行显式 refspec
  `<annotated tag 对象 SHA>:refs/tags/<vX.Y.Z>` 推送（Gate A 裁决 #2 保
  annotated tag：tag 腿先建 annotated tag，推送 tag 对象本身，消费时三重验证
  ——对象为 annotated tag、即本地钉死版本之 tag 对象、解引用等于钉死 commit
  SHA，防轻量蒙混与改指向；简单 tag 名 refspec、多 refspec 夹带均回落拒绝）；
  裸 tag 写操作仍拒，既有工单 git-tag 令牌路径（building 态 + Gate C approved
  + merged_sha 点名）回归不变，普通分支推送继续走原工单令牌路径。
- 新 capability `hulane-release-workflow`（`openspec/specs/`），决策史归档于
  `openspec/changes/archive/REQ-5/`（proposal / delta / decisions，Gate A 批准人
  human:hutong236，2026-10-06）。

## [3.6.0] - 2026-10-04

### Added

- Native capability spec layer (OpenSpec-compatible): business repositories
  keep behavior baselines at `openspec/specs/<capability>/spec.md` (one H1
  `<capability> Specification`, `## Purpose`, `## Requirements`, every
  requirement a SHALL statement with at least one WHEN/THEN scenario; Chinese
  content allowed). `hulane-planner` reads the touched capabilities' main
  specs and returns `spec_sync_required` / `affected_capabilities` /
  `spec_delta_draft`, acceptance criteria are exported from the delta
  scenarios, and the delta's full text joins the Gate A approval package.
  `hulane-coder` parks the decision history at
  `openspec/changes/archive/<REQ-ID>/` and completes the delta-to-main-spec
  smart merge inside the implementation PR (ADDED appends, MODIFIED keeps
  untouched scenarios, REMOVED deletes the block, RENAMED renames; only
  touched capabilities are rewritten). `hulane-tester` reports a
  scenario-to-coverage matrix and `hulane-reviewer` reviews the
  diff-versus-delta behavior correspondence.
- New 13th MCP tool `hulane_record_specs_synced`: validates the
  `openspec/specs/` structure inside the exact `specs_commit_sha` commit tree
  through Git objects (not the working tree) and records the `specs_synced`
  self-loop event on `waiting_close` with `specs_commit_sha = merged_sha`;
  `hulane_transition` rejects `specs_synced` as a reserved event.
- New pure validator `scripts/lib/specs.mjs` (no IO) plus
  `templates/openspec/capability-spec.template.md` and `delta-spec.template.md`
  format anchors (agent reference only; never auto-installed into business
  repositories).
- Dogfood bootstrap: this repository's own new capability lives at
  `openspec/specs/hulane-spec-layer/spec.md` with the REQ-3 decision history
  archived at `openspec/changes/archive/REQ-3/` as the first real sample of
  the format.

### Changed

- State machine: `waiting_close` gains the `specs_synced` self-loop; the
  work-item state carries `spec_sync_required` (standard defaults true with
  Planner exemption for pure-infra/docs, small always false), `specs_synced`,
  `specs_commit_sha`, and `spec_delta_dir`. `issue_closed` and the Done
  invariant refuse spec_sync_required items without recorded sync evidence,
  and the evidence/exemption fields are write-restricted to their owning
  events (no patch bypass). `normalizeWorkItem` grandfathers pre-V3.6.0 items
  with `spec_sync_required: false` / `specs_synced: false`.
- Guard: `gh issue close` is rejected (token and state-verified paths share
  one assertion) while `spec_sync_required` is true and `specs_synced` is
  unrecorded — the spec-sync precondition is enforced by the state machine
  and the PreToolUse guard, not prompt discipline. No specs-sync-push
  authorization action was added.
- Obsidian projections expose the four new frontmatter fields and a
  `## 规格关联` skeleton (capability wikilinks, delta path, specs_commit_sha,
  sync status); existing note bodies are preserved on refresh.
- PR checks runner (template and repository copy, kept identical) gained an
  optional soft gate: `openspec validate --specs` runs only when an
  `openspec/` directory exists and the CLI is installed, otherwise it is
  skipped without failing.
- Orchestration (SKILL, `/hulane_dev`, `/hulane_approve`, `/hulane_resume`,
  `/hulane_status`, `/hulane_tag_approve`) and docs (root README, plugin
  README, FLOWCHARTS, workflow spec, V2 architecture, VALIDATION) updated for
  the spec layer; `hulane_open_work_item` accepts the optional
  `spec_sync_required` policy flag; marketplace validation expects 13 tools
  and guards the spec-layer wording/templates.

## [3.5.0] - 2026-10-04

### Added

- New `hulane-design-critic` subagent: an evaluation gate inside the page-design
  loop. The Primary Agent renders the approved-stage prototype to PNG with the
  session's browser tooling and dispatches the critic in a fresh context with
  only the screenshots plus one short paragraph of design intent — no code, no
  history. The critic scores the design out of 10 against a top-studio quality
  bar, actively penalizing AI tells (non-functional gradients/glows, redundant
  labels, over-decoration, default purple-gradient layouts), and returns tight,
  specific, actionable feedback plus a `revision_directive`. Scores below 9/10
  send the design back to `hulane-designer` for revision (at most 3 rounds);
  the score history is posted with the design spec as one GitHub Issue comment
  and mirrored into the projection, so Gate A reviews requirement, plan, page
  design and evaluation together — still no extra human stop. The critic is
  read-only (screenshots only), follows the session model, and never spawns
  subagents.

### Changed

- `hulane-designer` refactored around a Discover/Define/Deliver structure: the
  Orchestrator injects a random `seed_string` (`openssl rand -hex 8`) plus any
  human taste/inspiration references to break default aesthetic patterns (the
  derived direction is documented in a new 设计方向 spec section without
  revealing the seed); hard constraints now also require cutting everything
  that adds no value (no non-functional gradients/glows/decorations, prefer
  native or existing components, tighter copy); the designer accepts critic
  `revision_directive`s and revises surgically, reporting a per-round
  `revision_summary`. Output contract otherwise unchanged (designer_result /
  design_spec / deviations / prototype_path), keeping Gate A and downstream
  Coder/Tester/Reviewer integrations compatible.
- Orchestration (`hulane-development` SKILL.md) and docs (root README,
  FLOWCHARTS, workflow spec, plugin README, Obsidian template) updated for the
  design loop; roster grows from 6 to 7 subagents. Degradation path: when the
  session has no rendering capability the loop records
  `design_critic: skipped-no-renderer` and the single-pass design proceeds to
  Gate A as before.

## [3.4.0] - 2026-09-29

### Added

- New `hulane-designer` subagent: frontend page design as a first-class,
  pre-code stage. `hulane-planner` now returns `page_design_needed` and
  `design_targets` (true only for page-level frontend work — a new page, a
  layout/skeleton overhaul, or the repository's first use of an archetype;
  small intake items never trigger it). For triggered items the Primary
  Agent dispatches the designer before Gate A: it reads the repository's
  frontend UI guidelines, the design token sheet, and at most two
  same-archetype reference pages, then produces a structured Chinese design
  spec (at most 150 lines: 目标页与归型 / 分区布局 with a
  region-to-component/token mapping table / 交互与状态 including loading,
  empty, error and destructive-action confirmation / 文案要点 / 偏离声明)
  plus an on-demand self-contained HTML prototype (new pages or layout
  overhauls only, at most 2000 lines) parked in the git-excluded
  `.hulane/designs/<ID>.html`. The design spec is posted as a GitHub Issue
  comment so Gate A approves requirement, plan and page design together —
  no new state-machine state and no extra human stop; after approval the
  prototype ships with the implementation PR as `docs/designs/<ID>.html`.
  New visual vocabulary requires an explicit deviation declaration for the
  human Gate A decision; reviewer treats undeclared deviations from the
  approved design as blocking findings, and coder/tester/reviewer dispatch
  prompts now carry the approved design_spec. The designer runs on its own
  pinned model via the agent frontmatter `model:` field
  (`…/kimi-for-coding`) to spend design tokens on the Kimi plan instead of
  the main subscription; if that dispatch fails, the orchestrator falls
  back to the session model via the general-purpose agent and records
  `designer_model: session-fallback`.

## [3.3.1] - 2026-09-28

### Fixed

- MCP tool schemas now declare `additionalProperties: true` on nested object
  parameters (`hulane_transition` `patch`, `hulane_verify_delivery`
  `workflow_metadata`/`release_metadata`). The ZCode MCP client strips keys
  from nested objects whose schema lacks an explicit `additionalProperties:
  true`, so evidence patches (`pr_number`, `merged_sha`, …) arrived at the
  server empty and evidence-bearing transitions failed with errors like
  "pr_created requires a positive pr_number".

## [3.3.0] - 2026-09-26

### Added

- Backend Go code generation now goes through the companion
  `modern-go-guidelines` plugin (marketplace `goland-claude-marketplace`).
  `hulane-coder` gains the `Skill` tool and, on backend items, invokes the
  `modern-go-guidelines:use-modern-go` skill before writing or editing any
  Go file, applying its version-specific modern-Go guidance on top of the
  repository's own backend guidelines and the generic baselines from 3.2.0;
  when the skill is unavailable the coder records the absence in
  `known_risks` and continues. The orchestrator flow checks the skill at
  Coder dispatch — missing skill triggers a one-time user install hint
  plus an explicit fallback note in the dispatch prompt — and `/hulane_dev`
  repeats the check and recommendation at intake so the user can install
  during the Gate A stop. README documents the optional companion plugin.

## [3.2.0] - 2026-09-24

### Added

- Backend Go/Gin/GORM work items are now planned, implemented, tested and
  reviewed against the target repository's own backend guidelines document
  (in the CMDB repository, `docs/backend-guidelines.md`), mirroring the
  frontend UI integration from 3.1.0. `hulane-planner` derives backend
  acceptance criteria from it — layering boundaries, error wrapping and
  sentinel-error-to-status mapping, response envelope and pagination
  conformance, migration idempotency, audit coverage for write paths, and
  Swagger sync for API changes. `hulane-coder` reads the document first and
  keeps generic baselines even without it: handler/service/repository
  layering (no business logic or `*gorm.DB` in handlers), `%w` error
  wrapping matched via `errors.Is` (sentinel domain errors,
  `gorm.ErrRecordNotFound`), shared envelope/pagination helpers,
  transaction boundaries in the service layer, idempotent dialect-guarded
  migrations, and Swagger annotations in sync with any API change.
  `hulane-tester` runs the backend minimum gate (build/vet/gofmt/test plus
  route-guard tests where present) and flags API changes whose Swagger docs
  were not regenerated; `hulane-reviewer` checks backend diffs against the
  backend acceptance criteria. As anticipated when the frontend guidelines
  landed, every "frontend/UI" enumeration is generalized into a
  domain-category sentence (frontend UI, backend Go) across the four
  agents, `/hulane_dev`, the skill, and the work-item template, and the
  small lane now also admits small single-domain pure-backend changes
  (same structural exclusions: no schema/API/auth/data-path change, low
  risk). Wording stays repository-agnostic: a repository without such a
  document degrades gracefully (the planner notes it in `scope_questions`).

## [3.1.0] - 2026-09-24

### Added

- Frontend/UI work items are now planned, implemented, tested and reviewed
  against the target repository's own frontend UI guidelines document (in
  the CMDB repository, `docs/frontend-ui-guidelines.md`). `hulane-planner`
  reads the document before finalizing a frontend plan, classifies each
  affected page into its archetype (dashboard/list/tree/card-grid/canvas/
  settings), and derives UI conformance acceptance criteria from it —
  archetype skeleton, design-token-only colors, light/dark theme parity,
  and the accessibility baseline. `hulane-coder` reads the document first
  and keeps generic baselines even without it: no hardcoded hex/rgb colors,
  shared list-page pattern classes and the three-section skeleton, dark
  mode via token flips only, enumerated transition properties, scoped
  `:deep()` for component-library internals, and no prop mutation.
  `hulane-tester` adds hardcoded-color scans and frontend builds to its
  checks and reports purely visual baselines (theme parity, focus ring,
  reduced-motion) as human-confirmation items; `hulane-reviewer` checks
  frontend diffs against the UI acceptance criteria. The skill grounds
  small-lane inline plans in the same document and carries the UI criteria
  into dispatch prompts; `/hulane_dev` states the requirement at intake and
  the work-item template hints the UI coverage. Wording stays
  repository-agnostic: a repository without such a document degrades
  gracefully (the planner notes it in `scope_questions`).

## [3.0.1] - 2026-09-20

### Changed

- All user-facing plugin introductions are now written in Chinese: the
  marketplace and plugin descriptions, the five subagent descriptions, the
  skill `description`/`when_to_use`, and all 8 `/hulane_*` command
  descriptions. MCP tool descriptions and instruction bodies stay in
  English so the orchestration contracts remain byte-stable.

## [3.0.0] - 2026-09-20

### Changed

- **Breaking rename: the plugin `cmdb-dev` is now `hulane`.** The plugin
  directory, the marketplace name (`hulane-marketplace`), the MCP server
  (`hulane-control`), all 12 MCP tools (`hulane_*`), all 8 slash commands
  (`/hulane_*`), all 5 subagents (`hulane-*`), the skill
  (`hulane-development`), the state CLI (`hulane-state.mjs`), the PR-checks
  helper (`hulane-pr-checks.sh`), and the env vars (`HULANE_AUTH_TOKEN`,
  `HULANE_ENABLE_LEGACY_CLI`) use the new name. The rename removes the
  accidental CMDB coupling so the pipeline works in any project; the gates,
  the state machine, and the delivery verification are unchanged. Old
  `cmdb-dev` and new `hulane` install as separate plugins: uninstall the old
  one first, otherwise both guard hooks and MCP servers mount at once. See
  `hulane/docs/MIGRATION_hulane.md`.
- Repositories initialized by cmdb-dev 2.x keep running on the legacy
  `.cmdb-dev/` control directory. A shared `resolveControlDir` prefers
  `.hulane/` and falls back to `.cmdb-dev/` wholesale, so the PreToolUse
  guard, authorizations, worktrees, and the GitHub meta cache never lose
  track of in-flight items, and re-running init on a legacy repository does
  not fork state. Fresh initializations create `.hulane/`.
- GitHub Actions templates and their contracts move to `Hulane PR Checks` /
  `Hulane Build Image` (with `hulane-pr-checks.sh` and an optional
  `.github/hulane-ci.sh`), so each repository must rename its required
  status check once. During the transition `hulane_verify_pr_checks` accepts
  the old name via its `check_name` argument. New work items branch as
  `hulane/req-*` and label as `hulane:<state>`; recorded branches and
  existing issues keep theirs.
- The GitHub wire protocol is intentionally unchanged: state comments keep
  the `<!-- cmdb-dev-state:v2 -->` marker and the ` ```cmdb-state ` fence,
  and issue intake keeps `<!-- cmdb-dev-work-item:v2 -->`, so existing issue
  state comments stay readable without migration.

## [2.5.0] - 2026-09-20

### Added

- Gate B is now tiered by risk in both merge-guard modes: only `risk_level:
  high` stops at `waiting_human_merge`. Previously every
  control-plane-guarded private repository (GitHub Free without paid branch
  protection) forced ALL risk levels through human Gate B, making it a fixed
  per-item stop on those repositories. Low/medium-risk control-plane merges
  now complete automatically under the unchanged compensating controls —
  every reported PR check must succeed, the PR head SHA is persisted and
  pinned, and the merge command must carry `--match-head-commit`. High risk
  and manual override paths are unchanged.
- Issue close and PR merge no longer require a one-use `cmdb_authorize`
  token: the PreToolUse guard state-verifies them directly
  (`verifyStateAuthorization` reuses the exact `assertActionState` +
  `assertExecutionScope` checks token consumption performed). An item can
  only sit in `waiting_close`/`merging` after the state machine has verified
  all evidence, so the current state itself is the authorization, and the
  exemption is replay-proof (a successful operation moves the state on).
  Push and tag operations keep their explicit one-use tokens; per-item token
  ceremony drops from 3-4 calls to 1-2. Guard-contract violations were 96 of
  218 recorded errors, so every removed token round-trip also removes an
  error surface.
- Marketplace validation now locks the plugin version across all seven
  places it must appear (the three JSON files plus the README plugin table,
  the workflow spec header, the SKILL frontmatter, and the current CHANGELOG
  heading) and adds drift sentinels requiring the default delivery policy
  tokens (`delivery_required: false`, `skip_allowed: true`) in README,
  INSTALL, the workflow spec, and the SKILL. Two historical release-fix
  commits were caused by manual version sync misses.
- `CONTRIBUTING.md` now records the repository's development conventions
  (direct-to-main commits with Chinese conventional commits and `(VX.Y.Z)`
  suffix, the seven-place version lock, CHANGELOG requirements, pre-push
  checks, and the push-to-publish release channel) that previously lived
  only in `.zcode/plans/` session notes.

### Changed

- `VALIDATION.md` was rewritten to match reality (8 commands, 12 MCP tools,
  correct repository name `hutong-zcode-marketplace`) and now describes what
  validation actually verifies, including the new version-lock and
  policy-sentinel checks.
- Documentation synced with both behavior changes across the SKILL, the four
  affected commands, `BRANCH_PROTECTION.md`, `V2_ARCHITECTURE.md`, the
  workflow spec, README, and INSTALL; the duplicated batched-release
  mechanics in INSTALL now point at the workflow spec's Gate C section
  instead of restating it.

## [2.4.3] - 2026-09-18

### Added

- Worktree housekeeping after Done (new lifecycle step 16, plus the close
  paths of `/cmdb_approve`, `/cmdb_merge_approve`, `/cmdb_tag_approve`, and
  `/cmdb_resume`): once an item reaches `issue_closed`, the Orchestrator
  removes its merged worktree with plain `git worktree remove` (never
  `--force`; a dirty or locked worktree stays and is reported) followed by
  `git branch -d`. Forensics over 49 V2-flow sessions showed worktrees
  accumulating unboundedly — 38 leftovers forced the manual REQ-85 cleanup
  item, and 8 more accumulated within two days of that cleanup.

### Changed

- The skill's isolation section now pins the exact accepted shape of a
  protected command — one Bash call, working directory set directly on the
  tool, exactly one operation, fresh token for the matching action — with
  three literal examples (push, annotated tag naming the merged SHA, Issue
  close) and the rejection-recovery rule (re-issue `cmdb_authorize`, retry
  the single corrected command). Guard-contract violations were 96 of 218
  recorded errors (cwd indirection, unauthorized ordering, token misuse,
  batched operations).

## [2.4.2] - 2026-09-18

### Changed

- PR-check waiting is now asynchronous, mirroring the tag-build watch. The
  skill, `/cmdb_approve`, and `/cmdb_resume` no longer leave the wait between
  `pr_created` and `cmdb_verify_pr_checks` undefined — the gap that produced a
  6-minute blocking `gh run watch` in the REQ-122 v2.2.32 release session.
  While the check run is in progress the Orchestrator starts one background
  `gh run watch <run-id> --exit-status --interval 30` task, tells the user the
  checks are running, and ends the turn; a resume or `cmdb_status` finding the
  item `pr_checking` runs one `gh run list` query and re-arms the watch or
  proceeds straight to verification when the run has concluded.
- An early `/cmdb_tag_approve` issued while the item still sits at
  `waiting_human_merge` now counts as one explicit human confirmation covering
  Gate B plus Gate C: after `cmdb_verify_pr_checks` passes, the Orchestrator
  records `approve_merge`, performs one authorized
  `--match-head-commit` merge, records `pr_merged`, and continues the tag path
  in the same turn. Checks are never bypassed; previously this ordering forced
  the model to improvise the gate interpretation mid-session.

## [2.4.1] - 2026-09-16

### Fixed

- Authorization scope checks no longer reject protected operations when the
  control root or worktree path contains a symlink: both sides of the
  repository/worktree comparison are canonicalized with `realpath` before
  comparing, so git's resolved output (`/private/var/...` on macOS) matches
  the path recorded in state. This also un-breaks the three macOS-only test
  failures (authorization ×2, worktree ×1) that made every local tester gate
  fail while CI stayed green; test fixtures now build under the resolved
  temp path.

## [2.4.0] - 2026-09-15

### Added

- Small-change fast lane (`size: small`): trivial requests — pure
  frontend/UI or docs work, few expected files, no schema/API/auth/data-path
  change, low risk — skip the read-only planner subagent dispatch. The
  Orchestrator writes the planner summary, risk, delivery policy, and
  acceptance criteria inline and passes `size: "small"` to
  `cmdb_open_work_item`; the Issue body marks the fast lane. Everything else
  keeps `size: "standard"` with the full Planner analysis. If small-scope
  work balloons, the item patches back to `standard`. The state machine
  requires `size: small` to pair with `risk_level: low` and backfills
  `size: "standard"` for pre-existing items via `normalizeWorkItem`.

### Changed

- Skip-allowed items close themselves after merge. A new internal
  `policy_skip` transition (orchestrator actor, not in `HUMAN_EVENTS`) moves
  `waiting_tag_confirm → waiting_close` immediately after `pr_merged` when
  the persisted policy is `delivery_required: false` and
  `skip_allowed: true`, recording `tag_confirmation: "skipped_by_policy"`.
  Its authority is the Gate A approval that persisted the delivery policy —
  the transition refuses to fire without it, so the human who approved the
  requirement remains the authorizing party. This removes the third
  per-item human stop (`/cmdb_tag_approve <ID> skip`) that merely re-confirmed
  a policy already approved at Gate A. Human `approve_skip` remains as the
  manual override for items already parked at `waiting_tag_confirm` (for
  example a session resumed between merge and close), and every
  tag-delivery path (`approve_tag`, Gate C stop) is unchanged.

## [2.3.0] - 2026-09-09

### Changed

- Tag/image delivery no longer blocks the session on the image build. After
  the tag push the Orchestrator starts one background
  `gh run watch --exit-status` Bash task, tells the user the build is running,
  and ends the turn — the session stays usable for other work items while the
  build runs (up to 30 minutes). Build Checker is dispatched only once the run
  has concluded: either when the background-task notification arrives, or on a
  later resume that finds the item `building` and one `gh run list` shows the
  run finished. `cmdb-build-checker` never blocks or polls: a still-running
  build returns `build_result: running` with a re-dispatch recommendation.
  State machine, Gate C human confirmation, and the image evidence chain are
  unchanged; the persisted `building` state already supported this resume path.

## [2.2.0] - 2026-09-09

### Changed

- Release cadence is now on-demand and batched. The persisted delivery policy
  default flips to `delivery_required: false` + `skip_allowed: true`: a merged
  change closes as a human-confirmed skip instead of demanding a tag and image
  every time. `delivery_required: true` is reserved for items where the user
  explicitly asks to ship an image now. State machine, Gate C human
  confirmation, and the image evidence chain are unchanged. To ship a batch,
  open a small `maintenance` release item that only bumps the project version
  and confirm its tag — one verified image covers every accumulated merge,
  which respects GitHub free-plan quotas (Actions minutes, GHCR storage) on
  private repositories.
- The tag-triggered image workflow is adapted to free-plan limits: the Docker
  layer cache moves from a GHCR `buildcache` image (private Packages storage)
  to the free, auto-evicted GitHub Actions cache; the redundant `sha-*` image
  tag is dropped; the delivery-metadata artifact retention drops from 90 to 7
  days (the Release asset stays the permanent copy); the job timeout drops
  from 60 to 30 minutes so a hung run burns fewer billable minutes.
- Delivery-policy wording synced across the skill, `/cmdb_dev`,
  `cmdb-planner`, the Obsidian work-item template, and all documentation.

## [2.1.0] - 2026-09-07

### Changed

- Execution-time optimizations across the delivery pipeline. The tag-triggered
  image workflow is a single job with Docker layer caching (registry-backed
  `buildcache` ref on GHCR); PR checks gain npm/Go/pip caches, Buildx, and a
  GHA-cached Docker build. Neither template changes its gate semantics.
- `syncItemToGitHub` drops from five serial `gh` calls per transition to a
  steady-state two (label edit + comment PATCH) using a non-canonical
  `.cmdb-dev/github-meta.json` accelerator that caches the managed comment id
  and last-synced label; first sync, meta loss, or a 404 fall back to the
  conservative full path, which keeps the remote-revision guard and now lists
  only the first comment page before paginating.
- Slash gate commands (`/cmdb_approve`, `/cmdb_merge_approve`,
  `/cmdb_tag_approve`) refresh from GitHub only when resuming or in doubt; a
  transition performed in the same session is already revision-guarded.
  `/cmdb_init` no longer runs a second preflight.
- Tester and Reviewer are dispatched in parallel after the Coder completes
  (Reviewer is read-only, so the single-writer rule holds); the state machine
  is unchanged and `review_approved` still requires passed tests.
- Build Checker waits for the image build with one blocking
  `gh run watch --exit-status` call instead of repeated polling turns.
- `cmdb_status` live facts query image runs only for
  building/waiting_close/done.

## [2.0.1] - 2026-09-06

### Fixed

- PreToolUse guard no longer mistakes `push`/`tag` words inside `git commit`
  message bodies for protected operations: `-m`/`-am`/`--message` message
  arguments are stripped before segmented scanning. Message bodies containing
  command substitution stay visible to the guard (fail closed), except for the
  pure-data `$(cat <<EOF ...)` form. The push allowlist and the cd/-C check now
  operate on the stripped text as well, so message content can neither feed the
  allowlist nor trip the one-operation-per-call rule.

## [2.0.0] - 2026-08-31

### Added

- Bundled `cmdb-control` stdio MCP server with 12 typed workflow tools.
- Private-repository merge guard that verifies the successful workflow and
  exact PR head SHA without requiring paid GitHub branch protection.
- Dual-era MCP support for the current 2026-07-28 protocol and legacy ZCode
  clients.
- Session context injection, false-completion Stop guard, deterministic
  projection writer, and repository initializer.

### Changed

- Slash commands now orchestrate through MCP instead of hand-editing state or
  invoking the state CLI directly.
- GitHub Issue machine state is the canonical workflow record; local JSON and
  Markdown are rebuilt caches/projections.

### Security

- MCP inputs are validated server-side and plugin subagents have no MCP control
  tools in their exhaustive tool lists.
- Control-plane merges always require human Gate B and a merge command pinned
  with `--match-head-commit`; public repositories still require GitHub-side
  enforcement.

## [1.4.0] - 2026-08-31

### Added

- Strict SemVer and default-branch ancestry validation for image tags.
- BuildKit SBOM/provenance, immutable delivery metadata artifact, and matching
  GitHub Release asset.
- Cross-source delivery verifier for workflow, Release, GHCR digest, and merged
  commit evidence.

### Changed

- Image names are normalized to lowercase for GHCR.
- A successful Actions run is no longer sufficient to record image delivery.

## [1.3.0] - 2026-08-31

### Added

- Per-Work-Item Git worktree isolation.
- State-aware PreToolUse guard with short-lived, single-use authorization for
  push, tag, PR merge and Issue close operations.
- A three-round automatic rework budget with deterministic blocking.

### Changed

- Coder, Tester and Reviewer are pinned to the recorded worktree path.
- State cache discovery now resolves the shared control root from linked
  worktrees.

## [1.2.0] - 2026-08-31

### Added

- Executable Work Item state machine and JSON Schema.
- GitHub Issue state-label and machine-comment persistence protocol.
- Local state cache with atomic writes and GitHub hydrate/sync commands.
- Tests for human gates, delivery policy, image evidence and state comments.

### Changed

- GitHub state is durable; local Markdown and JSON are projections/caches.

## [1.1.0] - 2026-08-31

### Added

- Mandatory pull-request checks template with repository-aware test discovery.
- Branch-protection operating standard and a stable required-check name.

### Changed

- Missing PR checks now block merge instead of being treated as optional.
- `/cmdb_init` installs PR checks separately from the tag-only image workflow.

## [1.0.5] - 2026-08-31

### Security

- Restrict image-delivery `skip` to work items explicitly classified as not
  requiring a runtime image.
- Remove the manual image-workflow dispatch path that could bypass Gate C.

### Fixed

- Add the missing `waiting_human_merge` Obsidian board column.
- Use repository-root-relative Obsidian links consistently.
- Exclude only plugin-managed projection directories instead of all `plan/`.
- Replace stale installation documentation and remove tracked macOS metadata.

### Added

- Marketplace validation script and GitHub Actions validation workflow.
- MIT license and repository hygiene configuration.

## [1.0.4] - 2026-08-31

- Added mandatory post-merge Tag/image confirmation Gate C.
- Added `/cmdb_tag_approve` with explicit tag and `skip` paths.
