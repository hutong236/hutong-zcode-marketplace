# Hulane 项目：ZCode AI 研发流水线规范

**版本：** V3.18.0

**日期：** 2026-12-13

**适用范围：** Hulane 项目研发

## 1. 核心架构

```mermaid
flowchart TD
  U["用户 / 人工 Gate"] --> O["ZCode Primary Agent"]
  O --> M["hulane-control MCP"]
  O --> W["受限 Subagents"]
  M --> G["GitHub 事实源"]
  W --> G
  G --> D["Actions + GHCR + Release"]
  M --> P["本地缓存 / Obsidian 投影"]
```

V2 将职责分成四层：

| 层 | 职责 |
| --- | --- |
| Primary Agent | 唯一 Orchestrator；理解命令、调度 Worker、呈现人工 Gate |
| `hulane-control` MCP | 状态迁移、GitHub 同步、worktree、一次性授权、交付证据核验 |
| Subagents | Planner / Designer / Design Critic / Coder / Tester / Reviewer / Build Checker 的有界工作 |
| Hooks | Session 注入约束、PreToolUse 保护敏感操作、UserPromptSubmit 注入额度续跑提示、Stop 阻止虚假 Done |

Subagent 不得启动 Subagent，也没有 MCP 控制面工具。

## 2. 事实源与投影

优先级：

```text
GitHub Issue 机器状态 + PR/Actions/GHCR 实际事实
> Git branch/commit
> .hulane/state.json 本地缓存
> plan/ Markdown 只读投影
> AI 推断
```

GitHub Issue 评论包含 `cmdb-dev-state:v2` 机器块，状态标签为
`hulane:<state>`。`.hulane/state.json` 和 `plan/` 均可从 GitHub 恢复，
不得反向覆盖更新的 GitHub 状态。

## 3. Issue 先于编码

`/hulane_dev` 的固定顺序：

1. `hulane_preflight`；
2. Primary Agent 做小修判定：纯前端/文档、预期改动文件很少、不碰
   schema/API/认证/数据链路且 `risk_level: low` 的请求记为
   `size: small`,由 Primary Agent 内联产出计划摘要与验收标准；
   其余派发只读 Planner,记为 `size: standard`。小修条目若在编码
   阶段膨胀越界,patch 回 `standard` 并按常规纪律继续;
3. `hulane_open_work_item` 先创建 GitHub Issue；
4. 用 Issue Number 生成 `REQ-<number>` 或 `BUG-<number>`；
5. 写入状态与投影；
6. 落在 `waiting_approval`，随后按第 4 节 Gate A 处置:同轮自动放行,或白名单
   三种情形停等。

Gate A 前禁止创建开发 worktree、修改业务代码、创建 PR 或合并。

页面级前端工单（planner 标记 `page_design_needed: true`）在 Gate A 前走
设计回环：orchestrator 生成种子串并收集人工品味参考，派发只读
`hulane-designer`（钉在 Kimi）产出设计说明与按需原型（`.hulane/designs/`，
git 排除）；原型由 orchestrator 渲染截图后派 `hulane-design-critic` 在全新
上下文中只看图按 Awwwards/Webby/FWA 获奖品质打分（/10），低于 9 分按
具体修改指令回炉，最多 3 轮；评分历史随设计说明一并进 Gate A 审批包，
不新增人工停点。会话无渲染能力时注明 `skipped-no-renderer` 降级为单趟设计。

## 4. 人工 Gate

### Gate A：需求批准

```text
/hulane_approve REQ-123
```

开单同轮默认自动放行：开单完成后，编排者在同一轮应用 `approve_requirement`，
默认 actor 为 `orchestrator`、`patch.approval_source="auto_intake"`、evidence
引用用户本轮原话，工单不停等直达 `ready`；用户原话含明确批准措辞
（如「直接做」「预授权」）时改用 `human:<身份>` actor 与
`patch.approval_source="pre_authorized"`（evidence 引用该批准原话与日期）。
无论走哪条同轮通道，审批包（需求、方案、页面设计含评分历史、spec delta
全文或摘要+路径）都作为一条 GitHub Issue 评论先行发布留痕，自动放行
不豁免该评论。

