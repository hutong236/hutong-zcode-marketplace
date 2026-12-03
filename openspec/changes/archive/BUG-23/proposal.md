# BUG-23 Proposal：纪律守卫扫描扩展名缺 .mjs——先拿数据再定案（A/C）

## What

裁决「.mjs 是否纳入 `scanStagedContent` 的 `CHECKABLE_EXTENSIONS`」并落地。Gate A 授权
Coder 先拿数据再定（审批包评论 7364146428：三候选 A 纳入并接受现状语义 / B 纳入+豁免
口径 / C 不纳入写明理由；在 A/C 内按数据定案，B 超范围只回报）。

实测数据（私有临时目录 harness，对本仓全部 46 个 .mjs 逐文件跑真实
`scanStagedContent` 与逐字复刻的行规则，交叉核对一致；明细见 `decisions.md` ①–⑤）：

- 方案 A（纳入）非合并整文件扫描口径：53 条命中（51 个不同行），集中在 4 个文件——
  `hulane/scripts/lib/discipline.mjs` 3 条（规则文本自身）、`test/discipline.test.mjs`
  47 条（夹具字面量）、`test/specs.test.mjs` 2 条（1 行场景名字符串）、
  `test/quota-resume.test.mjs` 1 条（夹具 apiKey）；其余 42 个文件（hooks 5、mcp 3、
  scripts 1、scripts/lib 其余 13、scripts/ 2、token-speed 4）0 条真实调试残留。
- 方案 A 合并进行中（真实 `git merge --no-commit`）：0 条——BUG-21 的两侧父版本豁免
  覆盖 .mjs。
- 方案 A 非合并提交触碰上述 4 个自引用文件：≥5 条即 deny——含 BUG-23 自身实现提交的
  现场（discipline.mjs + discipline.test.mjs + specs.test.mjs 同车暂存）。
- 方案 C（现状）：46 个 .mjs 全部暂存，`scanStagedContent` 返回 `[]`——0 条。

**定案：C（不纳入）**。理由概要：A 的命中面 100% 是守卫自身规则文本与测试夹具字面量、
真实残留 0 条，可捕收益为 0；而整文件扫描语义下每一处命中都把该文件变成非合并提交的
永久误拦点，且 `test/specs.test.mjs` 是本仓改动频率最高的文件（V3.6.0 以来 13 个提交
触碰，每次规格记账都要改它），A 会把 REQ-3 那类停等事故以最高频率重新引入。审批包
「CLI 脚本 console.log 是合法输出」的张力假设被数据否定（全部 CLI 入口用
`process.stdout/stderr.write`，0 处 console.log），但「盲目纳入会大面积误拦非合并
提交」的结论被夹具机制证实。缓解需新豁免语义（方案 B），超出本单授权，仅回报。

## 改动面（C 定案落地）

1. **`hulane/scripts/lib/discipline.mjs` 不动**（扩展名清单保持现状）。
2. **`openspec/specs/hulane-execution-discipline/spec.md`**：「提交内容卫生检查」需求
   正文补 .mjs 刻意排除的裁决句，新增场景「.mjs 暂存内容不在检测面」，原七个场景
   逐字保留；其余四条需求不动。
3. **`test/discipline.test.mjs`**：新增 BUG-23 现状回归用例（.mjs 带全部三类违规形状
   整体放行 + 同内容 .js 对照仍拦）。
4. **`test/specs.test.mjs`**：archivedIds/expectedGroups 记账 + BUG-23 归档断言。
5. **`hulane/README.md`**：已知缺口写明排除理由与数据。
6. 归档三件（本目录）。

不碰 guard.mjs、hooks.json、状态机、schema、CHANGELOG、版本号。

## Why

Issue #34（Gate A 审批包评论 7364146428）：`CHECKABLE_EXTENSIONS` 缺 .mjs——本仓
hulane 自身脚本与全部测试均为 .mjs，真实调试残留不被扫。风险 low；delivery_required=
false + skip_allowed=true；编排者内联规划（small，未派规划师）。
