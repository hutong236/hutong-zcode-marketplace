// REQ-9 执行纪律守卫测试。含 --no-verify/密钥形状的字符串只出现在本文件
// 与 spawnSync 的 stdin 输入里,不进入任何 Bash 工具直接执行的命令行。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createWorkItem } from "../hulane/scripts/lib/state-machine.mjs";
import { writeStore } from "../hulane/scripts/lib/state-store.mjs";
import {
  analyzeGitBypass,
  disabledChecks,
  evaluateDisciplineBash,
  evaluateDisciplineEdit,
  isProtectedConfigName,
  scanStagedContent,
} from "../hulane/scripts/lib/discipline.mjs";
import { assertTempDirsRemoved, cleanupTempDirs, makeTempDir, recordedTempDirs } from "./helpers/temp-dir.mjs";

// BUG-22:本套件自建的临时目录一律经 makeTempDir 登记,文件跑完后按记录路径统一
// 删除(只删本进程目录,不做全局扫删),净增为 0;变异自查:去掉 cleanupTempDirs() 本钩子即红
after(() => {
  const dirs = recordedTempDirs();
  cleanupTempDirs();
  assertTempDirsRemoved(dirs);
});

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const guardHook = path.join(repositoryRoot, "hulane", "hooks", "guard.mjs");
const disciplineHook = path.join(repositoryRoot, "hulane", "hooks", "discipline.mjs");

function plainRepository() {
  const root = makeTempDir("hulane-discipline-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "Hulane Test"]]) {
    execFileSync("git", ["config", key, value], { cwd: root });
  }
  return root;
}

function managedRepository({ allowlist } = {}) {
  const root = plainRepository();
  const item = { ...createWorkItem({
    id: "REQ-66",
    issue_number: 66,
    title: "Discipline state",
    risk_level: "low",
    delivery_required: true,
    skip_allowed: false,
  }), status: "doing" };
  writeStore(root, { schema_version: 2, repository: "acme/demo", revision: 0, updated_at: new Date().toISOString(), items: { [item.id]: item } });
  if (allowlist) {
    fs.mkdirSync(path.join(root, ".hulane"), { recursive: true });
    fs.writeFileSync(path.join(root, ".hulane", "guard-allowlist.json"), JSON.stringify(allowlist));
  }
  return root;
}

function stage(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
  execFileSync("git", ["add", file], { cwd: root });
}

function runHook(script, payload, { env } = {}) {
  return spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  });
}

function decision(result) {
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout).hookSpecificOutput;
}

// ── 验收 1/2/5:--no-verify 形态、短旗标簇、多分段与消息体干扰 ────────────────

test("acceptance 1: protected subcommands with --no-verify are denied with a hook-bypass reason", () => {
  for (const command of ['git commit --no-verify -m "x"', "git merge --no-verify", "git push --no-veri"]) {
    const violation = analyzeGitBypass(command);
    assert.ok(violation, command);
    assert.equal(violation.check, "git-bypass");
    assert.match(violation.reason, /Git 钩子不可绕过/);
  }
  // 其余受保护子命令同拦
  for (const command of ["git cherry-pick --no-verify", "git rebase --no-verify", "git am --no-verify"]) {
    assert.ok(analyzeGitBypass(command), command);
  }
  // 引号包裹的旗标仍是旗标(shell 会剥引号传给 git)
  assert.ok(analyzeGitBypass('git commit "--no-verify"'));
});

test("acceptance 2: commit short-flag cluster analysis for -n", () => {
  assert.ok(analyzeGitBypass("git commit -an"), "-an is -a plus -n");
  assert.equal(analyzeGitBypass('git commit -mn "fix"'), null, "n in -mn is -m's message value");
  assert.equal(analyzeGitBypass("git log -n 5"), null, "log is not a protected subcommand");
  assert.equal(analyzeGitBypass("git commit -uno"), null, "-uno means untracked-files=no");
  assert.equal(analyzeGitBypass("git commit -Sn keyid"), null, "S swallows the rest of the cluster");
  assert.equal(analyzeGitBypass("git push -n origin main"), null, "push -n is dry-run, not hook bypass");
});

test("acceptance 5: multi-segment commands and -m message-body interference", () => {
  assert.ok(analyzeGitBypass("a && git commit --no-verify"));
  assert.ok(analyzeGitBypass('echo ok; git commit -m "feat: x" || git push --no-ver'));
  assert.equal(analyzeGitBypass('git commit -m "fix -n bug"'), null, "message body is not scanned as flags");
  assert.equal(analyzeGitBypass('git commit -m "mentions --no-verify in the message"'), null);
  assert.equal(analyzeGitBypass('git commit -m "text && git push --no-verify"'), null, "body stripped before segmentation");
  assert.equal(analyzeGitBypass('git tag -a v1.0.0 -m "bypass --no-verify" && git commit -m "ok"'), null);
});

// ── 验收 3/4:hook-redirect 配置键与环境注入 ─────────────────────────────────

test("acceptance 3: -c / --config-env overrides and git config persistent writes are denied", () => {
  for (const command of [
    "git -c core.hooksPath=/dev/null commit",
    "git -ccore.hooksPath=/dev/null commit",
    "git --config-env core.hooksPath=MYENV commit",
    "git --config-env=core.hooksPath=MYENV commit",
    "git -c include.path=/x merge",
    "git -c includeif.gitworktree.foo.path=/x push",
    "git -c core.HooksPath=/dev/null commit",
  ]) {
    const violation = analyzeGitBypass(command);
    assert.ok(violation, command);
    assert.equal(violation.check, "git-bypass");
    assert.match(violation.reason, /Git 钩子不可绕过/);
  }
  for (const command of [
    "git config core.hooksPath /dev/null",
    "git config --global include.path /x",
    "git config --local core.hooksPath /y",
    "git config --system includeif.gitworktree.foo.path /z",
    "git config core.HooksPath /dev/null",
  ]) {
    assert.ok(analyzeGitBypass(command), command);
  }
  // 非绕过的普通 git 命令放行
  for (const command of [
    "git config user.email x",
    "git config --list",
    "git config --get core.hooksPath",
    "git -c user.name=x commit",
    'git commit -m "feat: ok"',
    "git push origin main",
  ]) {
    assert.equal(analyzeGitBypass(command), null, command);
  }
});

test("acceptance 4: same-command-line GIT_CONFIG_* injection is denied, non-hook keys pass", () => {
  for (const command of [
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/x git commit",
    "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/x git commit",
    "GIT_CONFIG_PARAMETERS='core.hooksPath=/x' git commit",
    'GIT_CONFIG_PARAMETERS="include.path=/x" git push',
  ]) {
    const violation = analyzeGitBypass(command);
    assert.ok(violation, command);
    assert.equal(violation.check, "git-bypass");
  }
  for (const command of [
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git commit",
    "GIT_CONFIG_PARAMETERS='user.name=x' git commit",
    "GIT_CONFIG_VALUE_0=/x git commit",
  ]) {
    assert.equal(analyzeGitBypass(command), null, command);
  }
});

// ── 验收 6/7/8:配置保护清单、首创放行、fail-closed 与非保护面 ───────────────