仅三种白名单情形维持 STOP、等待 `/hulane_approve`（人工覆盖通道，记录
`approval_source="issue_stop"`）：① `risk_level=high`——该硬边界由状态机
强制，高风险工单的同轮放行事件直接抛错、状态不变；② Planner 报告需求
歧义或 scope_questions 未闭合；③ 用户明说「等我确认」等显式暂停。
`spec_sync_required=true` 不再构成停等理由（规格同步前置仍在关单前由状态机
与守卫双层强制）。actor 诚实性由状态机强制：`auto_intake` 的 actor 必须恰为
`orchestrator`，`pre_authorized` 的 actor 必须匹配 `human:<身份>` 形式，
错配即抛错。批准落地后才创建 `.hulane/worktrees/REQ-123` 和独立分支；
V3.7.0 前的存量工单由 normalizeWorkItem 回填 `issue_stop`。

### Gate B：高风险合并

破坏性迁移、数据删除/覆盖、认证权限、不兼容 API、影响既有数据的唯一性
规则和大范围破坏性批处理均默认高风险：

```text
/hulane_merge_approve REQ-123
```

Gate B 不能绕过 PR 工作流检查。不具备付费分支保护的私有仓库统一使用
控制面校验,且 Gate B 按风险分级,与公开仓库一致:低/中风险在控制面
补偿控制(全部上报检查成功 + 固定 PR Head SHA + `--match-head-commit`)
下自动合并,高风险仍必须经过 Gate B。

### Gate C:Tag / 镜像交付

合并后进入 `waiting_tag_confirm`:

```text
/hulane_tag_approve REQ-123 v2.1.0
/hulane_tag_approve REQ-123 skip
```

Gate C 的人工停等只服务于出镜像的条目。`Planner` 已持久化
`delivery_required: false` 且 `skip_allowed: true` 的条目——这是默认
策略——在 `pr_merged` 之后由 orchestrator 立即发出 `policy_skip`
(证据引用 Gate A 批准记录:Issue 号、approval_source、delivery_reason),
自动进入关单流程,不再等待人工确认。
该停等与人工 `approve_skip` 命令保留为手动覆盖路径,适用于条目已停在
`waiting_tag_confirm` 的场景(例如会话在合并与关单之间中断)。

默认策略为发布按需批量进行,不要求每次合并都打 tag 发版,以适配
GitHub 免费套餐的 Actions 分钟数与 GHCR 存储配额。仅当用户明确要求
本次出镜像时,才以 `delivery_required: true` 立项并在其 Gate C 打
tag。要发一批累积改动时,直接运行 `/hulane_release vX.Y.Z` 轻量发版:
一次人工确认、零工单——命令先汇报自上个 tag 以来的合并清单并回显
目标版本与 origin/main HEAD SHA,`hulane_authorize_release` 据此签发
钉死 version+SHA 的两枚单次令牌(创建 tag 与推送 tag 各一枚,签发前
用 `git ls-remote` 校验 SHA 必须等于 origin/main 当前 HEAD 且目标 tag
远端不存在),在 main HEAD 打 annotated tag 并以显式 refspec
`<tag对象SHA>:refs/tags/<vX.Y.Z>` 推送 annotated tag 对象(消费时验证
annotated + 解引用绑定钉死 commit;简单 tag 名 refspec 不放行)触发镜像
构建;构建
核验由 Build Checker 对 GitHub 原生记录(Release、Actions run、GHCR
digest)完成,全程不创建任何工单、不写任何工单状态,也不再开
maintenance 发布工单走全流程。

Coder → Tester/Reviewer 之间没有额外人工 Gate;Coder 完成后同一轮并行派发 Tester 与 Reviewer(Reviewer 只读,不违反单 worktree 单写者),两侧结果齐备才推进,任一失败按返工环回到 Coder 并重新并行派发。

## 5. 状态机

