# BUG-24 Delta：批准范围的 delta 全文快照

批准来源：Issue #35 评论 7364146923（Gate A 审批包）。授权倾向：merge --continue 复用
BUG-21 两侧父版本归属；cherry-pick/revert --continue 实测后决定是否同款两侧归属；
rebase --continue 按非合并整文件扫描（不造新豁免）；触发判定扩展保持单操作计数、
引号外锚定等既有解析硬化语义不变。实测数据与定案见 `decisions.md`。对
`openspec/specs/hulane-execution-discipline/spec.md` 的「提交内容卫生检查」一条需求做
MODIFIED 替换——正文改写触发与归属条款、新增五个场景，原八个 scenario 逐字保留。
以下为该 delta 的逐字快照，主规格智能合并以此为准（替换后的主规格该条需求与下文
对应块逐字一致）。

## MODIFIED Requirements

### Requirement: 提交内容卫生检查

hulane SHALL 在 Bash PreToolUse 遇 `git commit`(含 --amend 时本检查不生效)或同样落一次提交的四种 `--continue` 收尾形态(`git merge --continue`、`git cherry-pick --continue`、`git revert --continue`、`git rebase --continue`;不含 `--continue` 的 merge/cherry-pick/revert/rebase 不触发本检查)时读取暂存区(`git diff --cached --name-only --diff-filter=ACMR`、`git show :<path>`,仅 .js/.jsx/.ts/.tsx/.py/.go/.rs,文件数与扫描总量有界),检测密钥形状(sk-ant-/sk-/ghp_/AKIA 前缀 + api[_-]?key 赋值两形态,占位符豁免:process.env.N 整值、${...}、<...> 整值及显式占位词白名单)、debugger 语句、console.log。命中任一 SHALL deny;暂存区为空或无可检文件 SHALL 放行。落提交进行中(冲突解决后待收尾,存在可解析的另一侧状态:合并 MERGE_HEAD、拣选 CHERRY_PICK_HEAD、还原 REVERT_HEAD 的父版本)时,只有暂存内容里 HEAD 与该另一侧对应文件都不存在的行 SHALL 视为本次提交写入的行并参与检测——任一侧已有的行 SHALL NOT 触发拦截;判定不可得时 SHALL 按非合并提交处理(rebase 进行中无上述状态文件,`git rebase --continue` 按整文件扫描,刻意不造新豁免)。.mjs SHALL NOT 纳入检测面:BUG-23(2026-12-03)数据定案——本仓 46 个 .mjs 的行规则命中面全部是守卫自身规则文本与测试夹具字面量(其余文件 0 行真实调试残留),纳入后非合并提交触碰守卫源码、其测试与记账文件即被整文件扫描误拦,排除理由与数据见归档 decisions。commit message 校验与 linter 调用明确不在本检查内。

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

#### Scenario: merge --continue 触发两侧归属检查
- WHEN 合并冲突解决后执行 `git merge --continue`(MERGE_HEAD 收尾时仍在)
- THEN 行为与 `git commit` 一致:另一侧带入的既有行 allow,解决时新写入两侧都不存在的违规行 deny 并指明文件与暂存区行号

#### Scenario: cherry-pick --continue 触发两侧归属检查
- WHEN 拣选冲突解决后执行 `git cherry-pick --continue`(CHERRY_PICK_HEAD 可解析)
- THEN 被拣提交带入的既有行 allow(另一侧取被拣提交),解决时新写入 HEAD 与被拣提交两侧都不存在的违规行 deny

#### Scenario: revert --continue 触发两侧归属检查
- WHEN 还原冲突解决后执行 `git revert --continue`(REVERT_HEAD 可解析),暂存内容含被恢复的既有违规行
- THEN 被恢复行 allow(另一侧取 REVERT_HEAD 的父版本——实测恢复行不在被还原提交的树里),解决时新写入的违规行 deny

#### Scenario: rebase --continue 按整文件扫描
- WHEN 变基停在 pick 冲突(无 MERGE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD),解决后执行 `git rebase --continue`
- THEN 按非合并整文件扫描,暂存内容中的既有违规行同样 deny(刻意不造新豁免)

#### Scenario: 非 --continue 形态不触发
- WHEN `git merge`、`git cherry-pick <提交>`、`git revert <提交>`、`git rebase`(不含 --continue)
- THEN 本检查不生效