test("acceptance 6/8: protected config names, case variants, wildcards and non-protected build configs", () => {
  for (const name of [
    ".eslintrc", ".eslintrc.js", ".eslintrc.yaml", "eslint.config.mts",
    ".prettierrc.cjs", "prettier.config.mjs", "biome.jsonc", ".biome.json",
    ".ruff.toml", "ruff.toml", ".shellcheckrc", ".stylelintrc.mjs", "stylelint.config.cts",
    ".markdownlint-cli2.jsonc", ".markdownlintrc", ".eslintignore", ".markdownlintignore",
  ]) {
    assert.equal(isProtectedConfigName(name), true, name);
  }
  // 大小写不敏感(大小写不敏感文件系统上写 .ESLINTRC.JS 落到同一 inode)
  assert.equal(isProtectedConfigName(".ESLINTRC.JS"), true);
  assert.equal(isProtectedConfigName("Eslint.Config.Js"), true);
  // 两条通配:<tool>.config.<qualifier>.<ext> 与 .<tool>rc.<qualifier>.<ext>(含 commitlint/oxlint)
  assert.equal(isProtectedConfigName("eslint.config.base.mjs"), true);
  assert.equal(isProtectedConfigName("prettier.config.shared.cjs"), true);
  assert.equal(isProtectedConfigName(".eslintrc.base.json"), true);
  assert.equal(isProtectedConfigName("commitlint.config.js"), true);
  assert.equal(isProtectedConfigName("oxlint.config.mjs"), true);
  // 构建/测试配置不在保护面
  for (const name of ["vite.config.ts", "vitest.config.ts", "jest.config.js", "playwright.config.ts", "tsconfig.json", "pyproject.toml", "README.md", "package.json"]) {
    assert.equal(isProtectedConfigName(name), false, name);
  }
});

test("acceptance 6/7: existing protected configs deny, first-time creation allows, lstat errors fail closed", () => {
  const root = makeTempDir("hulane-discipline-edit-");
  const existing = path.join(root, ".eslintrc.js");
  fs.writeFileSync(existing, "module.exports = {};\n");
  assert.equal(evaluateDisciplineEdit({ filePath: existing }).allowed, false);
  assert.match(evaluateDisciplineEdit({ filePath: existing }).reason, /应修代码而非弱化检查配置/);
  // 大小写变体 basename(独立新文件名,避免大小写不敏感文件系统冲突)
  const caseVariant = path.join(root, "sub-upper", ".ESLINTRC.JS");
  fs.mkdirSync(path.dirname(caseVariant), { recursive: true });
  fs.writeFileSync(caseVariant, "module.exports = {};\n");
  assert.equal(evaluateDisciplineEdit({ filePath: caseVariant }).allowed, false);
  // 通配变体且已存在
  const wildcard = path.join(root, "eslint.config.base.mjs");
  fs.writeFileSync(wildcard, "export default {};\n");
  assert.equal(evaluateDisciplineEdit({ filePath: wildcard }).allowed, false);

  // 首创放行
  assert.equal(evaluateDisciplineEdit({ filePath: path.join(root, "nested", "eslint.config.mjs") }).allowed, true);
  // 非保护名且已存在:放行
  const buildConfig = path.join(root, "vite.config.ts");
  for (const name of ["vite.config.ts", "jest.config.js", "tsconfig.json", "pyproject.toml"]) {
    fs.writeFileSync(path.join(root, name), "content\n");
    assert.equal(evaluateDisciplineEdit({ filePath: path.join(root, name) }).allowed, true, name);
  }
  assert.equal(evaluateDisciplineEdit({ filePath: buildConfig }).allowed, true);
  // 缺 file_path:无检查对象,放行
  assert.equal(evaluateDisciplineEdit({}).allowed, true);

  // lstat EACCES → fail-closed deny(父目录去掉 x 位,lstat 不可达)
  const locked = path.join(root, "locked");
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, ".eslintrc.js"), "module.exports = {};\n");
  fs.chmodSync(locked, 0o000);
  try {
    const result = evaluateDisciplineEdit({ filePath: path.join(locked, ".eslintrc.js") });
    assert.equal(result.allowed, false);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

// ── 验收 9/10/11:提交内容卫生 ────────────────────────────────────────────────

test("acceptance 9: staged secret shapes deny with file and line in the reason", () => {
  const root = plainRepository();
  stage(root, "src/token.ts", 'const anthropicKey = "sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ12";\n');
  let violations = scanStagedContent(root, 'git commit -m "feat: keys"');
  assert.ok(Array.isArray(violations) && violations.length > 0);
  assert.match(violations[0].reason, /src\/token\.ts:1/);
  assert.match(violations[0].reason, /密钥/);

  stage(root, "src/aws.ts", "const aws = 'AKIAIOSFODNN7EXAMPLE';\n");
  violations = scanStagedContent(root, "git commit");
  assert.ok(violations.some((entry) => entry.reason.includes("src/aws.ts:1")));

  stage(root, "src/generic.ts", 'config.apiKey = "real9secret";\nconfig.api_key = "another8secret8value";\n');
  violations = scanStagedContent(root, "git commit");
  assert.ok(violations.some((entry) => entry.reason.includes("src/generic.ts:1")));
  assert.ok(violations.some((entry) => entry.reason.includes("src/generic.ts:2")));

  // 整链路:Bash 编排层同样 deny
  const verdict = evaluateDisciplineBash({ cwd: root, command: 'git commit -m "feat: keys"' });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /src\/token\.ts:1/);
});