```mermaid
stateDiagram-v2
  [*] --> waiting_approval
  waiting_approval --> ready: approve_requirement
  ready --> planning: worktree_create
  planning --> doing: plan_complete
  doing --> testing: code_complete
  testing --> doing: tests_failed
  testing --> review: tests_passed
  review --> doing: changes_requested
  review --> pr_open: review_approved
  pr_open --> pr_checking: pr_created
  pr_checking --> doing: checks_failed
  pr_checking --> merging: low/medium risk
  pr_checking --> waiting_human_merge: high risk
  waiting_human_merge --> merging: approve_merge
  waiting_human_merge --> doing: checks_failed
  merging --> doing: checks_failed
  merging --> merging: checks_passed（BUG-18 重钉）
  merging --> waiting_tag_confirm: pr_merged
  waiting_tag_confirm --> building: approve_tag
  waiting_tag_confirm --> waiting_close: approve_skip
  waiting_tag_confirm --> waiting_close: policy_skip
  building --> waiting_close: image_verified
  waiting_close --> waiting_close: specs_synced
  waiting_close --> done: issue_closed
```

任意非终态可因证据充分的异常进入 `blocked`。`tests_failed`、
`changes_requested`、`checks_failed` 合计自动返工最多 3 轮；下一次失败必须
阻塞并等待人工处理。`checks_failed` 可发自
`pr_checking`/`waiting_human_merge`/`merging` 三个合法源状态。

`specs_synced` 是 `waiting_close` 上的自环事件：spec_sync_required 工单在
合并后、关单前必须经 `hulane_record_specs_synced` 对 merged_sha 提交树校验
spec delta 触达的 capability 主规格（delta 目录无 specs/ 快照时回退全量）
并记录 `specs_commit_sha = merged_sha`；未记录时
`issue_closed` 与 Done 被状态机拒绝，`gh issue close` 被 PreToolUse 守卫拒绝
（双层强制）。small 工单恒 `spec_sync_required: false`，standard 默认 true
（纯基建/纯文档由 planner 显式豁免并记录原因），V3.6.0 前的存量工单由
normalizeWorkItem 祖父回填 false。

## 6. 独立 worktree 与权限护栏

每个 Work Item 固定使用：

```text
.hulane/worktrees/<ID>
branch: hulane/<lowercase-id>
```

Coder、Tester、Reviewer 必须验证收到的路径，只在该 worktree 工作。

以下 shell 操作由 PreToolUse Hook 保护：

- `git push`；
- git tag 创建/修改/删除；
- `gh pr merge`；
- `gh issue close`。

`git push` 与 git tag 创建/修改/删除在操作前调用 `hulane_authorize`，令牌绑定
Work Item、状态修订、动作和过期时间，只能使用一次。`gh pr merge` 与
`gh issue close` 由 guard 按当前状态自证放行——merge 要求条目处于
`merging` 态、命令点名 PR 号并固定已核验的 PR Head SHA,close 要求条目
处于 `waiting_close` 态、命令点名 Issue 号——状态机到达这两个状态前已
完成全部证据校验,操作成功后状态即离开,重放被拒。每个 Bash 调用只允许
一种受保护动作。

## 7. PR 质量门

PR Body 使用 `Refs #<issue>`，不得使用 `Closes` / `Fixes`，避免合并时过早
关闭 Issue。所有合并都必须满足：

- `Hulane PR Checks / verify` 明确成功；
- Tester passed、Reviewer approved；
- 没有合并阻塞项。

缺失、pending、skipped、neutral、cancelled、timed out 或 failed 均不得合并。

合并守卫有两种：

1. `github_required_checks`：公开仓库或付费计划由 GitHub 服务端强制
   必需检查；
2. `control_plane_verified`：GitHub Free 私有仓库由
   `hulane_verify_pr_checks` 核对成功检查和精确 Head SHA，并要求 PR 上
   全部上报检查成功。

两种守卫下 Gate B 规则一致：低/中风险自动合并，高风险停在 Gate B；
合并命令必须携带 `--match-head-commit <SHA>`。

第二种模式保护通过插件执行的合并，但无法阻止管理员在 GitHub 页面手工
绕过。需要服务端不可绕过保证时仍需 GitHub 付费分支保护。

## 8. 可验证镜像交付

Tag 只接受严格 `vMAJOR.MINOR.PATCH`（可带合法 prerelease），且 Tag commit
必须属于当前默认分支。`Hulane Build Image`：

- 将 GHCR image 名转换为小写；
- 构建并推送镜像；
- 生成 SBOM 和 maximum provenance；
- 上传 `hulane-delivery-<tag>` Actions artifact；
- 将同一 `delivery-metadata.json` 发布到 GitHub Release。

