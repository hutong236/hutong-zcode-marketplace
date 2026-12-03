# BUG-23 Delta：数据定案后的 delta 全文快照

批准来源：Issue #34 评论 7364146428（2026-12-03 Gate A 审批包，auto_intake 材料，
用户 2026-12-03 指令「3.全部开单」）。审批包未携带固定 delta 文本，授权 Coder
「先拿数据再定案，在 A/C 内按数据定」；定案为 C（不纳入 .mjs，数据见
`decisions.md`）。行为零改动，delta 只做规格记账：对
`openspec/specs/hulane-execution-discipline/spec.md` 的「提交内容卫生检查」一条需求
做 MODIFIED 替换——正文补 .mjs 刻意排除的裁决句、新增场景「.mjs 暂存内容不在检测面」，
原七个 scenario 逐字保留。以下为该 delta 的逐字快照，主规格智能合并以此为准
（替换后的主规格该条需求与下文对应块逐字一致）。

## MODIFIED Requirements

### Requirement: 提交内容卫生检查

hulane SHALL 在 Bash PreToolUse 遇 `git commit`(含 --amend 时本检查不生效)时读取暂存区(`git diff --cached --name-only --diff-filter=ACMR`、`git show :<path>`,仅 .js/.jsx/.ts/.tsx/.py/.go/.rs,文件数与扫描总量有界),检测密钥形状(sk-ant-/sk-/ghp_/AKIA 前缀 + api[_-]?key 赋值两形态,占位符豁免:process.env.N 整值、${...}、<...> 整值及显式占位词白名单)、debugger 语句、console.log。命中任一 SHALL deny;暂存区为空或无可检文件 SHALL 放行。合并进行中(存在 MERGE_HEAD)时,只有暂存内容里 HEAD 与 MERGE_HEAD 两侧对应文件都不存在的行 SHALL 视为本次提交写入的行并参与检测——任一侧已有的行 SHALL NOT 触发拦截;MERGE_HEAD 判定不可得时 SHALL 按非合并提交处理。.mjs SHALL NOT 纳入检测面:BUG-23(2026-12-03)数据定案——本仓 46 个 .mjs 的行规则命中面全部是守卫自身规则文本与测试夹具字面量(其余文件 0 行真实调试残留),纳入后非合并提交触碰守卫源码、其测试与记账文件即被整文件扫描误拦,排除理由与数据见归档 decisions。commit message 校验与 linter 调用明确不在本检查内。

#### Scenario: 暂存密钥被拦
- WHEN 暂存 .ts 含 `sk-ant-xxxx...`(20+ 位)或 AKIA 形状或 `api_key = "real9secret"`
- THEN deny,reason 指明文件与行号

#### Scenario: 占位符豁免
- WHEN `apiKey: "REPLACE_ME"` 或 `api_key: process.env.API_KEY`
- THEN allow

#### Scenario: debugger 与 console.log 被拦
- WHEN 暂存 .py 含 debugger 或 .ts 含非注释 console.log
- THEN deny

#### Scenario: --amend 豁免
- WHEN `git commit --amend --no-edit`
- THEN 本检查不生效

#### Scenario: 非 checkable 扩展与空暂存放行
- WHEN 暂存仅 .md 或空
- THEN allow

#### Scenario: 合并提交不误拦既有行
- WHEN 合并进行中(MERGE_HEAD 存在),暂存 .ts 含来自 MERGE_HEAD 一侧的既有非注释 console.log(如合并 main 时带入的 main 自带调试输出)
- THEN allow

#### Scenario: 合并冲突解决时新写入的违规行仍拦
- WHEN 合并进行中,冲突解决时新写入 HEAD 与 MERGE_HEAD 两侧都不存在的 console.log / debugger / 密钥形状行
- THEN deny,reason 指明文件与暂存区行号

#### Scenario: .mjs 暂存内容不在检测面
- WHEN 暂存仅 .mjs,即使含非注释 console.log / debugger / 密钥形状行
- THEN allow(扩展名清单刻意不含 .mjs,BUG-23 数据定案)