test("acceptance 10: obvious placeholder secrets are exempted", () => {
  const root = plainRepository();
  stage(root, "src/placeholders.ts", [
    'apiKey: "REPLACE_ME",',
    "api_key: process.env.API_KEY,",
    'apiKey: "<KEY>",',
    'apiKey: "${KEY}",',
    'apiKey: "",',
    'apiKey: "YOUR_API_KEY",',
    "apiKey: 'TODO',",
  ].join("\n") + "\n");
  assert.deepEqual(scanStagedContent(root, "git commit"), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "feat: placeholders"' }).allowed, true);
});

test("acceptance 11: debugger and console.log deny, comments pass, amend and non-checkable pass", () => {
  const root = plainRepository();
  stage(root, "src/main.py", "def run():\n    debugger\n");
  let violations = scanStagedContent(root, 'git commit -m "wip"');
  assert.ok(violations.some((entry) => entry.reason.includes("src/main.py:2") && entry.reason.includes("debugger")));

  stage(root, "src/app.ts", 'console.log("debug");\n');
  violations = scanStagedContent(root, "git commit");
  assert.ok(violations.some((entry) => entry.reason.includes("src/app.ts:1") && entry.reason.includes("console.log")));

  // 注释行不误报
  const clean = plainRepository();
  stage(clean, "src/clean.ts", [
    "// console.log('commented out')",
    " * console.log('inside a jsdoc block')",
    "# console.log('hash style')",
    "// debugger was here in a comment",
    "const value = config.apiKey || process.env.API_KEY;",
  ].join("\n") + "\n");
  stage(clean, "src/clean.py", "# debugger mentioned in a comment only\n");
  assert.deepEqual(scanStagedContent(clean, "git commit"), []);

  // --amend 不触发;空暂存/仅 .md 放行;git 失败返回 null
  assert.equal(scanStagedContent(clean, "git commit --amend --no-edit"), null);
  assert.equal(evaluateDisciplineBash({ cwd: clean, command: "git commit --amend --no-edit" }).allowed, true);
  const empty = plainRepository();
  assert.deepEqual(scanStagedContent(empty, 'git commit -m "empty"'), []);
  stage(empty, "README.md", "# docs only\n");
  assert.deepEqual(scanStagedContent(empty, "git commit"), []);
  assert.equal(evaluateDisciplineBash({ cwd: empty, command: 'git commit -m "docs"' }).allowed, true);
  const notGit = makeTempDir("hulane-discipline-nogit-");
  assert.equal(scanStagedContent(notGit, "git commit"), null);
  assert.equal(scanStagedContent(root, "npm run build"), null, "non-commit commands never trigger the scan");
});

// ── 验收 12/13:全局生效与逃生口 ──────────────────────────────────────────────

test("acceptance 12: git-bypass discipline applies globally, including non-hulane repositories", () => {
  const root = plainRepository(); // 无 .hulane 控制根:非 hulane 管理仓
  const output = decision(runHook(guardHook, {
    hook_event_name: "PreToolUse",
    cwd: root,
    tool_input: { command: 'git commit --no-verify -m "x"' },
  }));
  assert.equal(output.permissionDecision, "deny");
  assert.match(output.permissionDecisionReason, /Git 钩子不可绕过/);
  const notGit = makeTempDir("hulane-discipline-anywhere-");
  assert.equal(evaluateDisciplineBash({ cwd: notGit, command: "git merge --no-verify" }).allowed, false);
});

test("acceptance 13: HULANE_DISCIPLINE_DISABLE only honors the hook process environment", () => {
  // 进程环境逃生口(库层)
  delete process.env.HULANE_DISCIPLINE_DISABLE;
  const root = plainRepository();
  stage(root, "src/noisy.ts", 'console.log("noise");\n');
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "wip"' }).allowed, false);
  try {
    process.env.HULANE_DISCIPLINE_DISABLE = "commit-quality";
    assert.ok(disabledChecks().has("commit-quality"));
    assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "wip"' }).allowed, true);
    // 逃生口只放行对应检查:git-bypass 仍拦
    assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit --no-verify -m "x"' }).allowed, false);
    process.env.HULANE_DISCIPLINE_DISABLE = "git-bypass";
    // merge 不是 commit:commit-quality 不触发,单独验证 git-bypass 逃生口
    assert.equal(evaluateDisciplineBash({ cwd: root, command: "git merge --no-verify" }).allowed, true);
    // 只禁 git-bypass 时,commit-quality 仍拦暂存里的 console.log
    assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "wip"' }).allowed, false);
    process.env.HULANE_DISCIPLINE_DISABLE = "bogus,commit-quality";
    assert.deepEqual([...disabledChecks()], ["commit-quality"], "unknown names are ignored");
  } finally {
    delete process.env.HULANE_DISCIPLINE_DISABLE;
  }

  // 进程环境逃生口(hook 进程层,spawnSync env 注入)
  const hooked = decision(runHook(guardHook, {
    hook_event_name: "PreToolUse",
    cwd: root,
    tool_input: { command: 'git commit -m "wip"' },
  }, { env: { HULANE_DISCIPLINE_DISABLE: "commit-quality" } }));
  assert.equal(hooked.permissionDecision, "allow");

  // 命令内联同名赋值不可自禁(进程环境未设)
  const selfDisable = evaluateDisciplineBash({
    cwd: root,
    command: "HULANE_DISCIPLINE_DISABLE=git-bypass git commit --no-verify",
  });
  assert.equal(selfDisable.allowed, false);
  assert.match(selfDisable.reason, /Git 钩子不可绕过/);
});

// ── 验收 14/15:fail-closed 与纪律优先 ───────────────────────────────────────

test("acceptance 14: discipline main flow fails closed on internal errors and malformed stdin", () => {
  assert.equal(evaluateDisciplineBash({ get command() { throw new Error("boom"); } }).allowed, false);
  assert.match(evaluateDisciplineBash({ get command() { throw new Error("boom"); } }).reason, /fail-closed/);
  assert.equal(evaluateDisciplineEdit({ get filePath() { throw new Error("boom"); } }).allowed, false);
  assert.match(evaluateDisciplineEdit({ get filePath() { throw new Error("boom"); } }).reason, /fail-closed/);

  // hook 入口:stdin JSON 解析失败 → deny(fail-closed)
  const badGuard = spawnSync(process.execPath, [guardHook], { input: "not json at all", encoding: "utf8" });
  assert.equal(JSON.parse(badGuard.stdout).hookSpecificOutput.permissionDecision, "deny");
  const badDiscipline = spawnSync(process.execPath, [disciplineHook], { input: "not json at all", encoding: "utf8" });
  assert.equal(JSON.parse(badDiscipline.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(badDiscipline.stdout).hookSpecificOutput.permissionDecisionReason, /fail-closed/);
});

test("acceptance 15: a discipline deny outranks whitelist and token authorizations", () => {
  const root = managedRepository({ allowlist: ["hutong236/hutong-zcode-marketplace"] });
  const remote = "https://github.com/hutong236/hutong-zcode-marketplace.git";
  // 正向对照:无绕过旗标时该推送本会被白名单放行
  const control = decision(runHook(guardHook, {
    hook_event_name: "PreToolUse",
    cwd: root,
    tool_input: { command: `git push ${remote} main` },
  }));
  assert.equal(control.permissionDecision, "allow");
  assert.match(control.permissionDecisionReason, /exempt remote/);
  // 带 --no-verify:纪律 deny 优先
  const denied = decision(runHook(guardHook, {
    hook_event_name: "PreToolUse",
    cwd: root,
    tool_input: { command: `git push --no-verify ${remote} main` },
  }));
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /Git 钩子不可绕过/);
});

// ── Edit/Write 薄入口协议(hooks/discipline.mjs) ─────────────────────────────

test("discipline Edit/Write entry speaks the PreToolUse protocol with file_path and file fallbacks", () => {
  const root = makeTempDir("hulane-discipline-entry-");
  const existing = path.join(root, ".eslintrc.js");
  fs.writeFileSync(existing, "module.exports = {};\n");

  const denied = decision(runHook(disciplineHook, {
    hook_event_name: "PreToolUse",
    tool_input: { file_path: existing },
  }));
  assert.equal(denied.permissionDecision, "deny");
  assert.match(denied.permissionDecisionReason, /应修代码而非弱化检查配置/);

  const fallback = decision(runHook(disciplineHook, {
    hook_event_name: "PreToolUse",
    tool_input: { file: existing },
  }));
  assert.equal(fallback.permissionDecision, "deny");

  const allowed = decision(runHook(disciplineHook, {
    hook_event_name: "PreToolUse",
    tool_input: { file_path: path.join(root, "src", "main.ts") },
  }));
  assert.equal(allowed.permissionDecision, "allow");
});

test("acceptance 17: hooks.json wires Bash→guard.mjs and Edit|Write→discipline.mjs process hooks", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "hulane", "hooks", "hooks.json"), "utf8"));
  const preToolUse = hooks.hooks.PreToolUse;
  const bash = preToolUse.find((entry) => entry.matcher === "Bash");
  assert.ok(bash, "Bash matcher entry must remain");
  assert.ok(bash.hooks.every((hook) => hook.type === "process" && hook.args.some((arg) => arg.endsWith("guard.mjs"))));
  const editWrite = preToolUse.find((entry) => entry.matcher === "Edit|Write");
  assert.ok(editWrite, "Edit|Write matcher entry is missing");
  assert.ok(editWrite.hooks.every((hook) => hook.type === "process" && hook.args.some((arg) => arg.endsWith("discipline.mjs"))));
});

// ── 验收 11 附属:Bash 编排层对干净暂存的普通提交零打扰 ───────────────────────

test("clean staged content commits without discipline interference", () => {
  const root = plainRepository();
  stage(root, "src/clean-feature.ts", "export const value = 1;\n");
  const verdict = evaluateDisciplineBash({ cwd: root, command: 'git commit -m "feat: clean"' });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.reason, "No discipline violation");
});

