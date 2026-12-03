# BUG-24 Proposal：纪律守卫不扫 --continue 类提交——四种收尾形态补触发与行归属

## What

`git merge --continue` / `git cherry-pick --continue` / `git revert --continue` /
`git rebase --continue` 与 `git commit` 一样落一次提交，但 discipline.mjs 的
COMMIT_TRIGGER 只认 `git commit`（--amend 豁免）——冲突解决新写入的
console.log/debugger/密钥行可整段绕过提交内容卫生检查。落地：

1. **触发判定扩展**：四种 `--continue` 收尾形态与 `git commit` 同触发。新增
   CONTINUE_TRIGGER（`\bgit\s+(?:merge|cherry-pick|revert|rebase)\s[^;&|\n]*--continue\b`），
   与 guard.mjs `containsGitSubcommand` 同一锚定风格（旗标可乱序、引号剥除后照匹配）；
   普通不带 `--continue` 的 merge/cherry-pick/revert/rebase 不触发；--amend 豁免、
   单操作计数等既有解析硬化语义不动。
2. **行归属扩展**（BUG-21 两侧父版本归属的泛化）：合并 MERGE_HEAD 原样；拣选另一侧取
   CHERRY_PICK_HEAD（被拣提交的树就是带入内容来源）；还原另一侧取 REVERT_HEAD 的
   父版本（实测恢复行不在被还原提交的树里，取 REVERT_HEAD 本身会把干净恢复的违规行
   整批误拦）；rebase 进行中实测无任何状态文件，按非合并整文件扫描（不造新豁免）。
   归属按仓库状态判定而非命令文本：拣选/还原现场用普通 `git commit` 收尾同样走两侧归属。
3. **规格「提交内容卫生检查」MODIFIED**：正文改写触发与归属条款，新增 5 个场景，
   原 8 个场景（含 BUG-23 的 .mjs 场景）逐字保留。
4. **test/discipline.test.mjs**：四形态真实临时仓矩阵——AC1 merge --continue 复用
   BUG-21 归属、AC2 cherry-pick --continue、AC3 revert --continue（REVERT_HEAD^ 定案
   钉死）、AC4 rebase --continue 整扫对照、AC5 触发矩阵，外加两条 impl 父版本查询
   取法用例（trace2）；每条豁免路径顺带做一次真实 `--continue` 收尾。
5. **test/specs.test.mjs**：archivedIds/expectedGroups 记账 + BUG-24 归档断言 +
   hygiene 场景清单 8→13。
6. **hulane/README.md**：commit-quality 句更新 + Known gaps 相应收窄（cherry-pick/
   revert 停在冲突的残差消除，squash merge 与 rebase pick 冲突残差保留）。

不碰 guard.mjs、hooks.json、状态机、schema、SKILL.md、CHANGELOG、版本号。

## Why

Issue #35（Gate A 审批包：评论 7364146923）：BUG-21 修掉了合并提交的误拦，但同样
落一次提交的 `--continue` 收尾形态既不触发检查也无豁免语义——绕过与误拦两个方向的
风险并存（新写违规行漏扫、带入既有行误拦）。风险 low；delivery_required=false +
skip_allowed=true；编排者内联规划（small，未派规划师）。
