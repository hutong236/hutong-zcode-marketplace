# BUG-23 Decisions：关键取舍记录（数据定案）

工单:BUG-23(纪律守卫扫描扩展名缺 .mjs)。
批准来源:Issue #34 评论 7364146428(2026-12-03 Gate A 审批包,用户指令「3.全部开单」)。
审批包授权 Coder「先拿数据再定案,在 A/C 内按数据定;B(新豁免语义)超范围只回报另议;
结论与数据入归档 decisions」。本文 ①–⑤ 为采集到的数据,⑥ 为定案与理由,
⑦ 为落地与测试钉法,⑧ 为变异自查,⑨ 为遗留观察。

## ① 采集方法

- 私有临时目录 harness(不进仓库):给 discipline.mjs 副本的
  `CHECKABLE_EXTENSIONS` 补 `.mjs` 得到「方案 A 模拟」,对本仓全部 46 个 .mjs
  逐文件单独暂存,跑**真实** `scanStagedContent`(非合并=整文件扫描口径);
  同时用逐字复刻的 `findLineIssues` 行规则拿精确行级明细,两者 reason 逐文件
  交叉核对——46 个文件全部一致。
- 合并进行中场景用真实 `git merge --no-commit` 构造;非合并自拦场景把自引用
  文件落库后以普通提交再次触碰构造。
- 复核日期 2026-12-03,基线 47ab433(3.16.0)。

## ② 方案 A 命中面(非合并整文件扫描,按目录)

| 目录 | .mjs 文件数 | 命中文件 | 命中条数 | 说明 |
| --- | --- | --- | --- | --- |
| hulane/hooks | 5 | 0 | 0 | |
| hulane/mcp | 3 | 0 | 0 | |
| hulane/scripts | 1 | 0 | 0 | |
| hulane/scripts/lib | 14 | 1 | 3 | discipline.mjs 自身:L453/454(规则文本含 console.log 字面量)、L457(debugger 规则行) |
| scripts/ | 2 | 0 | 0 | |
| test/ | 17 | 3 | 50 | 基线口径逐文件:discipline.test.mjs 47 条命中/45 个不同行(密钥 4/console.log 32/debugger 11,全部是夹具字符串与断言字面量)、quota-resume.test.mjs 1 条/1 行(8 字符下限夹具 apiKey)、specs.test.mjs 2 条/同 1 行(场景名字符串「debugger 与 console.log 被拦」,console.log 与 debugger 双计) |
| token-speed/ | 4 | 0 | 0 | |
| 合计 | 46 | 4 | 53 条 / 50 个不同行(逐行去重 3+45+1+1;同一行上 console.log 与 debugger 并存按 2 条计) | 真实调试残留 **0** 条 |

要点:命中面 100% 是**自引用**的——守卫自己的规则文本、守卫自己测试的夹具
(夹具必须含真实违规形状才能测规则,行规则认不出 JS 字符串字面量里的
console.log)、场景名字符串。审批包「CLI 脚本 console.log 是合法输出」的假设
被数据否定:全部 CLI 入口(hulane-state/sync-version/validate-marketplace/tps/
mcp server/guard)都用 `process.stdout/stderr.write`,39 个非自引用文件 0 处
console.log。

## ③ 方案 A 合并进行中:0 条

真实 `git merge --no-commit` 现场:trunk 侧改 discipline.test.mjs(47 条夹具命中
的文件),feature 侧改 state-store.mjs,feature 上合并——暂存清单显示
discipline.test.mjs 已通过补丁版扩展名过滤进入合并路径,0 条由 BUG-21 的两侧
父版本豁免产生(该文件的全部夹具命中行都能在 MERGE_HEAD 一侧找到)。合并场景
不是 A 的风险面。机制注记:现行实现(C)下 .mjs 在扩展名过滤
(`CHECKABLE_EXTENSIONS`,约 L513)就被先行排除,根本进不了合并豁免逻辑——
本条归因只针对 A 模拟,不要把「豁免覆盖 .mjs」读进现状行为。

## ④ 方案 A 非合并提交触碰自引用文件:deny

把 discipline.mjs、discipline.test.mjs、specs.test.mjs 落库后以普通提交再次触碰
(各追加一行注释):`scanStagedContent(A)` 命中 ≥5 条截断(discipline.mjs:453/454/457、
discipline.test.mjs:236/242…)→ deny。整文件扫描语义下**每一处命中都是该文件的
永久误拦点**;BUG-23 自身实现提交(A 方案要改 discipline.mjs+其测试+记账)正是
这个现场。频率数据(`git log --follow` 触碰次数,基线 47ab433):test/specs.test.mjs
**13 次**(V3.6.0 以来每次规格记账必改)、hulane/hooks/guard.mjs 9、
test/discipline.test.mjs 3、hulane/scripts/lib/discipline.mjs 2——A 会把误拦面钉在
**守卫可检扩展名面内**改动频率最高的文件上(specs.test.mjs 居首;全仓口径更高的
README.md 43、marketplace.json 40、CHANGELOG.md 39 均为 .md/.json,永不在
扫描面内,不参与比较)。

