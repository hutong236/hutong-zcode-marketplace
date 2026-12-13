import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPABILITY_SPEC_FILE,
  DELTA_SPEC_FILE,
  SPECS_DIR,
  isCapabilitySpecPath,
  isDeltaSpecPath,
  validateCapabilitySpec,
  validateDeltaSpec,
  validateSpecFile,
} from "../hulane/scripts/lib/specs.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const chineseSpec = [
  "# billing Specification",
  "",
  "## Purpose",
  "",
  "中文目的说明：账单能力的行为基线。",
  "",
  "## Requirements",
  "",
  "### Requirement: 开票",
  "",
  "系统 SHALL 按合同金额开具发票。",
  "",
  "#### Scenario: 正常开票",
  "",
  "- WHEN 合同已确认",
  "- THEN 生成等额发票",
  "",
  "#### Scenario: 金额为零",
  "",
  "- WHEN 合同金额为零",
  "- THEN 拒绝开票并提示原因",
].join("\n");

test("a Chinese capability spec with the full heading skeleton validates", () => {
  const result = validateCapabilitySpec(chineseSpec);
  assert.equal(result.capability, "billing");
  assert.deepEqual(result.requirements, [
    { name: "开票", scenarios: ["正常开票", "金额为零"] },
  ]);
});

test("capability spec heading drift is rejected", () => {
  assert.throws(() => validateCapabilitySpec("# billing\n\n## Purpose\n\n## Requirements\n"), /Specification/);
  assert.throws(() => validateCapabilitySpec(`# a Specification\n# b Specification\n\n## Purpose\n\n## Requirements\n`), /exactly one H1/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Requirements\n"), /## Purpose/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Purpose\n"), /## Requirements/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Purpose\n\n## Requirements\n"), /at least one/);
  assert.throws(
    () => validateCapabilitySpec("# billing Specification\n\n## Purpose\n\n## Requirements\n\n### Requirement: 开票\n\n系统 SHALL 开票。\n"),
    /Scenario/,
  );
  assert.throws(() => validateCapabilitySpec(""), /empty/);
});

test("every requirement needs its own scenario", () => {
  const twoRequirements = `${chineseSpec}\n\n### Requirement: 退票\n\n系统 SHALL 支持退票。\n`;
  assert.throws(() => validateCapabilitySpec(twoRequirements), /退票/);
});

test("delta specs need at least one recognized group with entries", () => {
  assert.throws(() => validateDeltaSpec("## Purpose\n\n普通文档。\n"), /ADDED\|MODIFIED\|REMOVED\|RENAMED/);
  assert.throws(() => validateDeltaSpec("## ADDED Requirements\n"), /entries/);
  assert.throws(() => validateDeltaSpec(""), /empty/);
});

test("ADDED and MODIFIED delta entries carry scenarios", () => {
  const result = validateDeltaSpec([
    "## ADDED Requirements",
    "",
    "### Requirement: 开票",
    "",
    "系统 SHALL 开票。",
    "",
    "#### Scenario: 正常开票",
    "",
    "- WHEN 已确认",
    "- THEN 开票",
    "",
    "## MODIFIED Requirements",
    "",
    "### Requirement: 退票",
    "",
    "#### Scenario: 全额退票",
    "",
    "- WHEN 申请在期限内",
    "- THEN 全额退款",
  ].join("\n"));
  assert.deepEqual(result.groups, [
    { group: "ADDED", requirements: ["开票"] },
    { group: "MODIFIED", requirements: ["退票"] },
  ]);
  assert.throws(
    () => validateDeltaSpec("## ADDED Requirements\n\n### Requirement: 开票\n\n系统 SHALL 开票。\n"),
    /Scenario/,
  );
});

