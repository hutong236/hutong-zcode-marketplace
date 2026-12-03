# BUG-24 Decisions：关键取舍记录（四种 --continue 实测定案）

工单:BUG-24(纪律守卫不扫 --continue 类提交)。
批准来源:Issue #35 评论 7364146923(2026-12-03 Gate A 审批包)。
审批包授权倾向:merge --continue 直接复用 BUG-21;cherry-pick/revert --continue 实测后
决定是否同款两侧归属;rebase --continue 按非合并整文件扫描(不造新豁免);触发判定
扩展保持单操作计数、引号外锚定等既有解析硬化语义不变。本文 ① 为四形态实测数据,
②–④ 为定案与理由,⑤ 为触发判定取舍,⑥ 为落地与测试钉法,⑦ 为变异自查,
⑧ 为遗留观察。

## ① 四形态实测(私有临时仓,真实 git 操作,2026-12-03)

各形态「冲突已解决、--continue 待执行」的 PreToolUse 时刻实际 git 状态与归属行为:

| 形态 | 停住/收尾时的状态文件 | rev-parse 探测 | 「另一侧」取法与实测依据 | 真实 --continue 结果 |
| --- | --- | --- | --- | --- |
| merge --continue | .git/MERGE_HEAD 存在,收尾时仍在 | `MERGE_HEAD` 解析得出提交号 | HEAD + MERGE_HEAD(BUG-21 原样,无新逻辑) | exit 0,落双亲提交,MERGE_HEAD 随之消失 |
| cherry-pick --continue | .git/CHERRY_PICK_HEAD 存在(=被拣提交),无 MERGE_HEAD | `CHERRY_PICK_HEAD` 解析得出提交号 | HEAD + CHERRY_PICK_HEAD:被拣提交的树就是带入内容来源(`git show CHERRY_PICK_HEAD:<path>` 含带入行,`CHERRY_PICK_HEAD^` 是拣选基点) | exit 0,落单亲提交,CHERRY_PICK_HEAD 消失 |
| revert --continue | .git/REVERT_HEAD 存在(=被还原提交),无 MERGE_HEAD/CHERRY_PICK_HEAD | `REVERT_HEAD^` 解析得出父提交号 | HEAD + REVERT_HEAD^:**恢复行只存在于被还原提交的父版本树里**——实测 `show REVERT_HEAD:<path>` 是删掉违规行后的树、`show REVERT_HEAD^:<path>` 才含恢复行(还原 = 把 REVERT_HEAD^ 的旧内容落回来) | exit 0,落单亲提交,REVERT_HEAD 消失 |
| rebase --continue | 三种状态文件全无,仅 .git/rebase-merge 后端目录(另有 AUTO_MERGE/ORIG_HEAD/REBASE_HEAD,均非提交归属状态) | `MERGE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD^` 全部探测失败 | 无另一侧 → 整文件扫描(审批包授权的「不造新豁免」) | exit 0,重放提交单亲是变基前 trunk 顶 |

实测补记:变基停住时 HEAD 已经是 trunk 顶,解决内容若与 HEAD 完全一致,
`git diff --cached --name-only --diff-filter=ACMR` 为空、无可检文件,扫描自然放行——
真实解决内容混两侧行,必然与 HEAD 有差异,不构成漏扫路径(测试夹具按真实解决形状
构造,首版夹具曾踩过这个坑,已修正)。

## ② 定案一:revert 的另一侧取 REVERT_HEAD^,不取 REVERT_HEAD

审批包倾向写的是「对应提交即另一侧」(REVERT_HEAD),实测否定:

- 还原落地的是**被还原提交之前**的旧内容;恢复行在被还原提交的树里恰恰没有,
  只在其父版本树里(①表实测依据)。
- 若取 REVERT_HEAD 本身:干净恢复的每一行(包括恢复回来的历史 console.log)都成了
  「两侧都没有的行」,干净还原一个「曾清理调试残留」的提交会被整批误拦——与 BUG-21
  要消灭的 REQ-3 停等事故同类,且频率不低(清理后反悔是常见操作)。
- 取 REVERT_HEAD^ 后的矩阵与合并语义完全同构:HEAD 行豁免、恢复行豁免、解决时
  新写入的行(两侧都没有)照拦。方向上是放宽「恢复行」,收紧方向(新写行)不变。
- 边界:还原根提交(无父版本)时 `REVERT_HEAD^` 不可解析 → 按非合并整文件扫描
  (fail-safe,与 BUG-21 AC4 的判定不可得同款,不抛错不放水)。

## ③ 定案二:rebase --continue 不造新豁免

按审批包授权执行,实测支持:变基进行中确实没有三种状态文件的任何一种(merge 后端
目录里的 AUTO_MERGE/REBASE_HEAD/stopped-sha 都不是可解析的提交归属状态,刻意不认)。
`git rebase --continue` 维持非合并整文件扫描,两侧历史都有的既有违规行照报——这是
README 已有残差(BUG-21 Known gaps 原文),本单不扩大也不收窄。