## ⑤ 方案 C 现状核实:0 条

46 个 .mjs 全部同时暂存,现版 `scanStagedContent` 返回 `[]`(扩展名清单整体排除
.mjs);同一暂存区用补丁版扫报出命中,证明暂存面有效、0 条是排除语义所致而非
扫不到。

## ⑥ 定案:C(不纳入 .mjs)

- A 的可捕收益现为 **0**:53 条命中无一真实残留,纳入后第一天抓不到任何东西。
- A 的误拦成本即现且复发:非合并提交触碰 discipline.mjs/discipline.test.mjs/
  specs.test.mjs/quota-resume.test.mjs 任一即被拦,specs.test.mjs 是每次规格记账
  必改的文件——REQ-3 那类停等事故(改请用户终端代提)会以本仓最高频率重新引入。
- 审批包张力两端都被数据裁决:「CLI 合法输出遍布 scripts/」不成立(0 处);
  「盲目纳入大面积误拦非合并提交」成立,机制是夹具自引用而非 CLI 输出。
- 缓解只能靠新豁免语义(按文件类别豁免测试文件、或字符串字面量感知)——这是
  方案 B,超出本单授权,如实回报:**A 在现状语义下不可落地**,除非先有 B。
  B 的候选形状(另议用,本单未实现):① 按路径/文件类别豁免(如 `test/*.test.mjs`
  与守卫自身源码);② 行规则的字符串字面量感知;③ 每文件候选行数上限。
- 故 C:扩展名清单不动,排除理由作为已知缺口写入 README 与本归档。

## ⑦ 落地与测试钉法

- discipline.mjs 零改动;规格「提交内容卫生检查」正文补 .mjs SHALL NOT 条款
  (MODIFIED,原七个场景逐字保留,新增「.mjs 暂存内容不在检测面」);
  README Known v2 gaps 写明数据。
- `test/discipline.test.mjs` 新增 BUG-23 现状回归:.mjs 带全部三类违规形状
  (console.log/debugger/密钥)暂存 → `[]` 且 Bash 编排层 allow;同内容 .js
  对照 → 拦且 reason 全部指向 .js——钉住「排除面只在扩展名清单,不是检测逻辑
  放水」。临时仓 try/finally 清理,不追加系统临时目录残留。
- `test/specs.test.mjs`:archivedIds/expectedGroups 加 BUG-23,归档断言与
  hygiene 场景清单同步(7→8,新场景排尾)。

## ⑧ 变异自查

对新增用例的敏感性用 harness 补丁副本验证:给 discipline.mjs 副本的
`CHECKABLE_EXTENSIONS` 加 `.mjs`(即方案 A 变异)后,同一 .mjs 夹具(三类违规
形状)被真实 `scanStagedContent` 命中 → 新用例的 `deepEqual([])` 断言变红。
主规格场景「非 checkable 扩展与空暂存放行」与本单新场景由同一扩展名清单驱动,
同一变异同时覆盖。

## ⑨ 遗留观察(本单不改行为)

- .mjs 里的真实调试残留(debugger/误交密钥/临时 console.log)仍不被
  commit-quality 扫描——原始缺口如实保留,若要补齐须先落方案 B(豁免语义),
  届时同步改写 ⑦ 的现状回归用例与本规格场景。
- 夹具自引用问题不限于 .mjs:任何新扩展纳入都会先撞测试夹具(B 的另一个输入)。
- `hulane/hooks`、`hulane/mcp` 等非自引用 .mjs 现状干净(0 命中),排除 .mjs
  当前不漏真实残留;此结论依赖 2026-12-03 快照,后续新增 CLI 若改用 console.log
  输出,守卫不会拦(与今天 .mjs 完全不被扫一致,误拦面不因本单扩大)。
- 口径快照:②的命中面是**基线**(47ab433)数字——53 条/50 个不同行。本单合入后,
  新增的 BUG-23 现状回归用例自带 3 条夹具命中(discipline.test.mjs 47→50 条、
  45→48 行),全仓命中面变为 **56 条/53 个不同行**——仍 100% 夹具、0 真实残留;
  重测命中面时以合入后快照为准,勿拿 53 当现状。