test("REMOVED groups need no scenario while RENAMED groups need FROM and TO lines", () => {
  const removed = validateDeltaSpec("## REMOVED Requirements\n\n### Requirement: 作废功能\n\n整块删除。\n");
  assert.deepEqual(removed.groups, [{ group: "REMOVED", requirements: ["作废功能"] }]);

  assert.throws(
    () => validateDeltaSpec("## RENAMED Requirements\n\n### Requirement: 新名称\n\n- FROM: `### Requirement: 旧名称`\n"),
    /"TO:" line/,
  );
  assert.throws(
    () => validateDeltaSpec("## RENAMED Requirements\n\n### Requirement: 新名称\n\n- TO: `### Requirement: 新名称`\n"),
    /"FROM:" line/,
  );
  const renamed = validateDeltaSpec([
    "## RENAMED Requirements",
    "",
    "### Requirement: 账单导出",
    "",
    "- FROM: `### Requirement: 导出账单`",
    "- TO: `### Requirement: 账单导出`",
  ].join("\n"));
  assert.deepEqual(renamed.groups, [{ group: "RENAMED", requirements: ["账单导出"] }]);
});

test("path routing sends main specs and deltas to their validators", () => {
  assert.equal(isCapabilitySpecPath(`${SPECS_DIR}/billing/${CAPABILITY_SPEC_FILE}`), true);
  assert.equal(isCapabilitySpecPath(`${SPECS_DIR}/billing/notes.md`), false);
  assert.equal(isDeltaSpecPath(`openspec/changes/archive/REQ-3/${DELTA_SPEC_FILE}`), true);
  assert.equal(isDeltaSpecPath(`openspec/changes/archive/REQ-3/proposal.md`), false);
  assert.equal(validateSpecFile("README.md", "# Readme\n"), null);

  const capability = validateSpecFile(`${SPECS_DIR}/billing/${CAPABILITY_SPEC_FILE}`, chineseSpec);
  assert.equal(capability.kind, "capability");
  const delta = validateSpecFile(`openspec/changes/archive/REQ-3/${DELTA_SPEC_FILE}`, "## ADDED Requirements\n\n### Requirement: 开票\n\n#### Scenario: 开\n");
  assert.equal(delta.kind, "delta");
});