// ── BUG-21:合并提交只检查两侧父版本都没有的行 ────────────────────────────────
//
// 用例名前缀对应 Issue #30 的验收标准:AC1 合并进行时任一侧既有行不拦、AC2 冲突解决时
// 新写入的违规行仍拦、AC3 非合并提交行为不变、AC4 MERGE_HEAD 判定不可得时按非合并
// 处理(AC5 规格同步由 test/specs.test.mjs 记账);钉实现取舍的用例用 impl 前缀。
//
// 全部在临时 git 仓库里做真实合并,同时走 scanStagedContent(库层)与
// evaluateDisciplineBash(Bash 编排层)两个入口。三个事实决定了用例写法:
//   · 非交互(spawnSync 无 TTY)下干净的 git merge 会立即自动提交,MERGE_HEAD 随之
//     消失;要停在 REQ-3 事故现场那种「已暂存、未提交」的合并进行中状态必须加
//     --no-commit。
//   · 两侧改动落在相邻行会被 git 判为冲突,所以无冲突用例里两侧改的不是同一行、
//     中间隔着未改动的行。
//   · 临时仓初始分支名受 init.defaultBranch 影响(main 或 master),用例里的「main
//     一侧」都指它,下面统称 trunk。
//
// 本段自建的临时仓与全文件其他临时目录一样经 makeTempDir 登记,文件跑完后由文件级
// after 钩子按记录路径统一删除(BUG-22),不再往系统临时目录追加残留。

const MERGE_HEAD_PROBE = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
const BASE_APP = [
  'export const label = "base";',
  'export const note = "keep";',
  "export const version = 1;",
  "export const done = true;",
].join("\n") + "\n";
const FEATURE_APP = BASE_APP.replace('"base"', '"feature"');
// main 一侧自带的调试输出:函数体内、带缩进——REQ-3 被拦的就是这种行(测试文件里的
// 一条 console.log),顶格写法盖不住「父版本行集合被 trim」这类回归
const MAIN_TRACE = [
  "export function trace() {",
  '  console.log("wb010");',
  "}",
].join("\n") + "\n";
const MAIN_APP = BASE_APP + MAIN_TRACE;

function gitIn(root, args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

// 本段自建的临时仓经 plainRepository→makeTempDir 登记,文件跑完后由文件级 after
// 钩子按记录路径统一删除(BUG-22 起全文件统一清理,不再各自为政)

// 合并用例的临时仓:在 plainRepository 之上关掉两项全局配置可能带来的干扰——提交签名
// (commit.gpgsign=true 的机器上非交互提交会卡在签名提示上)与换行符转换(CRLF 用例
// 要求暂存区与父版本都是原始 blob)
function mergeRepository() {
  const root = plainRepository();
  for (const [key, value] of [["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) {
    execFileSync("git", ["config", key, value], { cwd: root });
  }
  return root;
}

function commitStaged(root, message) {
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: root });
}

function checkout(root, branch) {
  execFileSync("git", ["checkout", "-q", branch], { cwd: root });
}

// 分叉骨架:trunk 提交 base(缺省 BASE_APP)→ feature 分支执行 onFeature → 切回 trunk
// 执行 onMain → 切回 feature 合并 trunk(mergeArgs 缺省 --no-commit,停在合并进行中)。
// onFeature / onMain 各自负责暂存并提交。返回的 merged 是 git merge 的结果,由用例
// 断言是干净合并(状态码 0)还是冲突停住(状态码 1)。
function divergeAndMerge({ onFeature, onMain, mergeArgs = ["--no-commit", "--no-edit"], base = BASE_APP }) {
  const root = mergeRepository();
  const trunk = gitIn(root, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
  stage(root, "src/app.ts", base);
  commitStaged(root, "base");
  execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: root });
  onFeature(root);
  checkout(root, trunk);
  onMain(root);
  checkout(root, "feature");
  const merged = gitIn(root, ["merge", ...mergeArgs, trunk]);
  return { root, trunk, merged };
}

// REQ-3 现场:feature 改 app.ts 第 1 行,main 在文件末尾追加 MAIN_TRACE,feature 上合并
// trunk 并停在合并进行中(--no-commit)
function req3Merge() {
  const result = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/app.ts", FEATURE_APP);
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/app.ts", MAIN_APP);
      commitStaged(root, "main side");
    },
  });
  assert.equal(result.merged.status, 0, result.merged.stderr);
  assert.equal(gitIn(result.root, MERGE_HEAD_PROBE).status, 0);
  return result;
}

// HEAD 一侧现场:feature(合并后的 HEAD 一侧)把第 1 行换成非注释 console.log 并已落库,
// main 改第 4 行 → 该文件因 main 的改动进入暂存区。那行 console.log 只在 HEAD 一侧有,
// 靠「合并进行中」的判定才被豁免
function headSideMerge() {
  const result = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/app.ts", BASE_APP.replace('export const label = "base";', 'console.log("feature debug");'));
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/app.ts", BASE_APP.replace("done = true", 'done = "main"'));
      commitStaged(root, "main side");
    },
  });
  assert.equal(result.merged.status, 0, result.merged.stderr);
  assert.equal(gitIn(result.root, MERGE_HEAD_PROBE).status, 0);
  return result;
}

// 用 git 自带的 trace2 事件日志(GIT_TRACE2_EVENT,git ≥ 2.22)记下 fn 期间每次 git 调用的
// 参数,用来核对父版本查询有没有发生——不改 PATH、不加垫片
function gitCallsDuring(fn) {
  const trace = path.join(makeTempDir("hulane-discipline-trace-"), "git.jsonl");
  const original = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    fn();
    return fs.readFileSync(trace, "utf8").split("\n").flatMap((line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return [];
      }
      return event.event === "start" ? [event.argv.slice(1)] : [];
    });
  } finally {
    if (original === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = original;
    fs.rmSync(path.dirname(trace), { recursive: true, force: true });
  }
}
// 父版本查询:HEAD 一侧按 "HEAD:<path>" 取;另一侧(合并 MERGE_HEAD / 拣选
// CHERRY_PICK_HEAD / 还原 REVERT_HEAD^)按解析出的提交号取("<40 位十六进制>:<path>")
const isParentLookup = (args) => args[0] === "show" && /^(HEAD|MERGE_HEAD|[0-9a-f]{40}):/.test(args[1] ?? "");

// 冲突骨架:两侧改 app.ts 第 4 行 → 冲突停住;main 一侧另自带一行既有
// console.log,供冲突解决用例区分「既有行」与「新写入的行」
function conflictedMerge() {
  const result = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/app.ts", BASE_APP.replace("done = true", 'done = "feature"'));
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/app.ts", BASE_APP.replace("done = true", 'done = "main"') + 'console.log("main debug");\n');
      commitStaged(root, "main side");
    },
    mergeArgs: ["--no-edit"],
  });
  assert.equal(result.merged.status, 1, "两侧改同一行必须冲突停住");
  assert.equal(gitIn(result.root, MERGE_HEAD_PROBE).status, 0, "冲突停住时 MERGE_HEAD 已存在");
  return result;
}