## ④ 定案三:归属按仓库状态判定,不按命令文本

CHERRY_PICK_HEAD/REVERT_HEAD 探测挂在 scanStagedContent 内(与 mergeHead 判定同一层),
与被检命令文本无关:拣选/还原现场用普通 `git commit` 收尾与用 `cherry-pick --continue`
收尾是同一暂存现场、同一归属语义。这是 BUG-21 语义的自然泛化,不是行为分叉;
测试钉了同一现场两种命令文本同判(AC2)。

## ⑤ 触发判定:既有解析硬化语义保持

- COMMIT_TRIGGER(`git commit`)与 --amend 豁免逐字不动;
- 新增 CONTINUE_TRIGGER 只做加法:`\bgit\s+(?:merge|cherry-pick|revert|rebase)\s
  [^;&|\n]*--continue\b`——子命令后旗标乱序、`"--continue"` 引号包裹(Shell 剥引号
  后 git 收到的就是旗标)都命中;不含 --continue 的普通形态、--abort/--skip/-i 等不命中;
- 与 guard.mjs `containsGitSubcommand` 同一锚定风格([^;&|\n] 不跨段,分段语义由
  guard 复用工具保证);单操作计数是 evaluateCommand/analyzeCommand 层的既有语义,
  本单未触碰其代码与行为(BUG-15/16 回归在 test/guard.test.mjs,全绿);
- 触发是启发式:引号内字样误触发与既有 `git commit` 字样误触发同一宽容级
  (误触发的代价只是多扫一次暂存区,漏触发才是事故面——引号包裹的 --continue
  必须命中,不能放过)。

## ⑥ 落地与测试钉法

- discipline.mjs:CONTINUE_TRIGGER 常量 + otherSideOf(探测序列
  MERGE_HEAD → CHERRY_PICK_HEAD → REVERT_HEAD^,全部不可得返回 null 走整文件扫描)+
  scanStagedContent 变量与注释泛化(mergeHead→otherSide)。检测面/上限/扩展名清单零改动。
- test/discipline.test.mjs:四形态真实临时仓矩阵(AC1–AC5 + 两条 impl trace2 用例),
  全部构造「冲突已解决、--continue 待执行」现场,豁免路径各做一次真实收尾
  (GIT_EDITOR=true 防交互)证明现场是 git 自认的进行中状态;AC4 钉「变基现场两侧
  既有行照报」的整扫对照;revertConflict helper 逐字断言恢复行只在 REVERT_HEAD^ 树里。
- specs.test.mjs:archivedIds/expectedGroups 加 BUG-24,归档断言与 hygiene 场景清单
  同步(8→13,五个新场景排尾)。
- README:commit-quality 句写明四形态触发与三状态归属,Known gaps 收窄(见 ⑧)。
- 规格:提交内容卫生检查 MODIFIED(正文改写 + 5 新场景,原 8 场景逐字保留),
  主规格合并落位与 delta 逐字一致。

## ⑦ 变异自查(三组,全部实测变红)

1. 触发变异:CONTINUE_TRIGGER 子命令交替去掉 `revert` → AC5 的
   `git revert --continue` 触发断言变红(scan 返回 null)+ AC3 全红。
2. 归属读错侧:otherSideOf 探测 `REVERT_HEAD^` 改为 `REVERT_HEAD` → AC3 豁免断言
   变红(恢复行不在被还原提交树里,被误报为 `src/app.ts:2 console.log 调试输出`)+
   impl revert 用例的 show 调用断言变红(取到 cleanup 提交号而非父提交号)。
3. 归属丢侧:探测序列去掉 `CHERRY_PICK_HEAD` → AC2 豁免断言变红(被拣带入的
   console.log 被误报)+ impl cherry-pick 用例变红。
   (merge 侧归属由 BUG-21 既有用例矩阵守护,本单未动其语义。)

## ⑧ 遗留观察(本单不改行为)

- squash merge(无 MERGE_HEAD)与 rebase pick 冲突(无状态文件)仍整文件扫描——
  原有残差保留;cherry-pick/revert 停在冲突的残差自本单起消除(经 --continue 触发 +
  状态归属),README 同步收窄。
- --amend 可夹带新暂存内容的既有残差不变;手造状态文件指向真实提交可换得豁免的
  残差从 MERGE_HEAD 扩展描述为「MERGE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD 同级」
  (构造成本同层,README 已改)。
- octopus 合并仍只豁免 MERGE_HEAD 首父(BUG-21 原样)。
- cherry-pick/revert 序列中间态(--continue 只收尾当前一笔)逐笔触发,每笔各按当时
  状态归属,无跨笔豁免。
- `git merge --continue` 在无进行中合并时 git 报错不落提交,守卫多扫一次暂存区,
  误触发代价可忽略(与 ⑤ 同级)。
- 变基停住时解决内容与 HEAD 完全一致则 diff --cached 为空、无可检文件(①实测补记):
  这是暂存清单口径的既有行为(非合并提交同款),非本单引入。