test("dogfood specs in this repository pass their own validator", () => {
  // 扫描本仓全部主规格:新增 capability 自动纳入校验
  const specsRoot = path.join(repositoryRoot, SPECS_DIR);
  const capabilities = fs.readdirSync(specsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(capabilities, ["hulane-execution-discipline", "hulane-release-workflow", "hulane-spec-layer", "hulane-work-item-lifecycle"]);
  const requirementCounts = {};
  for (const capability of capabilities) {
    const spec = validateSpecFile(
      `${SPECS_DIR}/${capability}/${CAPABILITY_SPEC_FILE}`,
      fs.readFileSync(path.join(specsRoot, capability, CAPABILITY_SPEC_FILE), "utf8"),
    );
    assert.equal(spec.kind, "capability");
    assert.equal(spec.capability, capability);
    assert.ok(spec.requirements.length >= 1);
    for (const requirement of spec.requirements) assert.ok(requirement.scenarios.length >= 1);
    requirementCounts[capability] = spec.requirements.length;
  }
  assert.equal(requirementCounts["hulane-release-workflow"], 7);
  assert.equal(requirementCounts["hulane-work-item-lifecycle"], 16);
  assert.equal(requirementCounts["hulane-execution-discipline"], 5);

  // 扫描全部决策史归档 delta:新增归档自动纳入校验
  const archiveRoot = path.join(repositoryRoot, "openspec", "changes", "archive");
  const archivedIds = fs.readdirSync(archiveRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(archivedIds, ["BUG-15", "BUG-16", "BUG-18", "BUG-19", "BUG-20", "BUG-21", "BUG-23", "BUG-24", "BUG-25", "BUG-28", "REQ-11", "REQ-14", "REQ-17", "REQ-29", "REQ-3", "REQ-5", "REQ-7", "REQ-9"]);
  // REQ-7 的 delta 是首个 MODIFIED 归档:两个能力各一个 MODIFIED 组;
  // REQ-11 的 delta:新能力四个 ADDED + 两个能力各展期一个 MODIFIED 条目;
  // REQ-14 的 delta:两个能力各一个 ADDED 组(互补不变量 + 作废终态);
  // BUG-15 的 delta:lifecycle 一个 MODIFIED(作废终态整块重写)+ 一个 ADDED;
  // BUG-16 的 delta:lifecycle 一个 MODIFIED 组(作废终态 + 特权操作单调用
  // 两个需求)+ release-workflow 一个 MODIFIED 组(release 令牌约束);
  // REQ-17 的 delta:lifecycle 一个 ADDED 组(GLM 额度预检与定时器续跑六个需求);
  // BUG-18 的 delta:lifecycle 一个 ADDED 组(PR 检查核验与 merging 态重钉);
  // BUG-19 的 delta:lifecycle 一个 MODIFIED 组(重启兜底与防撞车 + 接口降级与
  // 审计——定时器去锁化为纯闹钟);
  // BUG-20 的 delta:lifecycle 一个 MODIFIED 组(重启兜底与防撞车——钩子提示按
  // 断点状态分流,时刻改北京时间);
  // BUG-21 的 delta:discipline 一个 MODIFIED 组(提交内容卫生检查——合并提交只检查
  // 两侧父版本都没有的行);
  // BUG-23 的 delta:discipline 一个 MODIFIED 组(提交内容卫生检查——.mjs 刻意不在
  // 检测面的数据定案,原七个场景逐字保留+新增一个场景,行为零改动);
  // BUG-24 的 delta:discipline 一个 MODIFIED 组(提交内容卫生检查——四种 --continue
  // 收尾形态补触发与行归属,原八个场景逐字保留+新增五个场景);
  // BUG-25 的 delta:lifecycle 一个 MODIFIED 组(派发断点与定时器 + 额度暂停)
  // REQ-29 的 delta:lifecycle 一个 ADDED 组(等待态统一看护,组内两个需求)
  const expectedGroups = { "REQ-3": ["ADDED"], "REQ-5": ["ADDED"], "REQ-7": ["MODIFIED", "MODIFIED"], "REQ-9": ["ADDED"], "REQ-11": ["ADDED", "MODIFIED"], "REQ-14": ["ADDED", "ADDED"], "REQ-17": ["ADDED"], "BUG-15": ["MODIFIED", "ADDED"], "BUG-16": ["MODIFIED", "MODIFIED"], "BUG-18": ["ADDED"], "BUG-19": ["MODIFIED"], "BUG-20": ["MODIFIED"], "BUG-21": ["MODIFIED"], "BUG-23": ["MODIFIED"], "BUG-24": ["MODIFIED"], "BUG-25": ["MODIFIED"], "BUG-28": ["ADDED"], "REQ-29": ["ADDED"] };
  for (const id of archivedIds) {
    const delta = validateSpecFile(
      `openspec/changes/archive/${id}/${DELTA_SPEC_FILE}`,
      fs.readFileSync(path.join(archiveRoot, id, DELTA_SPEC_FILE), "utf8"),
    );
    assert.equal(delta.kind, "delta");
    assert.deepEqual(delta.groups.map((group) => group.group), expectedGroups[id]);
  }
  const req7 = validateSpecFile(
    `openspec/changes/archive/REQ-7/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-7", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req7.groups.flatMap((group) => group.requirements), [
    "Gate A 预授权同轮放行",
    "预授权硬边界（状态机强制）",
    "approval_source 留痕与写入通道收口",
    "delta 全文进 Gate A 审批包",
  ]);
  // REQ-9 的 delta 是执行纪律守卫新能力:五个 ADDED 需求
  const req9 = validateSpecFile(
    `openspec/changes/archive/REQ-9/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-9", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req9.groups.flatMap((group) => group.requirements), [
    "git 钩子绕过拦截",
    "lint/formatter 配置保护",
    "提交内容卫生检查",
    "全局生效、逃生口与 fail-closed",
    "接线方式与既有守卫不变",
  ]);
  // REQ-14 的 delta:两能力各追加一个 ADDED 需求(交付政策互补不变量 + 作废终态)
  const req14 = validateSpecFile(
    `openspec/changes/archive/REQ-14/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-14", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req14.groups.flatMap((group) => group.requirements), [
    "交付政策互补不变量",
    "作废终态(abandoned)",
  ]);
  // BUG-15 的 delta:lifecycle 一个 MODIFIED(作废终态整块重写,补 3 个
  // reason 解析 scenario)+ 一个 ADDED(特权操作单调用与受控形态零误拒)
  const bug15 = validateSpecFile(
    `openspec/changes/archive/BUG-15/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-15", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug15.groups.flatMap((group) => group.requirements), [
    "作废终态(abandoned)",
    "特权操作单调用与受控形态零误拒",
  ]);
  // BUG-16 的 delta:两个能力各一个 MODIFIED 组——lifecycle 两个需求
  // (重复旗标歧义 + 钉定锚定)+ release-workflow 一个需求(令牌约束锚定)
  const bug16 = validateSpecFile(
    `openspec/changes/archive/BUG-16/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-16", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug16.groups.flatMap((group) => group.requirements), [
    "作废终态(abandoned)",
    "特权操作单调用与受控形态零误拒",
    "release 令牌约束",
  ]);
  // BUG-18 的 delta:lifecycle 一个 ADDED 组(PR 检查核验与 merging 态重钉)
  const bug18 = validateSpecFile(
    `openspec/changes/archive/BUG-18/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-18", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug18.groups.flatMap((group) => group.requirements), [
    "PR 检查核验与 merging 态重钉",
  ]);
  // BUG-19 的 delta:lifecycle 两个 MODIFIED 组(重启兜底与防撞车 + 接口降级与审计)
  const bug19 = validateSpecFile(
    `openspec/changes/archive/BUG-19/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-19", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug19.groups.flatMap((group) => group.requirements), [
    "重启兜底与防撞车",
    "接口降级与审计",
  ]);
  // BUG-20 的 delta:lifecycle 一个 MODIFIED 组(重启兜底与防撞车——钩子提示按断点状态分流)
  const bug20 = validateSpecFile(
    `openspec/changes/archive/BUG-20/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-20", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug20.groups.flatMap((group) => group.requirements), [
    "重启兜底与防撞车",
  ]);
  // 主规格智能合并落位:两个需求块都在 lifecycle 主规格里,MODIFIED 块的
  // 3 个 reason 解析 scenario 与 ADDED 块的 7 个 scenario 齐全
  const lifecycle = validateSpecFile(
    `${SPECS_DIR}/hulane-work-item-lifecycle/${CAPABILITY_SPEC_FILE}`,
    fs.readFileSync(path.join(specsRoot, "hulane-work-item-lifecycle", CAPABILITY_SPEC_FILE), "utf8"),
  );
  const abandonedRequirement = lifecycle.requirements.find((requirement) => requirement.name === "作废终态(abandoned)");
  assert.deepEqual(abandonedRequirement.scenarios, [
    "任意非终态人工作废",
    "非人类 actor 被拒",
    "终态不可再作废或阻塞",
    "守卫认可 not planned 关单",
    "守卫强制关单 reason",
    "issue_closed 自环回填",
    "pending 工单作废",
    "标签与钩子终态语义",
    "注释体 reason 字样不构成携带",
    "注释体 reason 字样对 waiting_close 亦 fail-closed",
    "重复 reason 旗标按歧义拒绝",
    "旗标值内嵌 reason 字样按歧义拒绝",
    "受控关单形态与注释并存零误拒",
  ]);
  const guardRequirement = lifecycle.requirements.find((requirement) => requirement.name === "特权操作单调用与受控形态零误拒");
  assert.deepEqual(guardRequirement.scenarios, [
    "链式同动作被拒",
    "链式异动作仍拒",
    "SKILL 受控形态零误拒",
    "release 双令牌形态零误拒",
    "消息体剥离与只读 tag 保持不计数",
    "白名单远端推送回归",
    "注释体数字不构成点名",
    "钉死 SHA 与 tag 名锚定引号外",
    "状态自证目标号取首个引号外点名",
  ]);
  // BUG-18 主规格合并落位:merging 重钉五个 scenario 齐全
  const repinRequirement = lifecycle.requirements.find((requirement) => requirement.name === "PR 检查核验与 merging 态重钉");
  assert.deepEqual(repinRequirement.scenarios, [
    "head 未变时从 merging 重验幂等",
    "head 变更后重钉成功",
    "新 head 校验不过状态与字段不动",
    "其它状态不得走 merging 自环",
    "merging 自环不消耗返工预算",
  ]);
  // BUG-16 主规格合并落位(release 侧):令牌约束补引号外锚定条款与
  // 消息体字样/受控形态两 scenario,其余 scenario 逐字保持
  const release = validateSpecFile(
    `${SPECS_DIR}/hulane-release-workflow/${CAPABILITY_SPEC_FILE}`,
    fs.readFileSync(path.join(specsRoot, "hulane-release-workflow", CAPABILITY_SPEC_FILE), "utf8"),
  );
  const releaseTokenRequirement = release.requirements.find((requirement) => requirement.name === "release 令牌约束");
  assert.deepEqual(releaseTokenRequirement.scenarios, [
    "scope 钉死",
    "annotated 形态保持",
    "轻量蒙混拒",
    "单次使用",
    "TTL 过期",
    "裸 tag 无令牌仍拒",
    "工单 tag 路径回归不变",
    "消息体字样不构成 release 点名",
    "受控 release 形态零误拒保持",
  ]);
  // REQ-17 主规格合并落位(lifecycle 侧):六个 ADDED 需求按序追加在末尾,
  // 归档 delta 与主规格的需求名逐一对应
  const req17 = validateSpecFile(
    `openspec/changes/archive/REQ-17/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-17", DELTA_SPEC_FILE), "utf8"),
  );
  const quotaRequirements = [
    "额度预检与读密钥可见提示",
    "派发断点与定时器",
    "额度暂停",
    "定时唤醒与自动续跑",
    "重启兜底与防撞车",
    "接口降级与审计",
  ];
  assert.deepEqual(req17.groups.flatMap((group) => group.requirements), quotaRequirements);
  // REQ-17 六个需求之后依次是 BUG-18 的 ADDED 需求(需求 12→13);
  // 再后是 BUG-28 的 ADDED 需求(需求 13→14)与 REQ-29 的两个看护需求(需求 14→16)
  assert.deepEqual(lifecycle.requirements.slice(6, 12).map((requirement) => requirement.name), quotaRequirements);
  assert.deepEqual(lifecycle.requirements.slice(12).map((requirement) => requirement.name), ["PR 检查核验与 merging 态重钉", "合并门后 CI 异红的合法回退(checks_failed)", "看护任务与唤醒标记", "看护唤醒处置与单写者保护"]);
  // BUG-19 主规格合并落位:重启兜底与防撞车七 scenario(防撞车删除,凭证无关/
  // 记账不验凭证/异币唤醒按 stale 新增,定时器在役或已续跑改写),接口降级与
  // 审计四 scenario 原样保留
  // BUG-20 主规格合并落位:同一需求改为九 scenario——「定时器在役或已续跑」拆成
  // 「额度暂停且定时器在役」「派发进行中且定时器在役」「已续跑」三个,其余六个原样
  const restartRequirement = lifecycle.requirements.find((requirement) => requirement.name === "重启兜底与防撞车");
  assert.deepEqual(restartRequirement.scenarios, [
    "到期或定时器丢失时注入续跑",
    "无断点零副作用",
    "额度暂停且定时器在役",
    "派发进行中且定时器在役",
    "已续跑",
    "派发路径凭证无关",
    "记账不验凭证",
    "异币唤醒按 stale",
    "钩子出错不拦人",
  ]);
  const degradationRequirement = lifecycle.requirements.find((requirement) => requirement.name === "接口降级与审计");
  assert.deepEqual(degradationRequirement.scenarios, [
    "接口超时或报错降级",
    "密钥缺失降级",
    "日志回退",
    "审计完整",
  ]);
  // BUG-21 的 delta:execution-discipline 一个 MODIFIED 组(提交内容卫生检查)
  const bug21 = validateSpecFile(
    `openspec/changes/archive/BUG-21/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-21", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug21.groups.flatMap((group) => group.requirements), [
    "提交内容卫生检查",
  ]);
  // BUG-23 的 delta:execution-discipline 一个 MODIFIED 组(提交内容卫生检查——
  // .mjs 刻意不在检测面的数据定案,行为零改动)
  const bug23 = validateSpecFile(
    `openspec/changes/archive/BUG-23/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-23", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug23.groups.flatMap((group) => group.requirements), [
    "提交内容卫生检查",
  ]);
  // BUG-24 的 delta:execution-discipline 一个 MODIFIED 组(提交内容卫生检查——
  // 四种 --continue 收尾形态补触发与行归属)
  const bug24 = validateSpecFile(
    `openspec/changes/archive/BUG-24/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-24", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug24.groups.flatMap((group) => group.requirements), [
    "提交内容卫生检查",
  ]);
  // BUG-21 主规格合并落位:提交内容卫生检查七 scenario(原五个逐字保留,合并提交不误拦
  // 既有行/合并冲突解决时新写入的违规行仍拦新增),需求仍 5 条
  // BUG-23 主规格合并落位:同一需求补 .mjs 排除条款与「.mjs 暂存内容不在检测面」
  // 场景(排尾追加),BUG-21 的七 scenario 逐字保留
  // BUG-24 主规格合并落位:同一需求正文改写触发与归属条款(四种 --continue 收尾
  // 形态 + merge/cherry-pick/revert 的另一侧状态),BUG-23 的八 scenario 逐字保留,
  // 五个新场景(--continue 四形态 + 非 --continue 不触发)排尾追加,需求仍 5 条
  const discipline = validateSpecFile(
    `${SPECS_DIR}/hulane-execution-discipline/${CAPABILITY_SPEC_FILE}`,
    fs.readFileSync(path.join(specsRoot, "hulane-execution-discipline", CAPABILITY_SPEC_FILE), "utf8"),
  );
  const hygieneRequirement = discipline.requirements.find((requirement) => requirement.name === "提交内容卫生检查");
  assert.deepEqual(hygieneRequirement.scenarios, [
    "暂存密钥被拦",
    "占位符豁免",
    "debugger 与 console.log 被拦",
    "--amend 豁免",
    "非 checkable 扩展与空暂存放行",
    "合并提交不误拦既有行",
    "合并冲突解决时新写入的违规行仍拦",
    ".mjs 暂存内容不在检测面",
    "merge --continue 触发两侧归属检查",
    "cherry-pick --continue 触发两侧归属检查",
    "revert --continue 触发两侧归属检查",
    "rebase --continue 按整文件扫描",
    "非 --continue 形态不触发",
  ]);
  // BUG-25 的 delta:lifecycle 一个 MODIFIED 组(派发断点与定时器 + 额度暂停——
  // 工单终态后断点收口 + 定时器命令 closed 自杀)
  const bug25 = validateSpecFile(
    `openspec/changes/archive/BUG-25/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-25", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug25.groups.flatMap((group) => group.requirements), [
    "派发断点与定时器",
    "额度暂停",
  ]);
  // BUG-28 的 delta:lifecycle 一个 ADDED 组(合并门后 CI 异红的合法回退)
  const bug28 = validateSpecFile(
    `openspec/changes/archive/BUG-28/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "BUG-28", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(bug28.groups.flatMap((group) => group.requirements), [
    "合并门后 CI 异红的合法回退(checks_failed)",
  ]);
  // BUG-28 主规格合并落位:回退需求七个 scenario 按序齐备(需求 13→14)
  const retreatRequirement = lifecycle.requirements.find((requirement) => requirement.name === "合并门后 CI 异红的合法回退(checks_failed)");
  assert.deepEqual(retreatRequirement.scenarios, [
    "merging 态 CI 异红回退返工",
    "waiting_human_merge 态对称回退",
    "预算超限转 blocked",
    "抖动仍走自环而非回退",
    "高风险返工后重新过 Gate B",
    "其余事件仍拒绝",
    "授权与守卫零改动",
  ]);
  // BUG-25 主规格合并落位:派发断点与定时器八 scenario(原五个逐字保留,先写断点
  // 再返回定时器补 closed 例外,新增终态收口/收口失败/定时器自杀三个),额度暂停
  // 两 scenario 逐字保留,需求仍 13 条
  const dispatchCheckpointRequirement = lifecycle.requirements.find((requirement) => requirement.name === "派发断点与定时器");
  assert.deepEqual(dispatchCheckpointRequirement.scenarios, [
    "先写断点再返回定时器",
    "定时器命令零误拒",
    "同窗口复用",
    "派发正常结束只更新断点",
    "被打断的派发可识别",
    "终态转换收口断点",
    "收口失败不阻断转换",
    "终态后定时器提前自杀",
  ]);
  const pauseRequirement = lifecycle.requirements.find((requirement) => requirement.name === "额度暂停");
  assert.deepEqual(pauseRequirement.scenarios, [
    "剩余低于阈值暂停",
    "阈值可配",
  ]);
  // REQ-29 的 delta:lifecycle 一个 ADDED 组(等待态统一看护,组内两个需求)
  const req29 = validateSpecFile(
    `openspec/changes/archive/REQ-29/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-29", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req29.groups.flatMap((group) => group.requirements), [
    "看护任务与唤醒标记",
    "看护唤醒处置与单写者保护",
  ]);
  // REQ-29 主规格合并落位:两个看护需求按序追加在末尾(需求 14→16)
  assert.deepEqual(lifecycle.requirements.slice(14).map((requirement) => requirement.name), [
    "看护任务与唤醒标记",
    "看护唤醒处置与单写者保护",
  ]);
  const watchdogRequirement = lifecycle.requirements.find((requirement) => requirement.name === "看护任务与唤醒标记");
  assert.deepEqual(watchdogRequirement.scenarios, [
    "定时器死亡的暂停断点唤醒",
    "过重置时刻的无定时器降级路径也唤醒",
    "在役定时器与正常等待不误触",
    "派发超 TTL 唤醒、记账后不误触",
    "CI 结论探测与网络悬死容忍",
    "取代与复用",
    "命令零误拒与被拒降级",
    "配置缺省回默认与开关",
    "看护旁路无副作用",
  ]);
  const wakeHandlingRequirement = lifecycle.requirements.find((requirement) => requirement.name === "看护唤醒处置与单写者保护");
  assert.deepEqual(wakeHandlingRequirement.scenarios, [
    "A 类标记走 on_wake",
    "C 类活动新鲜续期",
    "C 类悬死重派带警示",
    "C 类续期上限人工升级",
    "B 类先复核再续走",
    "迟到守望通知幂等",
    "消解后的标记与无标记退出均为无操作",
    "看护不越权且自死有兜底",
  ]);
});