test("BUG-21 AC1: a merge commit no longer flags a console.log brought in by main (REQ-3 repro)", () => {
  // REQ-3 复现:feature 改 app.ts 一处;main 在另一处加一段带缩进的 console.log(MAIN_TRACE)
  const root = mergeRepository();
  const trunk = gitIn(root, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
  stage(root, "src/app.ts", BASE_APP);
  commitStaged(root, "base");
  execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: root });
  stage(root, "src/app.ts", FEATURE_APP);
  commitStaged(root, "feature side");

  // 合并前对照:feature 上普通暂存一个含非注释 console.log 的改动,此时没有
  // MERGE_HEAD,仍是整文件扫描——修复只作用于合并进行中
  stage(root, "src/app.ts", FEATURE_APP + 'console.log("local");\n');
  const beforeMerge = scanStagedContent(root, 'git commit -m "local"');
  assert.deepEqual(beforeMerge.map((entry) => entry.reason), ["src/app.ts:5 console.log 调试输出"]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "local"' }).allowed, false);
  // 撤回该改动,feature 与 HEAD 重新一致,合并才能干净
  stage(root, "src/app.ts", FEATURE_APP);

  // main 一侧:另一处追加 MAIN_TRACE(REQ-3 里 main 自带的调试输出)
  checkout(root, trunk);
  stage(root, "src/app.ts", MAIN_APP);
  commitStaged(root, "main side");
  checkout(root, "feature");
  const merged = gitIn(root, ["merge", "--no-commit", "--no-edit", trunk]);
  assert.equal(merged.status, 0, merged.stderr);
  // 现场核对:MERGE_HEAD 存在,暂存区就是自动合并结果(含 main 带来的那段调试输出)
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 0);
  assert.equal(gitIn(root, ["show", ":src/app.ts"]).stdout, FEATURE_APP + MAIN_TRACE);
  assert.equal(gitIn(root, ["show", ":src/app.ts"]).stdout.split("\n")[5], '  console.log("wb010");');

  assert.deepEqual(scanStagedContent(root, 'git commit -m "merge main"'), []);
  const verdict = evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.reason, "No discipline violation");
});

test("BUG-21 AC1: a file added by main with its own console.log passes the merge commit", () => {
  const { root, merged } = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/feature.ts", "export const feature = true;\n");
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/added.ts", 'console.log("added on main");\n');
      commitStaged(root, "main side");
    },
  });
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 0);
  // HEAD 一侧取不到该路径(当空集),那行只在 MERGE_HEAD 一侧有 → 仍算既有行
  assert.equal(gitIn(root, ["show", "HEAD:src/added.ts"]).status, 128);
  assert.equal(gitIn(root, ["show", ":src/added.ts"]).stdout, 'console.log("added on main");\n');
  assert.deepEqual(scanStagedContent(root, "git commit"), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, true);
});

test("BUG-21 AC1: a console.log line HEAD already has is not flagged when the merge touches the file", () => {
  const { root } = headSideMerge();
  // 现场核对:暂存区 = HEAD 一侧的 console.log 行 + main 改动的第 4 行
  assert.equal(
    gitIn(root, ["show", ":src/app.ts"]).stdout,
    'console.log("feature debug");\nexport const note = "keep";\nexport const version = 1;\nexport const done = "main";\n',
  );
  assert.deepEqual(scanStagedContent(root, "git commit"), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, true);
});

test("BUG-21 AC1: CRLF blobs are compared raw, a line carried in by main is exempt and a new CRLF line is denied", () => {
  // 父版本与暂存区都是带 \r\n 的原始 blob:两侧都按 \n 切分、原样比较,既有行带着 \r 也
  // 对得上。暂存一侧若改成按 /\r?\n/ 切分(行尾的 \r 被吃掉),既有行就对不上而被误拦——
  // 这条用例专门钉这个。新写入的违规行(同样以 \r\n 结尾)照拦
  const crlf = (text) => text.replaceAll("\n", "\r\n");
  const mergedApp = FEATURE_APP + MAIN_TRACE;
  const { root, merged } = divergeAndMerge({
    base: crlf(BASE_APP),
    onFeature(root) {
      stage(root, "src/app.ts", crlf(FEATURE_APP));
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/app.ts", crlf(MAIN_APP));
      commitStaged(root, "main side");
    },
  });
  assert.equal(merged.status, 0, merged.stderr);
  // 现场核对:暂存区是原始 CRLF blob(行尾的 \r 还在)
  assert.equal(gitIn(root, ["show", ":src/app.ts"]).stdout, crlf(mergedApp));
  assert.deepEqual(scanStagedContent(root, 'git commit -m "merge main"'), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, true);
  // 合并后新写入一行以 \r\n 结尾的 debugger(两侧都没有):照拦,行号取暂存区行号
  stage(root, "src/app.ts", crlf(mergedApp) + "debugger;\r\n");
  const expected = [`src/app.ts:${mergedApp.split("\n").length} debugger 语句`];
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), expected);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, false);
});

test("BUG-21 AC2: lines written while resolving a conflict are denied with staged line numbers", () => {
  const { root } = conflictedMerge();
  // 冲突解决:第 4 行取两侧都没有的值;新写入一行 console.log 与一行 debugger;再把
  // main 那行既有 console.log 改了缩进抄一份(原样比较、不 trim:缩进不同就是两侧都
  // 没有的行);main 带来的原行保留,不该被报
  const resolved = [
    'export const label = "base";',
    'export const note = "keep";',
    "export const version = 1;",
    'export const done = "resolved";',
    'console.log("debug");',
    "debugger;",
    '  console.log("main debug");',
    'console.log("main debug");',
  ].join("\n") + "\n";
  stage(root, "src/app.ts", resolved); // git add 即把该路径标记为已解决
  assert.equal(gitIn(root, ["show", ":src/app.ts"]).stdout, resolved);
  // 行号取这些行在暂存区里的实际位置
  const expected = [
    `src/app.ts:${resolved.split("\n").indexOf('console.log("debug");') + 1} console.log 调试输出`,
    `src/app.ts:${resolved.split("\n").indexOf("debugger;") + 1} debugger 语句`,
    `src/app.ts:${resolved.split("\n").indexOf('  console.log("main debug");') + 1} console.log 调试输出`,
  ];
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), expected);
  const verdict = evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, expected.join(";"));
});

test("BUG-21 AC2: a debugger line appended to a file brought in by main is denied (no console.log in the file)", () => {
  // main 新增 added.ts(干净内容):合并后该文件只在 MERGE_HEAD 一侧有,HEAD 一侧取不到
  // → 当空集;空集不豁免任何行,新写入的违规行照报。文件里没有 console.log:钉住惰性
  // 预判认的是 findLineIssues 的全部违规类型——只认 console.log 的写法会把这类文件整个放过
  const { root, merged } = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/feature.ts", "export const feature = true;\n");
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/added.ts", 'export const added = "on main";\n');
      commitStaged(root, "main side");
    },
  });
  assert.equal(merged.status, 0, merged.stderr);
  // 合并后暂存区里有人给该文件追加一行 debugger(两侧都没有)
  stage(root, "src/added.ts", 'export const added = "on main";\ndebugger;\n');
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/added.ts:2 debugger 语句"]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, false);
});

test("BUG-21 AC2: a secret line written while resolving a conflict is denied (no console.log in the file)", () => {
  // 解决内容里没有 console.log,只有一行密钥形状:与上一条同理,钉住预判对密钥形状同样认
  const { root } = conflictedMerge();
  const resolved = [
    'export const label = "base";',
    'export const note = "keep";',
    "export const version = 1;",
    'export const done = "resolved";',
    'const anthropicKey = "sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ12";',
  ].join("\n") + "\n";
  stage(root, "src/app.ts", resolved);
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/app.ts:5 疑似硬编码密钥(Anthropic API key)"]);
  const verdict = evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /src\/app\.ts:5 疑似硬编码密钥/);
});

test("BUG-21 AC3: non-merge commit touching a file with a legacy console.log is still denied", () => {
  const root = mergeRepository();
  // 历史上就含非注释 console.log 的文件
  stage(root, "src/legacy.ts", 'console.log("legacy");\nexport const value = 1;\n');
  commitStaged(root, "legacy");
  // 普通提交只改第 2 行,那行 console.log 原样未动:没有 MERGE_HEAD,仍整文件扫描
  stage(root, "src/legacy.ts", 'console.log("legacy");\nexport const value = 2;\n');
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  const violations = scanStagedContent(root, 'git commit -m "bump"');
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/legacy.ts:1 console.log 调试输出"]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "bump"' }).allowed, false);
});

