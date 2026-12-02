# BUG-21 Proposal：纪律守卫合并提交误拦既有 console.log——合并进行中只检查两侧父版本都没有的行

## What

只放宽「合并进行中」这一种情形，非合并提交逐字不变，改动一处实现：

1. **`hulane/scripts/lib/discipline.mjs`**：`scanStagedContent` 内部，
   `git rev-parse -q --verify MERGE_HEAD` 退出码 0 即视为合并进行中（`mergeHeadOf`）；
   此时含候选违规行的暂存文件另取两侧父提交的版本（`committedLines`：`git show HEAD:<path>`
   与 `git show <MERGE_HEAD 提交号>:<path>`，按 `\n` 切分成行集合、原样比较不 trim，
   取不到当空集），扫描暂存内容时任一侧已有的行直接跳过，两侧都没有的行才交给
   `findLineIssues`；行号仍取暂存区行号。没有候选违规行的文件不取父版本（行为等价，
   省进程，见 `decisions.md` ⑥）。判定命令失败或不存在时按非合并提交处理（整文件扫描），
   不抛错、不放水。
   触发判定 `COMMIT_TRIGGER`、`--amend` 豁免、`CHECKABLE_EXTENSIONS`、`MAX_STAGED_FILES`、
   `MAX_FILE_CONTENT_BYTES`、`evaluateDisciplineBash`、fail-closed 路径零改动。
2. **`openspec/specs/hulane-execution-discipline/spec.md`**：「提交内容卫生检查」需求正文补
   合并进行中的行归属条款，新增场景「合并提交不误拦既有行」「合并冲突解决时新写入的
   违规行仍拦」，原五个场景逐字保留（审批包评论里「占位符豁免」一行有一处抄写误差，
   以基线原文为准，见 `delta.md` 头注）；其余四条需求不动。
3. **`test/discipline.test.mjs`**（临时 git 仓库真实合并的用例）、**`test/specs.test.mjs`**
   （归档记账）、**`hulane/README.md`**（commit-quality 一句描述）。

决策史归档 `openspec/changes/archive/BUG-21/`。

## Why

真实事故：2026-12-03 00:01–00:09 hulane-opencode 仓库 REQ-3。Coder 合并 main 后 107 个
文件已暂存、零冲突；00:01:30 编排者的 `git commit -F …` 被守卫拒绝，00:02:41 改用
`git commit-tree` 等价写法，同一理由再次被拒——
`workbench/packages/opencode-adapter/test/real-server.spec.ts:286 console.log 调试输出`，
那行是 main 上本来就有的。流程只能改请用户在终端代为提交，停等约 7 分钟。

根因：`scanStagedContent` 用 `git show :<path>` 读整份暂存文件逐行扫描，看的是整份文件
而不是本次提交写入的行；合并 main 时 main 自带的历史 console.log 随合并进入暂存区，
`git commit` 必被拦。该问题与额度续跑功能无关，是 REQ-9 纪律守卫在合并提交场景的误报。

用户裁决（2026-12-03）：原话「都开」，答复编排者复盘建议「两处都值得开单」（本单方案
要点已在建议中列明：合并提交时既有行不因 console.log 被误拦）。风险 low，编排者内联
规划（small，未派规划师）。

主规格：`hulane-execution-discipline` MODIFIED「提交内容卫生检查」（SHALL 句补合并进行中
的行归属条款；场景 5 → 7，原五个逐字保留），需求仍 5 条；其余三个能力 spec 逐字节不变。