Build Checker 必须独立核对：

1. Work Item merged SHA；
2. Actions artifact 元数据；
3. GitHub Release 元数据；
4. GHCR package/remote manifest 的不可变 `sha256:` Digest；
5. SBOM 与 provenance attestation 的独立 `sha256:` manifest Digest。

日志或 workflow success 单独不足以证明交付。只有
`hulane_verify_delivery` 接受全部一致证据后，才能记录 `image_verified`。

## 9. MCP 工具

| 工具 | 用途 |
| --- | --- |
| `hulane_preflight` | 只读检查 Git/GitHub/保护规则/工作流 |
| `hulane_initialize` | 初始化状态、投影和 Actions 模板 |
| `hulane_open_work_item` | Issue-first 创建工单 |
| `hulane_transition` | 执行单个有证据的状态事件 |
| `hulane_status` / `hulane_validate` | 刷新和验证状态 |
| `hulane_sync` / `hulane_hydrate` | GitHub 与本地缓存同步 |
| `hulane_worktree_create` | 创建独立 worktree 并记录路径 |
| `hulane_verify_pr_checks` | 核对 PR Head/检查并选择 GitHub 或控制面守卫 |
| `hulane_authorize` | 发放一次性敏感操作令牌 |
| `hulane_authorize_release` | 签发仓库级 release 令牌对（tag 创建 + tag 推送，单次、钉死 version+SHA） |
| `hulane_verify_delivery` | 交叉核验完整供应链证据 |
| `hulane_record_specs_synced` | 校验 merged_sha 树内 delta 触达的主规格（无快照回退全量）并记录 specs_synced |
| `hulane_quota_resume` | 仅 BigModel coding plan 的 GLM 会话启用：派发前额度预检（读密钥当场提示、调额度接口），额度不足则暂停并上后台定时器，到点唤醒后再查一次额度自动续跑；接口、密钥失败一律降级为照常派发 |

MCP stdio server 同时支持当前 `2026-07-28` 发现协议和旧版初始化协议。

插件共挂 4 个 Hook 事件：`SessionStart`（注入当前状态与额度续跑断点提示）、
`PreToolUse`（Bash 特权守卫与执行纪律守卫、Edit/Write 检查配置保护）、
`UserPromptSubmit`（额度续跑断点提示）、`Stop`（阻止虚假 Done）。

## 10. Slash Commands

```text
/hulane_check
/hulane_init
/hulane_dev <自然语言需求或 Bug>
/hulane_approve <REQ-xxx/BUG-xxx>
/hulane_merge_approve <REQ-xxx/BUG-xxx>
/hulane_tag_approve <REQ-xxx/BUG-xxx> [vX.Y.Z|skip]
/hulane_release [vX.Y.Z]
/hulane_status [REQ-xxx/BUG-xxx]
/hulane_resume <REQ-xxx/BUG-xxx>
```

命令只负责 Primary Agent 编排；状态和权限动作均通过 MCP 控制面。

## 11. Definition of Done

通用条件：Requirement approved、Coder completed、Tester passed、Reviewer
approved、PR workflow checks passed、merge guard verified、PR merged、Issue closed、
规格同步完成（记录 `specs_synced` 且 `specs_commit_sha = merged_sha`，或工单
被豁免/small/存量祖父）。

运行时交付还必须具备：人工 Gate C、严格 SemVer Tag、merged SHA 一致、GHCR
Digest 一致、Release 元数据一致、SBOM verified、provenance verified。

非运行时 skip 路径必须具备：Planner 持久化允许、`build_status:
skipped`,且满足其一——Gate A 已批准的持久化策略下由 `policy_skip`
自动应用,或人工 Gate C 以 `approve_skip` 显式确认。

## 12. 项目边界

本流程负责需求 → Issue → Code → Test → Review → PR → Merge → Tag → Image。
不负责 Kubernetes 部署、生产上线、生产验证或生产回滚。

## 13. 官方参考

- <https://zcode.z.ai/en/docs/plugin>
- <https://zcode.z.ai/en/docs/mcp-services>
- <https://zcode.z.ai/en/docs/hooks>
- <https://zcode.z.ai/en/docs/subagents>
- <https://modelcontextprotocol.io/specification/2026-07-28>