test("BUG-21 AC4: an unparseable MERGE_HEAD falls back to the whole-file scan", () => {
  const { root } = req3Merge();
  // 对照:判定正常(解析得出 MERGE_HEAD)时这一现场放行
  assert.deepEqual(scanStagedContent(root, 'git commit -m "merge main"'), []);
  // 判定命令失败:MERGE_HEAD 内容不是合法对象名,rev-parse 退出码非 0(diff / show
  // 照常可用)。此时不得当作合并放宽——退回整文件扫描,main 带来的那行照报
  fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), "not-a-commit\n");
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/app.ts:6 console.log 调试输出"]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, false);
});

test("BUG-21 AC4: an unparseable MERGE_HEAD grants no exemption, even for a line HEAD already has", () => {
  // 上一条里被拦的行只在 MERGE_HEAD 一侧,「判定失败也当合并(拿 HEAD 兜底)」的写法仍能
  // 通过。这里换成 HEAD 一侧既有的 console.log:判定正常时靠合并判定豁免(对照);
  // MERGE_HEAD 不可解析后没有合并判定,不得退而拿 HEAD 一侧当依据,HEAD 自己就有的
  // 那行照报
  const { root } = headSideMerge();
  assert.deepEqual(scanStagedContent(root, "git commit"), []);
  fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), "not-a-commit\n");
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  const violations = scanStagedContent(root, 'git commit -m "merge main"');
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/app.ts:1 console.log 调试输出"]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, false);
});

test("BUG-21 impl: no parent lookup when a file has no candidate lines", () => {
  // 大合并里干净文件占多数:它们本来无从报告,取父版本只是白费进程(每文件两次 git show,
  // 200 个文件上限时约 3 秒,贴近 hooks.json 里 PreToolUse 钩子的 timeoutMs=5000)
  const { root, merged } = divergeAndMerge({
    onFeature(root) {
      stage(root, "src/app.ts", FEATURE_APP);
      commitStaged(root, "feature side");
    },
    onMain(root) {
      stage(root, "src/app.ts", BASE_APP.replace("done = true", 'done = "main"'));
      commitStaged(root, "main side");
    },
  });
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 0);
  let violations;
  const calls = gitCallsDuring(() => { violations = scanStagedContent(root, "git commit"); });
  assert.deepEqual(violations, []);
  // 暂存内容照常读取(放行是因为干净,不是因为没扫),父版本查询一次都没发生
  assert.ok(calls.some((args) => args[0] === "show" && args[1] === ":src/app.ts"));
  assert.deepEqual(calls.filter(isParentLookup), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "merge main"' }).allowed, true);
});

test("BUG-21 impl: both parents are looked up once a file has a candidate line", () => {
  // 上一条用例的对照:同一个 trace2 机制下,REQ-3 现场(有候选行)确实各取一次 HEAD 与
  // MERGE_HEAD(MERGE_HEAD 一侧按解析出的提交号取)
  const { root } = req3Merge();
  const mergeHead = gitIn(root, MERGE_HEAD_PROBE).stdout.trim();
  let violations;
  const calls = gitCallsDuring(() => { violations = scanStagedContent(root, "git commit"); });
  assert.deepEqual(violations, []);
  assert.deepEqual(calls.filter(isParentLookup), [
    ["show", "HEAD:src/app.ts"],
    ["show", `${mergeHead}:src/app.ts`],
  ]);
});

// ── BUG-23:.mjs 刻意不在提交内容卫生检测面(数据定案,现状回归) ────────────────
//
// 2026-12-03 全仓实测(数据见 openspec/changes/archive/BUG-23/decisions.md):46 个
// .mjs 的行规则命中面 53 条全部是守卫自身规则文本与测试夹具字面量,其余 42 个文件
// 0 行真实调试残留;纳入 .mjs 后非合并提交触碰守卫源码、其测试与记账文件
// (specs.test.mjs 是本仓改动频率最高的文件)即被整文件扫描误拦,豁免语义(方案 B)
// 超出本单授权。故维持排除。若未来实施纳入/豁免,本段用例随之改写。
test("BUG-23: a staged .mjs file stays outside the commit-quality scan while the same .js content is denied", () => {
  const root = plainRepository();
  try {
    // .mjs 带全部三类违规形状:现状(扩展名清单不含 .mjs)必须整体放行
    const violationLines = [
      'console.log("debug residue");',
      "debugger;",
      'const anthropicKey = "sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ12";',
    ];
    stage(root, "src/tool.mjs", violationLines.join("\n") + "\n");
    assert.deepEqual(scanStagedContent(root, "git commit"), []);
    assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "feat: tool"' }).allowed, true);
    // 对照:同内容的 .js 仍被拦——排除面只在扩展名清单,不是检测逻辑放水
    stage(root, "src/tool.js", violationLines.join("\n") + "\n");
    const violations = scanStagedContent(root, "git commit");
    assert.ok(violations.length > 0, "the same content in .js must stay checkable");
    assert.ok(violations.every((entry) => entry.reason.startsWith("src/tool.js:")), violations.map((entry) => entry.reason).join(";"));
    assert.equal(evaluateDisciplineBash({ cwd: root, command: 'git commit -m "feat: tool"' }).allowed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── BUG-24:四种 --continue 收尾形态同样触发提交内容卫生检查 ──────────────────
//
// 用例名前缀对应 Issue #35 的验收标准:AC1 merge --continue 复用 BUG-21 两侧归属、
// AC2 cherry-pick --continue 被拣提交即另一侧、AC3 revert --continue 另一侧是被还原
// 提交的父版本、AC4 rebase --continue 无豁免整文件扫描、AC5 触发矩阵;impl 前缀钉
// 父版本查询的实际取法。四种形态全部在真实临时仓里构造「冲突已解决、--continue 待
// 执行」的 PreToolUse 现场(与 REQ-3 事故同构),豁免路径顺带做一次真实 --continue
// 收尾(GIT_EDITOR=true 防交互),证明现场就是 git 自己认的进行中状态而非手造。
//
// 2026-12-03 私有临时仓实测(darwin 本机 git,数据见归档 decisions):
//   · 停住的 merge:MERGE_HEAD 存在且收尾时仍在 → BUG-21 归属原样复用;
//   · 停住的 cherry-pick:CHERRY_PICK_HEAD(=被拣提交)存在,无 MERGE_HEAD,被拣
//     提交的树就是带入内容的来源 → 另一侧取 CHERRY_PICK_HEAD;
//   · 停住的 revert:REVERT_HEAD(=被还原提交)存在,且恢复行只在 REVERT_HEAD^ 的
//     树里(被还原提交的树里恰恰没有)→ 另一侧取 REVERT_HEAD^,取 REVERT_HEAD
//     本身会把干净恢复的违规行整批误拦(REQ-3 同类停等);
//   · 停住的 rebase:三种状态文件全无,只有 .git/rebase-merge 后端目录 → 整文件
//     扫描,刻意不造新豁免。
// 既有行不拦 + 新写违规行拦的矩阵按形态逐一落用例;本段临时仓全部经
// plainRepository→makeTempDir 登记,文件跑完后由文件级 after 钩子按记录路径统一
// 删除(BUG-22 登记制,净增为 0),AC5 的 plainRepository 用例另带 try/finally 提前
// 收走(与清理钩子幂等)。

// 拣选现场:被拣提交改第 1 行并在末尾带一行自己的 console.log(带入的既有违规行),
// trunk 也改第 1 行 → 拣选停在第 1 行冲突上
const PICKED_APP = [
  'export const label = "picked";',
  'export const note = "keep";',
  "export const version = 1;",
  "export const done = true;",
  'console.log("picked residue");',
].join("\n") + "\n";
const TRUNK_PICK_APP = BASE_APP.replace('label = "base"', 'label = "trunk"');

function cherryPickConflict() {
  const root = mergeRepository();
  const trunk = gitIn(root, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
  stage(root, "src/app.ts", BASE_APP);
  commitStaged(root, "base");
  execFileSync("git", ["checkout", "-q", "-b", "side"], { cwd: root });
  stage(root, "src/app.ts", PICKED_APP);
  commitStaged(root, "picked side");
  const picked = gitIn(root, ["rev-parse", "HEAD"]).stdout.trim();
  checkout(root, trunk);
  stage(root, "src/app.ts", TRUNK_PICK_APP);
  commitStaged(root, "trunk side");
  const picked_ = gitIn(root, ["cherry-pick", picked]);
  assert.equal(picked_.status, 1, "两侧改同一行必须冲突停住");
  // 现场核对:CHERRY_PICK_HEAD(=被拣提交)存在,MERGE_HEAD 不存在
  assert.equal(gitIn(root, ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]).stdout.trim(), picked);
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  return { root, picked };
}

// 还原现场:历史顺序 base(带 console.log)→ cleanup(删掉它)→ tip(改相邻的第 1
// 行);还原 cleanup 停在冲突上。恢复行(console.log)在 REVERT_HEAD^ 的树里、不在
// REVERT_HEAD(cleanup 自己的树)里——「另一侧必须取父版本」的实测依据钉在 helper 里
const REVERT_BASE_APP = [
  'export const label = "base";',
  'console.log("legacy");',
  'export const note = "keep";',
  "export const version = 1;",
  "export const done = true;",
].join("\n") + "\n";
const REVERT_CLEANUP_APP = REVERT_BASE_APP.replace('console.log("legacy");\n', "");
const REVERT_TIP_APP = REVERT_CLEANUP_APP.replace('label = "base"', 'label = "tip"');
// 还原落地的恢复内容:tip 的第 1 行 + 恢复回来的 console.log
const REVERT_RESTORED_APP = REVERT_TIP_APP.replace(
  'export const label = "tip";',
  'export const label = "tip";\nconsole.log("legacy");',
);

function revertConflict() {
  const root = mergeRepository();
  stage(root, "src/app.ts", REVERT_BASE_APP);
  commitStaged(root, "base with legacy console.log");
  stage(root, "src/app.ts", REVERT_CLEANUP_APP);
  commitStaged(root, "cleanup removes the console.log");
  const cleanup = gitIn(root, ["rev-parse", "HEAD"]).stdout.trim();
  stage(root, "src/app.ts", REVERT_TIP_APP);
  commitStaged(root, "tip changes the adjacent line");
  const reverted = gitIn(root, ["revert", cleanup]);
  assert.equal(reverted.status, 1, "相邻行改动必须冲突停住");
  // 现场核对:REVERT_HEAD(=被还原提交)存在,MERGE_HEAD 不存在
  assert.equal(gitIn(root, ["rev-parse", "-q", "--verify", "REVERT_HEAD"]).stdout.trim(), cleanup);
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  // 实测定案依据:恢复行只在 REVERT_HEAD^ 树里,REVERT_HEAD 树里没有
  assert.equal(gitIn(root, ["show", "REVERT_HEAD^:src/app.ts"]).stdout, REVERT_BASE_APP);
  assert.equal(gitIn(root, ["show", "REVERT_HEAD:src/app.ts"]).stdout, REVERT_CLEANUP_APP);
  return { root, cleanup };
}

// 变基现场:base 自带一行两侧历史都有的 console.log;topic 改第 1 行与第 4 行,trunk
// 改第 1 行 → 重放 topic 停在第 1 行冲突上。注意变基停住时 HEAD 已是 trunk 顶,解决
// 内容必须与 HEAD 有差异(否则 diff --cached 为空,无可检文件)——解决内容取 trunk 的
// 第 1 行 + topic 的第 4 行 + 保留既有 console.log,正是真实解决的混两侧形状
const REBASE_BASE_APP = BASE_APP + 'console.log("legacy");\n';
const REBASE_TOPIC_APP = REBASE_BASE_APP
  .replace('label = "base"', 'label = "topic"')
  .replace("done = true", 'done = "topic"');
const REBASE_TRUNK_APP = REBASE_BASE_APP.replace('label = "base"', 'label = "trunk"');
const REBASE_RESOLVED_APP = [
  'export const label = "trunk";',
  'export const note = "keep";',
  "export const version = 1;",
  'export const done = "topic";',
  'console.log("legacy");',
].join("\n") + "\n";

function rebaseConflict() {
  const root = mergeRepository();
  const trunk = gitIn(root, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
  stage(root, "src/app.ts", REBASE_BASE_APP);
  commitStaged(root, "base");
  execFileSync("git", ["checkout", "-q", "-b", "topic"], { cwd: root });
  stage(root, "src/app.ts", REBASE_TOPIC_APP);
  commitStaged(root, "topic side");
  checkout(root, trunk);
  stage(root, "src/app.ts", REBASE_TRUNK_APP);
  commitStaged(root, "trunk side");
  checkout(root, "topic");
  const rebased = gitIn(root, ["rebase", trunk]);
  assert.equal(rebased.status, 1, "两侧改同一行必须冲突停住");
  // 现场核对:三种落提交状态文件全无(实测 rebase 只留 .git/rebase-merge 后端)
  for (const probe of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD^"]) {
    assert.equal(gitIn(root, ["rev-parse", "-q", "--verify", probe]).status, 1, probe);
  }
  return { root, trunk };
}

// 真实 --continue 收尾(GIT_EDITOR=true 防交互挂起),返回 spawnSync 结果
function concludeWith(root, args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_EDITOR: "true" } });
}

test("BUG-24 AC1: merge --continue reuses the BUG-21 two-side attribution (existing lines pass, new ones denied)", () => {
  const { root } = conflictedMerge();
  // 豁免路径:冲突解决保留 main 一侧带入的既有 console.log(MERGE_HEAD 树里就有)
  const resolved = [
    'export const label = "base";',
    'export const note = "keep";',
    "export const version = 1;",
    'export const done = "resolved";',
    'console.log("main debug");',
  ].join("\n") + "\n";
  stage(root, "src/app.ts", resolved);
  assert.deepEqual(scanStagedContent(root, "git merge --continue"), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: "git merge --continue" }).allowed, true);
  // 违规路径:解决时新写一行 debugger(两侧都没有),行号取暂存区行号
  stage(root, "src/app.ts", resolved + "debugger;\n");
  const violations = scanStagedContent(root, "git merge --continue");
  assert.deepEqual(violations.map((entry) => entry.reason), ["src/app.ts:6 debugger 语句"]);
  const verdict = evaluateDisciplineBash({ cwd: root, command: "git merge --continue" });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, "src/app.ts:6 debugger 语句");
  // 真实收尾:换回干净解决内容,git merge --continue 落双亲提交,MERGE_HEAD 消失
  stage(root, "src/app.ts", resolved);
  const continued = concludeWith(root, ["merge", "--continue"]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(gitIn(root, MERGE_HEAD_PROBE).status, 1);
  assert.equal(gitIn(root, ["show", "-s", "--format=%P", "HEAD"]).stdout.trim().split(/\s+/).length, 2);
});

test("BUG-24 AC2: cherry-pick --continue exempts lines carried by the picked commit and denies new ones", () => {
  const { root, picked } = cherryPickConflict();
  // 豁免路径:整取被拣一侧(含其自带的 console.log 既有行,只在 CHERRY_PICK_HEAD 树里)
  stage(root, "src/app.ts", PICKED_APP);
  assert.equal(gitIn(root, ["show", ":src/app.ts"]).stdout, PICKED_APP);
  assert.deepEqual(scanStagedContent(root, "git cherry-pick --continue"), []);
  // 归属按仓库状态判定而非命令文本:同一现场用普通 git commit 收尾,豁免语义一致
  assert.deepEqual(scanStagedContent(root, 'git commit -m "conclude the pick"'), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: "git cherry-pick --continue" }).allowed, true);
  // 违规路径:解决时新写一行 debugger(两侧都没有)
  stage(root, "src/app.ts", PICKED_APP + "debugger;\n");
  const violations = scanStagedContent(root, "git cherry-pick --continue");
  assert.deepEqual(violations.map((entry) => entry.reason), [`src/app.ts:${PICKED_APP.split("\n").length} debugger 语句`]);
  const verdict = evaluateDisciplineBash({ cwd: root, command: "git cherry-pick --continue" });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, `src/app.ts:${PICKED_APP.split("\n").length} debugger 语句`);
  // 真实收尾:换回干净解决内容,git cherry-pick --continue 落单亲提交,CHERRY_PICK_HEAD 消失
  stage(root, "src/app.ts", PICKED_APP);
  const continued = concludeWith(root, ["cherry-pick", "--continue"]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(gitIn(root, ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]).status, 1);
  assert.equal(gitIn(root, ["show", "-s", "--format=%P", "HEAD"]).stdout.trim().split(/\s+/).length, 1);
});

test("BUG-24 AC3: revert --continue exempts restored lines (other side is REVERT_HEAD^) and denies new ones", () => {
  const { root } = revertConflict();
  // 豁免路径:恢复行(console.log)在被还原提交的父版本树里 → 既有行放行;
  // 若「另一侧」错取 REVERT_HEAD 本身,该行不在其树里,整批恢复行会被误拦(REQ-3 同类停等)
  stage(root, "src/app.ts", REVERT_RESTORED_APP);
  assert.deepEqual(scanStagedContent(root, "git revert --continue"), []);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: "git revert --continue" }).allowed, true);
  // 违规路径:解决时新写一行 debugger(两侧都没有)
  stage(root, "src/app.ts", REVERT_RESTORED_APP + "debugger;\n");
  const violations = scanStagedContent(root, "git revert --continue");
  assert.deepEqual(violations.map((entry) => entry.reason), [`src/app.ts:${REVERT_RESTORED_APP.split("\n").length} debugger 语句`]);
  const verdict = evaluateDisciplineBash({ cwd: root, command: "git revert --continue" });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, `src/app.ts:${REVERT_RESTORED_APP.split("\n").length} debugger 语句`);
  // 真实收尾:换回干净恢复内容,git revert --continue 落单亲提交,REVERT_HEAD 消失
  stage(root, "src/app.ts", REVERT_RESTORED_APP);
  const continued = concludeWith(root, ["revert", "--continue"]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(gitIn(root, ["rev-parse", "-q", "--verify", "REVERT_HEAD"]).status, 1);
  assert.equal(gitIn(root, ["show", "-s", "--format=%P", "HEAD"]).stdout.trim().split(/\s+/).length, 1);
});

test("BUG-24 AC4: rebase --continue keeps the whole-file scan — a line both sides already have is still denied", () => {
  const { root, trunk } = rebaseConflict();
  // 整扫对照:解决内容混两侧(其 console.log 两侧历史都有)——merge/cherry-pick 状态下
  // 这样的既有行会被豁免,变基现场无状态文件,整文件扫描照报
  stage(root, "src/app.ts", REBASE_RESOLVED_APP);
  const legacyLine = REBASE_RESOLVED_APP.split("\n").indexOf('console.log("legacy");') + 1;
  const violations = scanStagedContent(root, "git rebase --continue");
  assert.deepEqual(violations.map((entry) => entry.reason), [`src/app.ts:${legacyLine} console.log 调试输出`]);
  assert.equal(evaluateDisciplineBash({ cwd: root, command: "git rebase --continue" }).allowed, false);
  // 干净解决内容(与 HEAD 有差异):放行并真实收尾,rebase 完成,重放提交的单亲是 trunk 顶
  const clean = REBASE_RESOLVED_APP.replace('console.log("legacy");\n', "");
  stage(root, "src/app.ts", clean);
  assert.deepEqual(scanStagedContent(root, "git rebase --continue"), []);
  const continued = concludeWith(root, ["rebase", "--continue"]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(gitIn(root, ["show", "-s", "--format=%P", "HEAD"]).stdout.trim(), gitIn(root, ["rev-parse", trunk]).stdout.trim());
});

test("BUG-24 AC5: --continue conclude forms fire the scan while plain forms stay inert", () => {
  const root = plainRepository();
  try {
    stage(root, "src/noisy.ts", 'console.log("dirty");\n');
    // 触发:四种 --continue(含引号包裹与旗标乱序写法)在无进行中状态时按整文件扫描报出暂存违规
    for (const command of [
      "git merge --continue",
      "git cherry-pick --continue",
      "git revert --continue",
      "git rebase --continue",
      'git merge "--continue"',
      "git merge --no-edit --continue",
    ]) {
      const violations = scanStagedContent(root, command);
      assert.ok(Array.isArray(violations) && violations.length > 0, command);
      assert.equal(evaluateDisciplineBash({ cwd: root, command }).allowed, false, command);
      assert.match(evaluateDisciplineBash({ cwd: root, command }).reason, /src\/noisy\.ts:1/, command);
    }
    // 不触发:不含 --continue 的普通形态与无关命令(引号外的 --continue 字样也不在就不触发)
    for (const command of [
      "git merge",
      "git merge --abort",
      "git merge trunk",
      "git cherry-pick trunk",
      "git revert HEAD",
      "git rebase",
      "git rebase --abort",
      "git rebase -i HEAD~3",
      "git rebase --skip",
      "git pull --rebase",
      "npm run build",
    ]) {
      assert.equal(scanStagedContent(root, command), null, command);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("BUG-24 impl: cherry-pick side lookups are HEAD and the resolved CHERRY_PICK_HEAD", () => {
  const { root, picked } = cherryPickConflict();
  // 暂存内容有候选行(console.log)才取父版本;query 一次 HEAD、一次被拣提交号
  stage(root, "src/app.ts", PICKED_APP);
  let violations;
  const calls = gitCallsDuring(() => { violations = scanStagedContent(root, "git cherry-pick --continue"); });
  assert.deepEqual(violations, []);
  assert.deepEqual(calls.filter(isParentLookup), [
    ["show", "HEAD:src/app.ts"],
    ["show", `${picked}:src/app.ts`],
  ]);
});

test("BUG-24 impl: revert side lookups are HEAD and the resolved REVERT_HEAD parent", () => {
  const { root } = revertConflict();
  stage(root, "src/app.ts", REVERT_RESTORED_APP);
  let violations;
  const calls = gitCallsDuring(() => { violations = scanStagedContent(root, "git revert --continue"); });
  assert.deepEqual(violations, []);
  const revertParent = gitIn(root, ["rev-parse", "-q", "--verify", "REVERT_HEAD^"]).stdout.trim();
  assert.deepEqual(calls.filter(isParentLookup), [
    ["show", "HEAD:src/app.ts"],
    ["show", `${revertParent}:src/app.ts`],
  ]);
});
