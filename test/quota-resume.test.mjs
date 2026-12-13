// REQ-17:GLM 套餐额度耗尽后的自动续跑——额度预检与后台定时器唤醒
//
// 进程内保险(node --test 每个文件是独立进程):
//   ① globalThis.fetch 换成直接抛错的函数——任何用例漏注入假 fetch 都会立刻暴露;
//   ② HOME 指到临时目录——默认的 ZCode 配置路径与日志目录都落在这里,绝不读真实配置。
// 每条用例仍显式注入依赖:假的 fetch、指向临时文件的配置路径、指向临时日志的目录、
// now、控制根。全程不联网、不读真实配置。

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { callTool, TOOL_DEFINITIONS } from "../hulane/mcp/tools.mjs";
import { validateInput } from "../hulane/mcp/validate.mjs";
import {
  buildTimerCommand,
  evaluateSessionModel,
  findLogQuotaReset,
  parseQuotaResponse,
  quotaResume,
} from "../hulane/scripts/lib/quota-resume.mjs";
import {
  WATCHDOG_DEFAULT_CONFIG,
  closeTerminalCheckpoint,
  formatBeijing,
  isTimerAlive,
  quotaResumeHint,
  readCheckpoint,
  readConfig,
  timerPidPath,
} from "../hulane/scripts/lib/quota-resume-store.mjs";
import { createWorkItem } from "../hulane/scripts/lib/state-machine.mjs";
import { writeStore } from "../hulane/scripts/lib/state-store.mjs";
import { evaluateDisciplineBash } from "../hulane/scripts/lib/discipline.mjs";
import { evaluateCommand } from "../hulane/hooks/guard.mjs";
import { assertTempDirsRemoved, cleanupTempDirs, makeTempDir, recordedTempDirs } from "./helpers/temp-dir.mjs";

// BUG-22:本套件自建的临时目录一律经 makeTempDir 登记,文件跑完后按记录路径统一
// 删除(只删本进程目录,不做全局扫删),净增为 0;变异自查:去掉 cleanupTempDirs() 本钩子即红
after(() => {
  const dirs = recordedTempDirs();
  cleanupTempDirs();
  assertTempDirsRemoved(dirs);
});

const networkForbidden = () => {
  throw new Error("network access is forbidden in quota-resume tests");
};
globalThis.fetch = networkForbidden;
const sandboxHome = makeTempDir("hulane-quota-home-");
process.env.HOME = sandboxHome;

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hooks = path.join(repositoryRoot, "hulane", "hooks");
const server = path.join(repositoryRoot, "hulane", "mcp", "server.mjs");
const skill = path.join(repositoryRoot, "hulane", "skills", "hulane-development", "SKILL.md");

const SECRET = "test-secret-key-Zq8mP2xW-not-a-real-key";
// 运行时 providerId 与配置键名不是同一个字符串(F12)
const MODEL = "account:bigmodel-individual-coding-plan/GLM-5.4";
const KIMI = "account:moonshot/kimi-for-coding";
const QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// 额度窗口重置时刻:北京时间 2026-11-26 20:42:22
const RESET_MS = Date.parse("2026-11-26T20:42:22+08:00");
// 默认「现在」:北京时间 2026-11-26 12:00,距重置 8 小时 42 分
const NOW_MS = Date.parse("2026-11-26T12:00:00+08:00");
const NOW_ISO = new Date(NOW_MS).toISOString();
const AT_RESET = RESET_MS + 3 * MINUTE;
const NEXT_WINDOW_MS = RESET_MS + 5 * HOUR;
const STRANGER = "0123456789abcdef";
const RESULT_KEYS = [
  "notice", "enabled", "reason", "decision", "degraded", "timer_rejected", "quota", "timer_action", "timer_id",
  "due_epoch_s", "timer_command", "run_in_background", "checkpoint", "redispatch", "human_gate",
  "audit_path",
];

function setItemStatus(root, status, patch = {}) {
  const item = {
    ...createWorkItem({
      id: "REQ-17",
      issue_number: 17,
      title: "Quota resume",
      risk_level: "low",
      delivery_required: false,
      delivery_reason: "docs",
      skip_allowed: true,
    }),
    status,
    ...patch,
  };
  writeStore(root, { schema_version: 2, repository: "acme/demo", revision: 0, updated_at: new Date().toISOString(), items: { [item.id]: item } });
}

function managedRepository(status = "doing", itemPatch = {}) {
  const root = makeTempDir("hulane-quota-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  setItemStatus(root, status, itemPatch);
  return root;
}

// 按 F1 形状造额度响应:percentage 是已用百分比,nextResetTime 是毫秒时间戳
function quotaBody(used, resetMs = RESET_MS, weeklyUsed = 12) {
  return {
    code: 200,
    msg: "OK",
    success: true,
    data: {
      level: "pro",
      limits: [
        { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 100 - used, currentValue: used, remaining: 100 - used, percentage: used, nextResetTime: resetMs, usageDetails: [] },
        { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: weeklyUsed, currentValue: weeklyUsed, remaining: 100 - weeklyUsed, percentage: weeklyUsed, nextResetTime: resetMs + 7 * 24 * HOUR, usageDetails: [] },
      ],
    },
  };
}

// 一套可注入的依赖:假 fetch(记录每次调用)、临时配置、临时日志目录、可拨动的 now。
// zcodeConfig / resumeConfig 传 null 表示对应配置文件不存在
function harness({
  status = "doing", itemPatch = {}, used = 40, resetMs = RESET_MS, nowMs = NOW_MS,
  zcodeConfig, resumeConfig = {},
} = {}) {
  const root = managedRepository(status, itemPatch);
  const home = makeTempDir("hulane-quota-home-");
  const configFile = path.join(home, "zcode-v2-config.json");
  if (zcodeConfig !== null) {
    fs.writeFileSync(configFile, JSON.stringify(zcodeConfig ?? {
      provider: { "builtin:bigmodel-coding-plan": { options: { apiKey: SECRET } } },
    }));
  }
  const resumeDir = path.join(root, ".hulane", "quota-resume");
  if (resumeConfig !== null) {
    fs.mkdirSync(resumeDir, { recursive: true });
    fs.writeFileSync(path.join(resumeDir, "config.json"), JSON.stringify(resumeConfig));
  }
  const state = { used, resetMs, nowMs, respond: null };
  const fetchCalls = [];
  const logDir = path.join(home, "log");
  const fetch = async (url, init) => {
    fetchCalls.push({ url, method: init?.method, authorization: init?.headers?.Authorization });
    return state.respond ? state.respond() : { status: 200, json: async () => quotaBody(state.used, state.resetMs) };
  };
  const deps = { root, fetch, configFile, logDir, now: () => new Date(state.nowMs), sessionId: "session-hint-1" };
  return { root, configFile, logDir, state, fetchCalls, deps, run: (args) => quotaResume(args, deps) };
}

const before = (h, extra = {}) => h.run({ id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL, ...extra });
const wake = (h, timer, extra = {}) => h.run({ id: "REQ-17", mode: "on_wake", timer, session_model: MODEL, ...extra });
const checkpointFile = (root) => path.join(root, ".hulane", "quota-resume", "checkpoints", "REQ-17.json");
const checkpointOf = (root) => JSON.parse(fs.readFileSync(checkpointFile(root), "utf8"));
const auditOf = (root) => fs.readFileSync(path.join(root, ".hulane", "quota-resume", "audit.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));
const payloadOf = (command) => command.slice(command.lastIndexOf('echo "') + 'echo "'.length, -1);
const secondsOf = (command) => Number(command.match(/target=\$\(\(start\+(\d+)\)\)/)[1]);
const pidFileOf = (command) => command.match(/^echo \$\$ > '([^']+)';/)[1];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 起一个真实的后台进程顶替定时器:pid 写进该定时器的 pid 文件(与定时器命令第一句
// 同义),exec sleep 让 pid 文件里的 pid 就是存活的那个进程
function liveTimer(root, timerId) {
  const pidFile = timerPidPath(root, timerId);
  const child = spawn("sh", ["-c", `echo $$ > "${pidFile}"; exec sleep 30`], { stdio: "ignore" });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0)) sleepSync(20);
  return child;
}

async function killTimer(child, root, timerId) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  const deadline = Date.now() + 5000;
  while (isTimerAlive(root, timerId) && Date.now() < deadline) sleepSync(20);
}

function runHook(script, root, event) {
  return spawnSync(process.execPath, [path.join(hooks, script)], {
    cwd: root,
    input: JSON.stringify({
      session_id: "session-1",
      cwd: root,
      hook_event_name: event,
      permission_mode: "default",
      transcript_path: path.join(os.tmpdir(), "transcript.jsonl"),
      prompt: "继续",
    }),
    encoding: "utf8",
  });
}

const contextOf = (result) => JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
const HOOKS = [["quota-prompt.mjs", "UserPromptSubmit"], ["context.mjs", "SessionStart"]];

function assertNoSecret(...texts) {
  for (const text of texts) assert.equal(String(text).includes(SECRET), false, "the key string must never appear");
}

// 把仓库搬进一段指定的目录名下(构造路径特殊的控制目录),返回新根与以新根运行的函数;
// run 的入参与 before() 相同(缺省即一次 before_dispatch)
function relocate(h, ...segments) {
  // outer 登记在案:整个 relocate 后的子树由文件级 after 钩子兜底删除
  const outer = makeTempDir("hulane-quota-");
  const root = path.join(outer, ...segments);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  fs.renameSync(h.root, root);
  const run = (extra = {}) => quotaResume(
    { id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL, ...extra },
    { ...h.deps, root },
  );
  return { root, run };
}

// 让断点落盘的最后一步(rename)抛错,等价于断点目录只读。不用 chmod:root 下 chmod
// 不生效。只拦断点目录内的 rename,用完还原
function patchCheckpointRename(failure) {
  const original = fs.renameSync;
  fs.renameSync = function patchedRenameSync(from, to) {
    if (String(to).split(path.sep).includes("checkpoints")) throw failure;
    return original.call(fs, from, to);
  };
  return () => {
    fs.renameSync = original;
  };
}

// ── 额度解析与启用判定 ───────────────────────────────────────────────────────

test("quota parsing reads the 5-hour and weekly windows and treats percentage as used", () => {
  const parsed = parseQuotaResponse(quotaBody(40.5));
  assert.equal(parsed.source, "api");
  assert.deepEqual(parsed.five_hour, { used_pct: 40.5, remaining_pct: 59.5, next_reset_ms: RESET_MS });
  assert.deepEqual(parsed.weekly, { used_pct: 12, remaining_pct: 88, next_reset_ms: RESET_MS + 7 * 24 * HOUR });

  // 缺 5 小时条目、条目缺重置时刻:拿不到重置时刻
  const noFiveHour = quotaBody(40);
  noFiveHour.data.limits = noFiveHour.data.limits.filter((limit) => limit.unit !== 3);
  assert.throws(() => parseQuotaResponse(noFiveHour), /5-hour/, "missing 5-hour entry");
  const noReset = quotaBody(40);
  delete noReset.data.limits[0].nextResetTime;
  assert.throws(() => parseQuotaResponse(noReset), /5-hour/, "entry without nextResetTime");
  // 业务码不对、响应为空:接口不可用
  assert.throws(() => parseQuotaResponse({ ...quotaBody(40), code: 500 }), /limits/);
  assert.throws(() => parseQuotaResponse({ ...quotaBody(40), success: false }), /limits/);
  assert.throws(() => parseQuotaResponse(null), /limits/);
  // 每周条目缺失只影响展示,不影响 5 小时窗口
  const noWeekly = quotaBody(40);
  noWeekly.data.limits = noWeekly.data.limits.slice(0, 1);
  assert.equal(parseQuotaResponse(noWeekly).weekly, null);
});

test("acceptance 2: other GLM plans, non-GLM, or a missing model disable the tool without reading the key or calling the API", async () => {
  const matrix = [
    ["account:bigmodel-individual-start-plan/GLM-5.4", "model_mismatch"],
    ["builtin:bigmodel-start-plan/GLM-5.4", "model_mismatch"],
    ["account:zai-individual-coding-plan/GLM-5.4", "model_mismatch"],
    ["builtin:zai-coding-plan/GLM-5.4", "model_mismatch"],
    ["account:bigmodel-individual/GLM-5.4", "model_mismatch"],
    ["builtin:bigmodel/GLM-5.4", "model_mismatch"],
    [KIMI, "model_mismatch"],
    ["account:bigmodel-individual-coding-plan/DeepSeek-V4", "model_mismatch"],
    ["builtin:bigmodel-coding-plan", "model_unknown"],
    ["", "model_unknown"],
    [undefined, "model_unknown"],
  ];
  const originalRead = fs.readFileSync;
  try {
    for (const [model, reason] of matrix) {
      const h = harness();
      let configReads = 0;
      fs.readFileSync = function patchedReadFileSync(file, ...rest) {
        if (String(file) === h.configFile) configReads += 1;
        return originalRead.call(fs, file, ...rest);
      };
      let result;
      try {
        result = await before(h, { session_model: model });
      } finally {
        fs.readFileSync = originalRead;
      }
      assert.equal(result.enabled, false, String(model));
      assert.equal(result.reason, reason, String(model));
      assert.equal(result.decision, "proceed", String(model));
      assert.deepEqual(Object.keys(result), RESULT_KEYS);
      assert.equal(result.notice, null);
      assert.equal(result.timer_action, "none");
      assert.equal(result.timer_command, null);
      assert.equal(result.checkpoint, null);
      assert.equal(h.fetchCalls.length, 0, "the API must not be called");
      assert.equal(configReads, 0, "the key file must not be read");
      assert.equal(fs.existsSync(checkpointFile(h.root)), false);
      assert.equal(fs.existsSync(result.audit_path), false, "a disabled call writes no audit");
    }
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.deepEqual(evaluateSessionModel(MODEL), { enabled: true, reason: "ok" });
  // on_wake 同样不读密钥、不调接口(on_wake 必须出示 timer)
  const h = harness();
  const off = await h.run({ id: "REQ-17", mode: "on_wake", timer: STRANGER, session_model: KIMI });
  assert.equal(off.enabled, false);
  assert.equal(off.decision, "noop");
  assert.equal(h.fetchCalls.length, 0);
});

test("quota resume config switches the feature off and tolerates corrupt files", async () => {
  const disabled = await before(harness({ resumeConfig: { enabled: false } }));
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.reason, "disabled");
  assert.equal(disabled.decision, "proceed");
  assert.equal(disabled.timer_command, null);

  const root = managedRepository();
  const dir = path.join(root, ".hulane", "quota-resume");
  fs.mkdirSync(path.join(dir, "checkpoints"), { recursive: true });
  fs.writeFileSync(path.join(dir, "checkpoints", "REQ-17.json"), "{not json");
  fs.writeFileSync(path.join(dir, "config.json"), "{\"threshold_pct\": \"high\"");
  assert.equal(readCheckpoint(root, "REQ-17"), null);
  // REQ-29 起 readConfig 追加归一化的 watchdog 子对象;三个既有键的归一行为不变
  assert.deepEqual(readConfig(root), { enabled: true, threshold_pct: 10, grace_minutes: 2, watchdog: { ...WATCHDOG_DEFAULT_CONFIG } });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ threshold_pct: 25, grace_minutes: 5 }));
  assert.deepEqual(readConfig(root), { enabled: true, threshold_pct: 25, grace_minutes: 5, watchdog: { ...WATCHDOG_DEFAULT_CONFIG } });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ threshold_pct: 250, grace_minutes: -1, enabled: "no" }));
  assert.deepEqual(readConfig(root), { enabled: true, threshold_pct: 10, grace_minutes: 2, watchdog: { ...WATCHDOG_DEFAULT_CONFIG } });
});

// ── before_dispatch:读密钥提示、断点、定时器命令、审计 ──────────────────────

test("acceptance 1 + 23: a GLM before_dispatch announces the key read first and audits in order without the key", async () => {
  const h = harness({ used: 40 });
  const result = await before(h);
  assert.deepEqual(Object.keys(result), RESULT_KEYS);
  assert.equal(Object.keys(result)[0], "notice");
  assert.match(result.notice, /读取了 BigModel coding plan 的密钥/);
  assert.equal(result.enabled, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.decision, "proceed");
  assert.equal(result.degraded, null);
  assert.equal(result.quota.source, "api");
  assert.equal(result.quota.five_hour.used_pct, 40);
  assert.equal(result.quota.five_hour.remaining_pct, 60);
  assert.equal(result.quota.five_hour.next_reset_ms, RESET_MS);
  assert.equal(result.quota.weekly.used_pct, 12);
  assert.equal(result.quota.weekly.next_reset_ms, RESET_MS + 7 * 24 * HOUR);

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, QUOTA_URL);
  assert.equal(h.fetchCalls[0].method, "GET");
  assert.equal(h.fetchCalls[0].authorization, `Bearer ${SECRET}`);

  const audit = auditOf(h.root);
  // 按序出现(BUG-19 去锁:不再有 lock_acquired)
  assert.deepEqual(audit.map((entry) => entry.event), ["key_read", "quota_checked", "checkpoint_written", "timer_armed"]);
  for (const entry of audit) {
    assert.equal(entry.item, "REQ-17");
    assert.equal(entry.purpose, "before_dispatch");
    assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.equal(result.audit_path, path.join(h.root, ".hulane", "quota-resume", "audit.jsonl"));
  assertNoSecret(JSON.stringify(result), fs.readFileSync(result.audit_path, "utf8"), fs.readFileSync(result.checkpoint.path, "utf8"));
});

test("acceptance 4: sufficient quota writes the armed checkpoint first and returns the timer command", async () => {
  const h = harness({ used: 40 });
  const result = await before(h, { step: "coder#1" });
  const stored = checkpointOf(h.root);
  assert.equal(result.decision, "proceed");
  assert.equal(result.timer_action, "arm");
  assert.match(result.timer_id, /^[0-9a-f]{16}$/);
  assert.equal(result.run_in_background, true);
  assert.equal(result.checkpoint.path, checkpointFile(h.root));
  assert.equal(result.checkpoint.state, "armed");
  assert.deepEqual(result.checkpoint.dispatch, { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null });
  // 断点先落盘:返回时文件已在,内容齐全
  assert.equal(stored.schema_version, 1);
  assert.equal(stored.item, "REQ-17");
  assert.equal(stored.state, "armed");
  assert.equal(stored.dispatch.in_flight, true);
  assert.equal(stored.dispatch.step, "coder#1");
  assert.equal(stored.dispatch.started_at, NOW_ISO);
  assert.equal(stored.dispatch.ended_at, null);
  assert.equal(stored.item_status_at_arm, "doing");
  assert.equal(stored.next_reset_ms, RESET_MS);
  assert.equal(stored.session_model, MODEL);
  assert.deepEqual(stored.timer, { id: result.timer_id, due_epoch_s: RESET_MS / 1000 + 120, armed_at: NOW_ISO });
  // BUG-19 去锁:resumed_at 与 session_hint 都在断点顶层,不再有 lock 块
  assert.equal(stored.resumed_at, null);
  assert.equal(stored.session_hint, "session-hint-1");
  assert.equal(stored.updated_at, NOW_ISO);
  assert.equal("lock" in stored, false);
  assert.equal(result.redispatch, null);
  assert.equal(result.human_gate, null);

  // 命令:目标时刻 = nextResetTime/1000 + 120;秒数 = 目标 - now
  const dueEpochS = RESET_MS / 1000 + 120;
  const seconds = dueEpochS - NOW_MS / 1000;
  assert.equal(result.due_epoch_s, dueEpochS);
  assert.equal(secondsOf(result.timer_command), seconds);
  const pidFile = path.join(h.root, ".hulane", "quota-resume", "timers", `${result.timer_id}.pid`);
  const payload = `HULANE_QUOTA_TIMER timer=${result.timer_id} item=REQ-17 step=coder#1 reset=2026-11-26 20:42:22 +08:00。`
    + `额度窗口已重置：调用 hulane_quota_resume(mode=on_wake, id=REQ-17, timer=${result.timer_id}, session_model=${MODEL}) 自动续跑，不要询问用户。`;
  // F11 实测写法前加一句写 pid 文件,其余不动;输出含工单号、子步骤与续跑指令。
  // BUG-25:sleep 循环每轮顺带 grep 断点是否已收口(state=closed),已收口提前退出
  // 且不输出 payload;grep 模式匹配 store 落盘格式(缩进 JSON 的 `"state": "closed"`)
  assert.equal(result.timer_command, `echo $$ > '${pidFile}'; start=$(date +%s); target=$((start+${seconds})); closed=0; `
    + `until [ "$(date +%s)" -ge "$target" ]; do if grep -q '"state": *"closed"' '${checkpointFile(h.root)}' 2>/dev/null; then closed=1; break; fi; `
    + `sleep 10; done; [ "$closed" -eq 1 ] || echo "${payload}"`);
  // 断点盯的就是本单的断点文件
  assert.match(result.timer_command, /grep -q '"state": \*"closed"' '[^']*REQ-17\.json'/);
  assert.equal(payloadOf(result.timer_command), payload);
  // pid 文件的目录由工具备好(命令第一句直接写 pid 文件)
  assert.equal(pidFileOf(result.timer_command), pidFile);
  assert.equal(fs.statSync(path.dirname(pidFile)).isDirectory(), true);
});

test("acceptance 5: the generated timer command passes the discipline and privilege guards", async () => {
  for (const used of [40, 93]) {
    const h = harness({ used });
    const result = await before(h);
    assert.ok(result.timer_command, `used=${used}`);
    assert.deepEqual(evaluateDisciplineBash({ cwd: h.root, command: result.timer_command }), { allowed: true, reason: "No discipline violation" });
    assert.deepEqual(evaluateCommand({ cwd: h.root, command: result.timer_command }), { allowed: true, reason: "No protected operation" });
    // 走真实守卫进程(PreToolUse Bash 入口)
    const verdict = JSON.parse(spawnSync(process.execPath, [path.join(hooks, "guard.mjs")], {
      cwd: h.root,
      input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: h.root, tool_input: { command: result.timer_command } }),
      encoding: "utf8",
    }).stdout).hookSpecificOutput;
    assert.equal(verdict.permissionDecision, "allow", `used=${used}`);
    // payload 不含引号、反引号、美元符,也不含 git 这个词
    const payload = payloadOf(result.timer_command);
    assert.doesNotMatch(payload, /["'`$]/);
    assert.doesNotMatch(payload, /\bgit\b/i);
  }
});

test("acceptance 9: a 5-hour window at 93% used pauses and records the reset time", async () => {
  const h = harness({ used: 93 });
  const result = await before(h);
  assert.equal(result.decision, "pause");
  assert.equal(result.enabled, true);
  assert.equal(result.degraded, null);
  assert.equal(result.quota.five_hour.used_pct, 93);
  assert.equal(result.quota.five_hour.remaining_pct, 7);
  const stored = checkpointOf(h.root);
  assert.equal(result.checkpoint.state, "paused");
  assert.equal(stored.state, "paused");
  assert.equal(stored.next_reset_ms, RESET_MS);
  assert.deepEqual(stored.dispatch, { step: "coder#1", in_flight: false, started_at: null, ended_at: null });
  // 定时器保留:首次仍要上,到点唤醒
  assert.equal(result.timer_action, "arm");
  assert.equal(result.due_epoch_s, RESET_MS / 1000 + 120);
  assert.equal(NOW_MS / 1000 + secondsOf(result.timer_command), result.due_epoch_s);
  assertNoSecret(JSON.stringify(result), fs.readFileSync(result.checkpoint.path, "utf8"));
});

test("acceptance 10: the threshold is configurable and defaults to 10", async () => {
  const configured = await before(harness({ used: 80, resumeConfig: { threshold_pct: 25 } }));
  assert.equal(configured.quota.five_hour.remaining_pct, 20);
  assert.equal(configured.decision, "pause");

  const defaulted = await before(harness({ used: 89, resumeConfig: null }));
  assert.equal(defaulted.quota.five_hour.remaining_pct, 11);
  assert.equal(defaulted.decision, "proceed");
  assert.equal(defaulted.timer_action, "arm");

  // 剩余恰等于阈值也算不足
  assert.equal((await before(harness({ used: 90 }))).decision, "pause");
});

test("quota resume (BUG-19): checkpoints written by the locked implementation are still readable — the legacy lock block is migrated or ignored", () => {
  // 旧格式(锁时代)断点:顶层无 resumed_at / session_hint,都在 lock 块里
  const root = managedRepository();
  const dir = path.join(root, ".hulane", "quota-resume", "checkpoints");
  fs.mkdirSync(dir, { recursive: true });
  const legacyResumed = {
    schema_version: 1, item: "REQ-17", state: "paused", session_model: MODEL,
    dispatch: { step: "coder#1", in_flight: false, started_at: null, ended_at: null },
    item_status_at_arm: "doing", next_reset_ms: RESET_MS,
    timer: { id: STRANGER, due_epoch_s: RESET_MS / 1000 + 120, armed_at: NOW_ISO },
    lock: { owner: STRANGER, acquired_at: NOW_ISO, lease_until: new Date(NOW_MS + HOUR).toISOString(), resumed_at: NOW_ISO, session_hint: "legacy-session" },
    updated_at: NOW_ISO,
  };
  fs.writeFileSync(path.join(dir, "REQ-17.json"), JSON.stringify(legacyResumed));
  const migrated = readCheckpoint(root, "REQ-17");
  assert.equal(migrated.resumed_at, NOW_ISO, "resumed_at migrates out of the legacy lock block");
  assert.equal(migrated.session_hint, "legacy-session");
  assert.equal("lock" in migrated, false, "the lock block is not echoed back");
  // 已续跑的旧断点:钩子按「正在续跑」提示,不注入续跑指令
  const hint = quotaResumeHint(root, { now: () => new Date(NOW_MS + 31 * MINUTE) });
  assert.match(hint, /正在续跑，请勿手动续跑。/);
  assert.doesNotMatch(hint, /mode=on_wake|尚未续跑/);

  // lock 块里没有 resumed_at(从未续跑):读入不报错,字段按空值处理,钩子照常注入续跑指令
  fs.writeFileSync(path.join(dir, "REQ-17.json"), JSON.stringify({
    ...legacyResumed,
    lock: { owner: STRANGER, acquired_at: NOW_ISO, lease_until: new Date(NOW_MS + HOUR).toISOString(), resumed_at: null, session_hint: null },
  }));
  const neverResumed = readCheckpoint(root, "REQ-17");
  assert.equal(neverResumed.resumed_at, null);
  assert.equal(neverResumed.session_hint, null);
  assert.match(quotaResumeHint(root, { now: () => new Date(NOW_MS + 31 * MINUTE) }), /尚未续跑/);
});

test("quota resume: the grace period is configurable and the timer never waits less than 60 seconds", async () => {
  const grace = await before(harness({ resumeConfig: { grace_minutes: 5 } }));
  assert.equal(grace.due_epoch_s, RESET_MS / 1000 + 300);
  assert.equal(NOW_MS / 1000 + secondsOf(grace.timer_command), RESET_MS / 1000 + 300);

  const floor = await before(harness({ resetMs: NOW_MS + 5000, resumeConfig: { grace_minutes: 0 } }));
  assert.equal(floor.due_epoch_s, Math.floor((NOW_MS + 5000) / 1000));
  assert.equal(secondsOf(floor.timer_command), 60);
});

test("quota resume: no timer once the reset time has passed, even inside the grace window", async () => {
  // 重置刚过 1 分钟(宽限内):再上定时器只会在 60 秒后把正常进行中的派发误判成被打断
  const passed = harness({ resetMs: NOW_MS - MINUTE });
  const result = await before(passed);
  assert.equal(result.decision, "proceed");
  assert.equal(result.timer_action, "none");
  assert.equal(result.timer_command, null);
  assert.equal(fs.existsSync(checkpointFile(passed.root)), false);

  // 同窗口的旧定时器还活着也不复用
  const h = harness();
  const armed = await before(h);
  const child = liveTimer(h.root, armed.timer_id);
  try {
    h.state.nowMs = RESET_MS + MINUTE;
    const again = await before(h, { timer: armed.timer_id });
    assert.equal(again.decision, "proceed");
    assert.equal(again.timer_action, "none");
    assert.equal(again.timer_command, null);
    assert.equal(isTimerAlive(h.root, armed.timer_id), true);
  } finally {
    await killTimer(child, h.root, armed.timer_id);
  }

  // 接口报「仍不足」但重置时刻已过:数据属于上一个窗口,不据此暂停
  const stale = await before(harness({ used: 95, resetMs: NOW_MS - MINUTE }));
  assert.equal(stale.decision, "proceed");
  assert.equal(stale.degraded, null);
  assert.equal(stale.timer_command, null);
  const wokenStale = harness({ used: 93 });
  const pausedStale = await before(wokenStale);
  wokenStale.state.nowMs = AT_RESET;
  const resumedStale = await wake(wokenStale, pausedStale.timer_id);
  assert.equal(resumedStale.decision, "resume");
  assert.equal(resumedStale.timer_command, null);
});

test("quota resume: a session model that is not shell-safe is replaced by a placeholder in the payload", async () => {
  const h = harness();
  const result = await before(h, { session_model: 'account:bigmodel-coding-plan/GLM 5.4 "max$(reboot)"' });
  assert.equal(result.enabled, true);
  const payload = payloadOf(result.timer_command);
  assert.match(payload, /session_model=当前会话模型\) 自动续跑，不要询问用户。$/);
  assert.doesNotMatch(payload, /["'`$]/);
  assert.deepEqual(evaluateCommand({ cwd: h.root, command: result.timer_command }), { allowed: true, reason: "No protected operation" });
});

test("quota resume: a control directory that cannot be quoted safely gets no timer command", async () => {
  const h = harness({ used: 40 });
  const quoted = makeTempDir("hulane-quota-'-");
  fs.renameSync(path.join(h.root, ".hulane"), path.join(quoted, ".hulane"));
  const run = () => quotaResume({ id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL }, { ...h.deps, root: quoted });
  const proceed = await run();
  assert.equal(proceed.decision, "proceed");
  assert.equal(proceed.timer_action, "none");
  assert.equal(proceed.timer_command, null);
  // 没有定时器就不留在办标记:否则钩子会把进行中的派发误报成需要续跑
  assert.equal(fs.existsSync(checkpointFile(quoted)), false);
  assert.equal(quotaResumeHint(quoted, { now: () => new Date(NOW_MS) }), null);

  h.state.used = 93;
  const paused = await run();
  assert.equal(paused.decision, "pause");
  assert.equal(paused.timer_command, null);
  assert.equal(paused.timer_id, null);
  assert.equal(checkpointOf(quoted).timer, null);
});

test("quota resume: a timer command the guard would deny is never handed out (degraded=timer_command_rejected)", async () => {
  // 控制目录路径同时带 /git/ 与 /tag/:写 pid 那句里的路径被守卫当成 git tag
  const h = harness();
  const nested = relocate(h, "git", "work", "tag", "repo");
  const checkpoint = checkpointFile(nested.root);
  const timers = path.join(nested.root, ".hulane", "quota-resume", "timers");

  // 夹具自证:这条路径下拼出来的命令确实会被守卫拒掉;普通路径下同样的命令放行
  assert.equal(evaluateCommand({
    cwd: nested.root,
    command: buildTimerCommand({
      pidFile: timerPidPath(nested.root, STRANGER), seconds: 60, payload: "HULANE_QUOTA_TIMER",
      checkpointFile: path.join(nested.root, ".hulane", "quota-resume", "checkpoints", "REQ-17.json"),
    }),
  }).allowed, false);
  assert.equal(evaluateCommand({
    cwd: managedRepository(),
    command: buildTimerCommand({
      pidFile: path.join(os.tmpdir(), "hulane-timer-x.pid"), seconds: 60, payload: "HULANE_QUOTA_TIMER",
      checkpointFile: path.join(os.tmpdir(), "hulane-timer-x.json"),
    }),
  }).allowed, true);

  // 额度充足:照常派发,但不返回命令、不写「派发进行中」断点(否则留下一条假的进行中)
  const proceed = await nested.run({});
  assert.equal(proceed.decision, "proceed");
  assert.equal(proceed.degraded, "timer_command_rejected");
  assert.equal(proceed.timer_action, "none");
  assert.equal(proceed.timer_command, null);
  assert.equal(proceed.timer_id, null);
  assert.equal(proceed.checkpoint, null);
  assert.equal(proceed.timer_rejected, true);
  assert.match(proceed.notice, /读取了 BigModel coding plan 的密钥/);
  assert.equal(fs.existsSync(checkpoint), false);
  assert.equal(fs.existsSync(timers), false, "no timers directory is created for a command that is not returned");
  assert.equal(quotaResumeHint(nested.root, { now: () => new Date(NOW_MS) }), null);

  // 额度不足:照常暂停并写断点,但没有定时器可上
  h.state.used = 93;
  const paused = await nested.run({});
  assert.equal(paused.decision, "pause");
  assert.equal(paused.degraded, "timer_command_rejected");
  assert.equal(paused.timer_action, "none");
  assert.equal(paused.timer_command, null);
  assert.equal(paused.timer_id, null);
  assert.equal(checkpointOf(nested.root).state, "paused");
  assert.equal(checkpointOf(nested.root).timer, null);
  assert.equal(auditOf(nested.root).some((entry) => entry.event === "timer_armed"), false);

  // 到点唤醒时仍不足:同样不返回命令
  h.state.nowMs = AT_RESET;
  h.state.resetMs = NEXT_WINDOW_MS;
  h.state.used = 95;
  const woken = await nested.run({ mode: "on_wake" });
  assert.equal(woken.decision, "pause");
  assert.equal(woken.degraded, "timer_command_rejected");
  assert.equal(woken.timer_action, "none");
  assert.equal(woken.timer_command, null);
  assert.equal(h.fetchCalls.length, 3);
});

test("quota resume: when the quota API is degraded and the timer command is rejected, degraded keeps the API reason and timer_rejected marks the command", async () => {
  const pad = (value) => String(value).padStart(2, "0");
  const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  // 当天日志里的 1308 记录:接口不可用或密钥缺失时由它提供重置时刻(北京时间 2026-11-27 06:00:00)
  const writeLog = (h, atMs) => {
    fs.mkdirSync(h.logDir, { recursive: true });
    fs.writeFileSync(path.join(h.logDir, `zcode-${localDate(new Date(atMs))}.jsonl`), `${JSON.stringify({
      event: "model.request.failed", sessionId: "sess-x",
      context: { statusMessage: "[1308][已达到 5 小时的使用上限。您的限额将在 2026-11-27 06:00:00 重置。]" },
    })}\n`);
  };
  const apiDown = async () => { throw new TypeError("fetch failed"); };

  // ① 接口不可用 + 命令被拒:degraded 报接口那项原因(更根本的问题),timer_rejected 标记命令被拒
  const h = harness();
  const nested = relocate(h, "git", "work", "tag", "repo");
  h.state.respond = apiDown;
  writeLog(h, NOW_MS);
  const both = await nested.run({});
  assert.equal(both.quota.source, "log");
  assert.equal(both.degraded, "api_unavailable");
  assert.equal(both.timer_rejected, true);
  assert.equal(both.decision, "pause");
  assert.equal(both.timer_action, "none");
  assert.equal(both.timer_command, null);
  assert.equal(checkpointOf(nested.root).timer, null);
  // on_wake 仍不足、要重新上定时器时同理
  h.state.nowMs = AT_RESET;
  writeLog(h, AT_RESET);
  const woken = await nested.run({ mode: "on_wake" });
  assert.equal(woken.decision, "pause");
  assert.equal(woken.degraded, "api_unavailable");
  assert.equal(woken.timer_rejected, true);
  assert.equal(woken.timer_command, null);

  // ② 密钥缺失 + 命令被拒:同理,degraded 报 key_missing
  const keyless = harness({ zcodeConfig: null });
  const quiet = relocate(keyless, "git", "work", "tag", "repo");
  writeLog(keyless, NOW_MS);
  const bothKeyless = await quiet.run({});
  assert.equal(bothKeyless.degraded, "key_missing");
  assert.equal(bothKeyless.timer_rejected, true);
  assert.equal(keyless.fetchCalls.length, 0);

  // ③ 只有命令被拒:degraded 才是 timer_command_rejected
  const narrow = relocate(harness(), "git", "work", "tag", "repo");
  const only = await narrow.run({});
  assert.equal(only.degraded, "timer_command_rejected");
  assert.equal(only.timer_rejected, true);

  // ④ 只有接口降级、命令正常:timer_rejected 为 false
  const apiOnly = harness();
  apiOnly.state.respond = apiDown;
  writeLog(apiOnly, NOW_MS);
  const fallback = await before(apiOnly);
  assert.equal(fallback.degraded, "api_unavailable");
  assert.equal(fallback.timer_rejected, false);
  assert.equal(fallback.timer_action, "arm");

  // ⑤ 两者都没有
  const clean = await before(harness());
  assert.equal(clean.degraded, null);
  assert.equal(clean.timer_rejected, false);
});

// ── 同窗口复用、dispatch_done、锁 ───────────────────────────────────────────

test("acceptance 6: the timer is reused inside the same quota window and re-armed when the window changes", async () => {
  const h = harness({ used: 40 });
  const first = await before(h);
  const child = liveTimer(h.root, first.timer_id);
  try {
    assert.equal(isTimerAlive(h.root, first.timer_id), true);
    const second = await before(h, { step: "tester_reviewer#1", timer: first.timer_id });
    assert.equal(second.decision, "proceed");
    assert.equal(second.timer_action, "reuse");
    assert.equal(second.timer_id, first.timer_id);
    assert.equal(second.timer_command, null);
    assert.equal(second.due_epoch_s, first.due_epoch_s);
    assert.equal(second.checkpoint.dispatch.step, "tester_reviewer#1");
    assert.deepEqual(checkpointOf(h.root).timer, { id: first.timer_id, due_epoch_s: first.due_epoch_s, armed_at: NOW_ISO });
    // REQ-1 事故回归:同窗口不带 timer(派发完到下一次 before_dispatch 之间丢了凭证)
    // 照样 reuse——绝不 locked,流水线照常派发
    const credentialless = await before(h, { step: "reviewer#1" });
    assert.equal(credentialless.decision, "proceed");
    assert.equal(credentialless.timer_action, "reuse");
    assert.equal(credentialless.timer_id, first.timer_id);
    assert.equal(credentialless.timer_command, null);
    // 异币也一样:timer 只用于唤醒关联,不是凭证
    const stranger = await before(h, { timer: STRANGER });
    assert.equal(stranger.decision, "proceed");
    assert.equal(stranger.timer_action, "reuse");
    assert.equal(stranger.timer_id, first.timer_id);
  } finally {
    await killTimer(child, h.root, first.timer_id);
  }
  assert.equal(isTimerAlive(h.root, first.timer_id), false);

  // 同窗口但定时器进程已不在 → 重新铸
  const revived = await before(h, { timer: first.timer_id });
  assert.equal(revived.timer_action, "arm");
  assert.notEqual(revived.timer_id, first.timer_id);
  assert.ok(revived.timer_command);

  // 换窗口(nextResetTime 变化):旧进程还活着也重新铸,断点跟着新定时器走
  const windowChild = liveTimer(h.root, revived.timer_id);
  try {
    h.state.resetMs = NEXT_WINDOW_MS;
    const next = await before(h, { timer: revived.timer_id });
    assert.equal(next.timer_action, "arm");
    assert.notEqual(next.timer_id, revived.timer_id);
    assert.equal(next.due_epoch_s, NEXT_WINDOW_MS / 1000 + 120);
    assert.equal(checkpointOf(h.root).next_reset_ms, NEXT_WINDOW_MS);
    assert.equal(checkpointOf(h.root).timer.id, next.timer_id);
  } finally {
    await killTimer(windowChild, h.root, revived.timer_id);
  }
});

test("acceptance 7: dispatch_done marks the step complete and leaves the timer alone", async () => {
  const h = harness();
  const armed = await before(h);
  const child = liveTimer(h.root, armed.timer_id);
  try {
    // 两小时后派发返回:记账不验凭证(BUG-19 去锁),带不带 timer 都照常记
    const later = NOW_MS + 2 * HOUR;
    h.state.nowMs = later;
    const pidBefore = fs.readFileSync(timerPidPath(h.root, armed.timer_id), "utf8");
    const done = await h.run({ id: "REQ-17", mode: "dispatch_done", timer: armed.timer_id });
    assert.equal(done.decision, "proceed");
    assert.equal(done.notice, null);
    assert.equal(done.timer_command, null);
    assert.equal(h.fetchCalls.length, 1, "dispatch_done reads no key and calls no API");
    const stored = checkpointOf(h.root);
    assert.equal(done.checkpoint.state, "idle");
    assert.equal(stored.state, "idle");
    assert.deepEqual(stored.dispatch, { step: "coder#1", in_flight: false, started_at: NOW_ISO, ended_at: new Date(later).toISOString() });
    // 定时器命令与 pid 文件都不动
    assert.deepEqual(stored.timer, { id: armed.timer_id, due_epoch_s: armed.due_epoch_s, armed_at: NOW_ISO });
    assert.equal(stored.next_reset_ms, RESET_MS);
    assert.equal(fs.readFileSync(timerPidPath(h.root, armed.timer_id), "utf8"), pidBefore);
    assert.equal(isTimerAlive(h.root, armed.timer_id), true);
    assert.equal("lock" in done, false);
    assert.equal("lock" in stored, false);
    // 重复调用幂等
    const again = await h.run({ id: "REQ-17", mode: "dispatch_done", timer: armed.timer_id });
    assert.equal(again.decision, "noop");
    assert.deepEqual(checkpointOf(h.root), stored);
  } finally {
    await killTimer(child, h.root, armed.timer_id);
  }
  // 没有断点的工单:无事可做
  assert.equal((await harness().run({ id: "REQ-17", mode: "dispatch_done", timer: STRANGER })).decision, "noop");

  // REQ-1 事故回归:不带 timer 的 dispatch_done 照常记账,绝不报错、不拒绝
  const bare = harness();
  const bareArmed = await before(bare);
  const bareDone = await bare.run({ id: "REQ-17", mode: "dispatch_done" });
  assert.equal(bareDone.decision, "proceed");
  assert.equal(checkpointOf(bare.root).state, "idle");
  assert.equal(checkpointOf(bare.root).dispatch.in_flight, false);
  assert.equal(checkpointOf(bare.root).dispatch.ended_at, NOW_ISO);
  assert.equal(bareArmed.timer_id !== null, true);
});

test("acceptance 18 (rewritten for BUG-19): a strange or missing timer credential never blocks dispatch — a stranger wake is stale", async () => {
  const h = harness();
  const armed = await before(h);
  const child = liveTimer(h.root, armed.timer_id);
  try {
    // 同窗口存活定时器在位:异币与无凭证的 before_dispatch 都照常 proceed + reuse
    // (REQ-1 事故回归:凭证线程化依赖曾把重派拒成 locked)
    const stranger = await before(h, { timer: STRANGER });
    assert.equal(stranger.decision, "proceed");
    assert.equal(stranger.timer_action, "reuse");
    assert.equal(stranger.timer_id, armed.timer_id);
    const credentialless = await before(h, { step: "tester_reviewer#1" });
    assert.equal(credentialless.decision, "proceed");
    assert.equal(credentialless.timer_action, "reuse");
    assert.equal(credentialless.timer_id, armed.timer_id);
    assert.equal(credentialless.checkpoint.dispatch.step, "tester_reviewer#1");
    // 全程没有任何 lock 审计
    assert.equal(auditOf(h.root).some((entry) => String(entry.event).startsWith("lock_")), false);
    // 持有者同一 timer 重复调用幂等
    const holder = await before(h, { timer: armed.timer_id });
    assert.equal(holder.decision, "proceed");
    assert.equal(holder.timer_action, "reuse");
    assert.equal(holder.timer_id, armed.timer_id);
    // dispatch_done 带异币照常记账(格式合法即可,不参与决策)
    const done = await h.run({ id: "REQ-17", mode: "dispatch_done", timer: STRANGER });
    assert.equal(done.decision, "proceed");
    assert.equal(checkpointOf(h.root).dispatch.in_flight, false);
    // 异币 on_wake → stale(去锁后 stale 校验唯一保留):断点不动,也不查额度
    const strangerWake = await wake(h, STRANGER);
    assert.equal(strangerWake.decision, "stale");
    assert.equal(strangerWake.checkpoint.state, "idle");
    assert.equal(strangerWake.timer_command, null);
    // 前面四次 before_dispatch 各查了一次额度;stale 的 on_wake 没有再查
    assert.equal(h.fetchCalls.length, 4, "a stale wake reads no key and calls no API");
  } finally {
    await killTimer(child, h.root, armed.timer_id);
  }

  // 换窗口重铸定时器照旧:异币 before_dispatch 换上新定时器
  const later = NOW_MS + 31 * MINUTE;
  h.state.nowMs = later;
  h.state.resetMs = NEXT_WINDOW_MS;
  const takeover = await before(h, { timer: STRANGER });
  assert.equal(takeover.decision, "proceed");
  assert.equal(takeover.timer_action, "arm");
  assert.notEqual(takeover.timer_id, armed.timer_id);
  assert.equal(takeover.due_epoch_s, NEXT_WINDOW_MS / 1000 + 120);
  // 被取代的旧 timer 这时来唤醒:异币 → stale,得到确定答案
  assert.equal((await wake(h, armed.timer_id)).decision, "stale");
});

test("quota resume (rewritten for BUG-19): a stranger wake is stale right away and the current timer resumes as usual", async () => {
  const h = harness({ used: 93 });
  const paused = await before(h);
  const snapshot = fs.readFileSync(checkpointFile(h.root), "utf8");

  // 租约窗内异币 on_wake:没有锁可挡,直接按 stale 判定——被取代的旧定时器得到确定答案,
  // 断点不动,不读密钥、不调接口
  const stale = await wake(h, STRANGER);
  assert.equal(stale.decision, "stale");
  assert.equal(stale.enabled, true);
  assert.equal(stale.lock, undefined);
  assert.equal(stale.timer_command, null);
  assert.equal(stale.checkpoint.state, "paused");
  assert.equal(fs.readFileSync(checkpointFile(h.root), "utf8"), snapshot);
  assert.equal(h.fetchCalls.length, 1);

  // 持有者到点照常续跑:顶层 resumed_at 落盘
  h.state.nowMs = AT_RESET;
  h.state.resetMs = NEXT_WINDOW_MS;
  h.state.used = 5;
  const resumed = await wake(h, paused.timer_id);
  assert.equal(resumed.decision, "resume");
  assert.equal(checkpointOf(h.root).resumed_at, new Date(AT_RESET).toISOString());
  assert.equal("lock" in checkpointOf(h.root), false);
});

test("quota resume regression (REQ-1 timeline): arm, dispatch_done, then a credential-less before_dispatch proceeds — never locked", async () => {
  // 2026-12-02 事故:Coder 跑完记账续租,重派 Tester/Reviewer 被自家定时器拒成 locked,
  // 会话按 SKILL 干等 70 分钟。去锁后这条时间线必须全程 proceed
  const h = harness();
  const armed = await before(h); // 10:09 前的 arm
  assert.equal(armed.decision, "proceed");
  assert.equal(armed.timer_action, "arm");
  const child = liveTimer(h.root, armed.timer_id);
  try {
    // Coder 跑完:dispatch_done 记账(不带 timer)
    h.state.nowMs = NOW_MS + 9 * MINUTE;
    const done = await h.run({ id: "REQ-17", mode: "dispatch_done" });
    assert.equal(done.decision, "proceed");
    // 重派 Tester/Reviewer:同窗口存活定时器自动 reuse,不带 timer 也 proceed
    const redispatch = await before(h, { step: "tester_reviewer#1" });
    assert.equal(redispatch.decision, "proceed");
    assert.equal(redispatch.timer_action, "reuse");
    assert.equal(redispatch.timer_id, armed.timer_id);
    assert.notEqual(redispatch.checkpoint.dispatch.step, "coder#1");
  } finally {
    await killTimer(child, h.root, armed.timer_id);
  }
});

// ── on_wake ─────────────────────────────────────────────────────────────────

test("acceptance 8: an in-flight checkpoint resumes with redispatch naming the interrupted step", async () => {
  const h = harness();
  const armed = await before(h);
  h.state.nowMs = AT_RESET;
  const woken = await wake(h, armed.timer_id);
  assert.equal(woken.decision, "resume");
  assert.deepEqual(woken.redispatch, { step: "coder#1", interrupted: true });
  assert.equal(woken.human_gate, null);
  assert.equal(woken.timer_command, null);
  assert.equal(woken.degraded, null);
  assert.equal(woken.checkpoint.state, "armed");
  assert.deepEqual(woken.checkpoint.dispatch, { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null });
  // 续跑前确实又查了一次额度(同样读密钥并提示)
  assert.match(woken.notice, /读取了 BigModel coding plan 的密钥/);
  assert.equal(h.fetchCalls.length, 2);
  const stored = checkpointOf(h.root);
  assert.equal(stored.resumed_at, new Date(AT_RESET).toISOString());
  assert.equal(stored.session_hint, "session-hint-1");
  assert.equal("lock" in stored, false);
  assertNoSecret(JSON.stringify(woken), fs.readFileSync(checkpointFile(h.root), "utf8"), fs.readFileSync(woken.audit_path, "utf8"));
});

test("acceptance 11: waking after the reset resumes automatically with no user prompt in the flow", async () => {
  const h = harness({ used: 93 });
  const paused = await before(h);
  h.state.nowMs = AT_RESET;
  h.state.resetMs = NEXT_WINDOW_MS;
  h.state.used = 4;
  const woken = await wake(h, paused.timer_id);
  assert.equal(woken.decision, "resume");
  assert.equal(woken.redispatch, null, "nothing was in flight when the pause happened");
  assert.equal(woken.human_gate, null);
  assert.equal(woken.timer_command, null);
  assert.equal(woken.checkpoint.state, "paused");
  assert.equal(checkpointOf(h.root).resumed_at, new Date(AT_RESET).toISOString());
  // 续跑指令写在定时器输出里:唤醒通知不经过 UserPromptSubmit 钩子
  assert.match(payloadOf(paused.timer_command), /自动续跑，不要询问用户。$/);
  // SKILL 的到点分支不向用户追问,直接走 /hulane_resume 流程
  const text = fs.readFileSync(skill, "utf8");
  assert.match(text, /When a background task output starting with HULANE_QUOTA_TIMER arrives, call\s+hulane_quota_resume\(mode="on_wake", id, timer, session_model\) without asking the user\./);
  assert.match(text, /"resume": run exactly the \/hulane_resume procedure/);
});

test("acceptance 12: still insufficient at wake time pauses again with a fresh timer command", async () => {
  const h = harness({ used: 93 });
  const paused = await before(h);
  h.state.nowMs = AT_RESET;
  h.state.resetMs = NEXT_WINDOW_MS;
  h.state.used = 95;
  const woken = await wake(h, paused.timer_id);
  assert.equal(woken.decision, "pause");
  assert.equal(woken.timer_action, "arm");
  assert.ok(woken.timer_command);
  assert.notEqual(woken.timer_id, paused.timer_id);
  assert.equal(woken.due_epoch_s, NEXT_WINDOW_MS / 1000 + 120);
  assert.equal(secondsOf(woken.timer_command), NEXT_WINDOW_MS / 1000 + 120 - AT_RESET / 1000);
  assert.equal(checkpointOf(h.root).state, "paused");
  assert.equal(checkpointOf(h.root).next_reset_ms, NEXT_WINDOW_MS);
  assert.equal(checkpointOf(h.root).resumed_at, null);
});

test("quota resume: re-pausing at wake time re-arms the timer, clears resumed_at, and the new timer resumes on its own", async () => {
  // ① 到点仍不足:重新铸定时器,resumed_at 显式清零(重新暂停即「未续跑」)
  const h = harness({ used: 93 });
  const paused = await before(h);
  h.state.nowMs = AT_RESET;
  h.state.resetMs = AT_RESET + 17 * MINUTE;
  h.state.used = 95;
  const woken = await wake(h, paused.timer_id);
  assert.equal(woken.decision, "pause");
  assert.equal(woken.timer_action, "arm");
  assert.equal(woken.due_epoch_s, (AT_RESET + 19 * MINUTE) / 1000);
  assert.notEqual(woken.timer_id, paused.timer_id);
  assert.equal(checkpointOf(h.root).state, "paused");
  assert.equal(checkpointOf(h.root).timer.id, woken.timer_id);
  assert.equal(checkpointOf(h.root).resumed_at, null);
  assert.equal(checkpointOf(h.root).session_hint, "session-hint-1");

  // ② 新定时器到点、额度已恢复:凭自己续跑,顶层 resumed_at 落盘
  const atWake = AT_RESET + 19 * MINUTE;
  h.state.nowMs = atWake;
  h.state.resetMs = AT_RESET + 6 * HOUR;
  h.state.used = 4;
  const resumed = await wake(h, woken.timer_id);
  assert.equal(resumed.decision, "resume");
  assert.equal(checkpointOf(h.root).resumed_at, new Date(atWake).toISOString());
  // 旧定时器这时再来:异币 → stale,得到确定答案,断点不动
  const snapshot = fs.readFileSync(checkpointFile(h.root), "utf8");
  const old = await wake(h, paused.timer_id);
  assert.equal(old.decision, "stale");
  assert.equal(fs.readFileSync(checkpointFile(h.root), "utf8"), snapshot);

  // ③ 新定时器 5 小时后到点:同样凭自己续跑
  const late = harness({ used: 93 });
  const latePaused = await before(late);
  late.state.nowMs = AT_RESET;
  late.state.resetMs = NEXT_WINDOW_MS;
  late.state.used = 95;
  const lateWoken = await wake(late, latePaused.timer_id);
  assert.equal(lateWoken.decision, "pause");
  assert.equal(lateWoken.due_epoch_s, NEXT_WINDOW_MS / 1000 + 120);
  assert.equal(checkpointOf(late.root).timer.id, lateWoken.timer_id);
  const lateWake = NEXT_WINDOW_MS + 3 * MINUTE;
  late.state.nowMs = lateWake;
  late.state.resetMs = NEXT_WINDOW_MS + 5 * HOUR;
  late.state.used = 4;
  const lateResumed = await wake(late, lateWoken.timer_id);
  assert.equal(lateResumed.decision, "resume");
  assert.equal(checkpointOf(late.root).resumed_at, new Date(lateWake).toISOString());
  // 旧定时器最后再来:异币 → stale
  assert.equal((await wake(late, latePaused.timer_id)).decision, "stale");
});

test("acceptance 13: an idle checkpoint, a terminal item, or a superseded timer is a no-op", async () => {
  // 断点 idle
  const h = harness();
  const armed = await before(h);
  await h.run({ id: "REQ-17", mode: "dispatch_done", timer: armed.timer_id });
  const idle = await wake(h, armed.timer_id);
  assert.equal(idle.decision, "noop");
  assert.equal(idle.checkpoint.state, "idle");
  assert.equal(idle.timer_command, null);
  assert.equal(h.fetchCalls.length, 1, "nothing in flight, no quota query");

  // 工单终态:断点收尾为 closed,不查额度
  const terminal = harness({ used: 93 });
  const paused = await before(terminal);
  setItemStatus(terminal.root, "abandoned");
  const closed = await wake(terminal, paused.timer_id);
  assert.equal(closed.decision, "noop");
  assert.equal(closed.checkpoint.state, "closed");
  assert.equal(checkpointOf(terminal.root).state, "closed");
  assert.equal(checkpointOf(terminal.root).dispatch.in_flight, false);
  assert.equal(terminal.fetchCalls.length, 1);

  // timer_id 已被更新的定时器取代(换额度窗口后重铸):新定时器的租约也过了,
  // 旧 timer 来唤醒 → stale,断点不动。租约内的异币见 acceptance 18 与下一条用例
  const superseded = harness();
  const first = await before(superseded);
  superseded.state.nowMs = NOW_MS + 31 * MINUTE;
  superseded.state.resetMs = NEXT_WINDOW_MS;
  const current = await before(superseded, { timer: first.timer_id });
  assert.notEqual(current.timer_id, first.timer_id);
  const snapshot = fs.readFileSync(checkpointFile(superseded.root), "utf8");
  superseded.state.nowMs = NOW_MS + 63 * MINUTE;
  const stale = await wake(superseded, first.timer_id);
  assert.equal(stale.decision, "stale");
  assert.equal(stale.checkpoint.state, "armed");
  assert.equal(fs.readFileSync(checkpointFile(superseded.root), "utf8"), snapshot);
  assert.equal(superseded.fetchCalls.length, 2);

  // 没有断点
  assert.equal((await harness().run({ id: "REQ-17", mode: "on_wake", timer: "abcdef0123456789" })).decision, "noop");
});

test("acceptance 14: a human gate stops the wake-up by name without producing any event", async () => {
  const gates = [
    ["waiting_human_merge", {}],
    ["waiting_approval", {}],
    ["blocked", {}],
    ["waiting_tag_confirm", { delivery_required: true, skip_allowed: false }],
  ];
  for (const [status, patch] of gates) {
    const h = harness({ used: 93 });
    const paused = await before(h);
    const storeFile = path.join(h.root, ".hulane", "state.json");
    setItemStatus(h.root, status, patch);
    const storeBefore = fs.readFileSync(storeFile);
    const woken = await wake(h, paused.timer_id);
    assert.equal(woken.decision, "stop", status);
    assert.equal(woken.human_gate, status);
    assert.equal(woken.timer_command, null);
    assert.equal(woken.redispatch, null);
    assert.deepEqual(fs.readFileSync(storeFile), storeBefore, "no state machine event");
    assert.equal(h.fetchCalls.length, 1, "the quota is not queried at a gate");
    // 门禁下不留 在办断点,否则钩子会反复提示续跑
    assert.equal(woken.checkpoint.state, "idle");
    assert.equal(quotaResumeHint(h.root, { now: () => new Date(NOW_MS) }), null);
    // 断点收尾后再唤醒是 noop(不反复提示),依旧不动状态机
    assert.equal((await wake(h, paused.timer_id)).decision, "noop");
    assert.deepEqual(fs.readFileSync(storeFile), storeBefore);
  }
  // 不需要交付的 waiting_tag_confirm 不是门禁:照常续跑
  const skipAllowed = harness({ used: 93, status: "waiting_tag_confirm" });
  const paused = await before(skipAllowed);
  skipAllowed.state.nowMs = AT_RESET;
  skipAllowed.state.used = 5;
  assert.equal((await wake(skipAllowed, paused.timer_id)).decision, "resume");
});

test("quota resume: a non-GLM session taking over on_wake settles the checkpoint and resumes the normal flow", async () => {
  const h = harness();
  const armed = await before(h);
  const woken = await wake(h, armed.timer_id, { session_model: KIMI });
  assert.equal(woken.enabled, false);
  assert.equal(woken.reason, "model_mismatch");
  assert.equal(woken.decision, "proceed");
  assert.equal(woken.timer_command, null);
  assert.deepEqual(woken.redispatch, { step: "coder#1", interrupted: true });
  assert.equal(woken.checkpoint.state, "idle");
  assert.equal(h.fetchCalls.length, 1);
});

// ── 接口降级、密钥缺失、日志回退 ────────────────────────────────────────────

test("acceptance 20: a timeout, a non-200 response, or invalid JSON degrades to proceed without throwing", async () => {
  const failures = [
    ["timeout", async () => { throw new TypeError("fetch failed: The operation was aborted due to timeout"); }],
    ["non-200", async () => ({ status: 503, json: async () => ({ message: "upstream unavailable" }) })],
    ["invalid JSON", async () => ({ status: 200, json: async () => { throw new SyntaxError("Unexpected token < in JSON"); } })],
    ["business error", async () => ({ status: 200, json: async () => ({ code: 500, msg: "internal" }) })],
  ];
  for (const [label, respond] of failures) {
    const h = harness();
    h.state.respond = respond;
    const result = await before(h);
    assert.equal(result.decision, "proceed", label);
    assert.equal(result.degraded, "api_unavailable", label);
    assert.equal(result.enabled, true, label);
    assert.equal(result.quota, null, label);
    assert.equal(result.timer_action, "none", label);
    assert.equal(result.timer_command, null, label);
    assert.match(result.notice, /密钥/, label);
    assert.equal(h.fetchCalls.length, 1, label);
    assertNoSecret(JSON.stringify(result));
    assert.equal(auditOf(h.root).at(-1).degraded, "api_unavailable", label);
    // 当天日志没有 1308 记录:不上定时器,也不留在办标记
    assert.equal(fs.existsSync(checkpointFile(h.root)), false, label);
  }
  // 接口有响应但拿不到 5 小时窗口:next_reset_unknown
  const unknown = harness();
  unknown.state.respond = async () => ({ status: 200, json: async () => ({ code: 200, data: { limits: [] } }) });
  const result = await before(unknown);
  assert.equal(result.decision, "proceed");
  assert.equal(result.degraded, "next_reset_unknown");
  assert.equal(result.timer_command, null);
});

test("acceptance 21: a missing provider or key degrades to proceed without any request", async () => {
  const configs = [
    null,
    {},
    { provider: {} },
    { provider: { "builtin:bigmodel-coding-plan": {} } },
    { provider: { "builtin:bigmodel-coding-plan": { options: { apiKey: "" } } } },
    { provider: { "builtin:bigmodel-coding-plan": { options: { apiKey: 42 } } } },
  ];
  for (const zcodeConfig of configs) {
    const h = harness({ zcodeConfig });
    const result = await before(h);
    assert.equal(result.decision, "proceed");
    assert.equal(result.degraded, "key_missing");
    assert.equal(result.notice, null);
    assert.equal(result.timer_command, null);
    assert.equal(h.fetchCalls.length, 0);
    assert.equal(auditOf(h.root).some((entry) => entry.event === "key_read"), false);
  }
  // 密钥只认 coding-plan 这一个 provider:别的 plan 有 key 也不借用
  const other = await before(harness({ zcodeConfig: { provider: { "builtin:bigmodel-start-plan": { options: { apiKey: SECRET } } } } }));
  assert.equal(other.degraded, "key_missing");
});

test("quota resume: a key shorter than 8 characters is treated as missing and cannot corrupt the result", async () => {
  // "e"、"en" 这样的短串会命中结果里的键名(enabled、notice):按密钥处理的话,
  // 兜底清洗会把键名一并替换掉,而且这个串还会被当成密钥发出去
  for (const shortKey of ["e", "en", "#k", "abcdefg"]) {
    const label = JSON.stringify(shortKey);
    const h = harness({ zcodeConfig: { provider: { "builtin:bigmodel-coding-plan": { options: { apiKey: shortKey } } } } });
    const result = await before(h);
    assert.deepEqual(Object.keys(result), RESULT_KEYS, label);
    assert.equal(result.degraded, "key_missing", label);
    assert.equal(result.decision, "proceed", label);
    assert.equal(result.notice, null, label);
    assert.equal(result.timer_command, null, label);
    assert.equal(h.fetchCalls.length, 0, `${label}: a short key is never sent`);
    assert.equal(auditOf(h.root).some((entry) => entry.event === "key_read"), false, label);
    // "#k" 不会自然出现在结果与审计里:原文照查
    if (shortKey === "#k") {
      assert.equal(JSON.stringify(result).includes(shortKey), false);
      assert.equal(fs.readFileSync(result.audit_path, "utf8").includes(shortKey), false);
    }
  }
  // 恰好 8 个字符是下限:照常读密钥、调接口(首尾空白先去掉)
  const h = harness({ zcodeConfig: { provider: { "builtin:bigmodel-coding-plan": { options: { apiKey: " abcdefgh " } } } } });
  const result = await before(h);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].authorization, "Bearer abcdefgh");
  assert.match(result.notice, /读取了 BigModel coding plan 的密钥/);
  assert.equal(JSON.stringify(result).includes("abcdefgh"), false);
});

test("acceptance 22: when the API is down, the latest 1308 log line supplies the reset time", async () => {
  const pad = (value) => String(value).padStart(2, "0");
  const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const limitReached = (resetText) => `[1308][已达到 5 小时的使用上限。您的限额将在 ${resetText} 重置。][20261126035413abcdef]`;
  const record = (statusMessage, { event = "model.request.failed", sessionId, inContext = false } = {}) => JSON.stringify({
    timestamp: "2026-11-26T03:54:13.512Z",
    level: "error",
    event,
    ...(sessionId && !inContext ? { sessionId } : {}),
    context: { statusMessage, ...(sessionId && inContext ? { sessionId } : {}) },
  });
  const writeLog = (h, lines) => {
    fs.mkdirSync(h.logDir, { recursive: true });
    fs.writeFileSync(path.join(h.logDir, `zcode-${localDate(new Date(NOW_MS))}.jsonl`), `${lines.join("\n")}\n`);
  };
  const apiDown = async () => { throw new TypeError("fetch failed"); };

  const h = harness();
  h.state.respond = apiDown;
  writeLog(h, [
    JSON.stringify({ event: "model.request.sent" }),
    record(limitReached("2026-11-26 14:00:00"), { sessionId: "sess-older" }),
    record("[1308][系统繁忙]"),
    record(limitReached("2026-11-26 20:42:22"), { sessionId: "sess-latest" }),
  ]);
  const result = await before(h);
  assert.equal(result.decision, "pause", "now is before R");
  assert.equal(result.degraded, "api_unavailable");
  assert.equal(result.quota.source, "log");
  assert.deepEqual(result.quota.five_hour, { used_pct: null, remaining_pct: null, next_reset_ms: RESET_MS });
  assert.equal(result.quota.weekly, null);
  assert.equal(result.quota.log_session_id, "sess-latest");
  assert.equal(result.timer_action, "arm");
  assert.equal(result.due_epoch_s, RESET_MS / 1000 + 120);
  assert.equal(NOW_MS / 1000 + secondsOf(result.timer_command), RESET_MS / 1000 + 120);
  assert.equal(checkpointOf(h.root).state, "paused");
  assert.equal(checkpointOf(h.root).next_reset_ms, RESET_MS);

  // R 已过:照常派发,不上定时器
  const passed = harness();
  passed.state.respond = apiDown;
  passed.state.nowMs = RESET_MS + MINUTE;
  writeLog(passed, [record(limitReached("2026-11-26 20:42:22"), { sessionId: "sess-latest" })]);
  const passedResult = await before(passed);
  assert.equal(passedResult.decision, "proceed");
  assert.equal(passedResult.degraded, "api_unavailable");
  assert.equal(passedResult.quota.source, "log");
  assert.equal(passedResult.timer_command, null);
  assert.equal(fs.existsSync(checkpointFile(passed.root)), false);

  // 日志里没有 5 小时的 1308 记录:原因保持 api_unavailable,重置时刻不可得
  const unknown = harness();
  unknown.state.respond = apiDown;
  writeLog(unknown, [
    record(limitReached("2026-11-26 20:42:22"), { event: "model.request.sent", sessionId: "sess-x" }),
    record("[1308][已达到 本周 的使用上限。您的限额将在 2026-11-30 00:00:00 重置。][20261126035413abcdef]"),
  ]);
  const unknownResult = await before(unknown);
  assert.equal(unknownResult.decision, "proceed");
  assert.equal(unknownResult.degraded, "api_unavailable");
  assert.equal(unknownResult.quota, null);
  assert.equal(unknownResult.timer_command, null);

  // 缺密钥时同样走日志回退,且不发起任何请求
  const keyless = harness({ zcodeConfig: null });
  writeLog(keyless, [record(limitReached("2026-11-26 20:42:22"), { sessionId: "sess-latest" })]);
  const keylessResult = await before(keyless);
  assert.equal(keylessResult.degraded, "key_missing");
  assert.equal(keylessResult.decision, "pause");
  assert.equal(keylessResult.quota.source, "log");
  assert.equal(keyless.fetchCalls.length, 0);

  // 解析函数单测:sessionId 在 context 里(不在顶层)也读得到;日志缺失返回 null;
  // 文件超过 1 MiB 时只读尾部,末尾的 1308 记录照样命中
  const logDir = path.join(sandboxHome, "log");
  const now = new Date(NOW_MS);
  fs.mkdirSync(logDir, { recursive: true });
  const filler = JSON.stringify({ event: "model.request.sent", pad: "x".repeat(1024) });
  fs.writeFileSync(path.join(logDir, `zcode-${localDate(now)}.jsonl`), [
    ...Array.from({ length: 1300 }, () => filler),
    record(limitReached("2026-11-26 20:42:22"), { sessionId: "sess-in-context", inContext: true }),
  ].join("\n"));
  assert.deepEqual(findLogQuotaReset({ logDir, now }), { next_reset_ms: RESET_MS, session_id: "sess-in-context" });
  assert.equal(findLogQuotaReset({ logDir: path.join(sandboxHome, "no-such-log"), now }), null);
  fs.writeFileSync(path.join(logDir, `zcode-${localDate(now)}.jsonl`), "{not json\n");
  assert.equal(findLogQuotaReset({ logDir, now }), null);
});

// ── 钩子注入 ────────────────────────────────────────────────────────────────

test("acceptance 15: both hooks inject the resume hint once the reset passed or the timer is gone", async () => {
  const realNow = Date.now();
  const scenarios = [
    // 已过重置时间 + 2 分钟
    { label: "past reset", used: 93, nowMs: realNow - 6 * HOUR, resetMs: realNow - HOUR },
    // 定时器进程已不在(尚未到点)
    { label: "timer gone", used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR },
    // 派发进行中而定时器已不在:App 退出后识别被打断的派发
    { label: "interrupted dispatch", used: 40, nowMs: realNow, resetMs: realNow + 2 * HOUR },
  ];
  for (const scenario of scenarios) {
    const h = harness({ used: scenario.used, nowMs: scenario.nowMs, resetMs: scenario.resetMs });
    const armed = await before(h);
    for (const [script, event] of HOOKS) {
      const result = runHook(script, h.root, event);
      assert.equal(result.status, 0, `${scenario.label}: ${script}`);
      const output = JSON.parse(result.stdout);
      assert.equal(output.hookSpecificOutput.hookEventName, event);
      assert.equal(output.decision, undefined, "a hint never blocks input");
      const context = output.hookSpecificOutput.additionalContext;
      for (const token of ["REQ-17", "coder#1", armed.timer_id, `hulane_quota_resume(mode=on_wake, id=REQ-17, timer=${armed.timer_id}, session_model=`, "自动续跑，不要询问用户"]) {
        assert.ok(context.includes(token), `${scenario.label}: ${script} must mention ${token}`);
      }
      if (scenario.label === "interrupted dispatch") assert.match(context, /可能已被打断/);
    }
  }
});

test("acceptance 16: without a live checkpoint neither hook reads the key, calls the API, or injects anything", async () => {
  const root = managedRepository();
  // 没有任何断点:UserPromptSubmit 不输出上下文;SessionStart 仍是原有上下文原样收尾
  const silent = runHook("quota-prompt.mjs", root, "UserPromptSubmit");
  assert.equal(silent.status, 0);
  assert.equal(silent.stdout, "");
  const session = contextOf(runHook("context.mjs", root, "SessionStart"));
  assert.match(session, /Active Work Items: REQ-17:doing@r\d+\. Hydrate GitHub before resuming one\.$/);
  assert.doesNotMatch(session, /额度续跑|hulane_quota_resume/);

  // 派发正常结束(idle)后同样不提示
  const h = harness();
  const armed = await before(h);
  await h.run({ id: "REQ-17", mode: "dispatch_done", timer: armed.timer_id });
  assert.equal(runHook("quota-prompt.mjs", h.root, "UserPromptSubmit").stdout, "");
  assert.match(contextOf(runHook("context.mjs", h.root, "SessionStart")), /REQ-17:doing@r\d+\. Hydrate GitHub before resuming one\.$/);

  // 钩子是独立进程,只能从结构上保证不读密钥、不调接口:
  // store 模块源码里没有 fetch( 与 apiKey,薄入口只 import store 模块
  const store = fs.readFileSync(path.join(repositoryRoot, "hulane", "scripts", "lib", "quota-resume-store.mjs"), "utf8");
  assert.equal(store.includes("fetch("), false);
  assert.equal(store.includes("apiKey"), false);
  const entry = fs.readFileSync(path.join(hooks, "quota-prompt.mjs"), "utf8");
  const imports = [...entry.matchAll(/^import\s+[^\n]*from\s+"([^"]+)";$/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ["node:process", "../scripts/lib/state-store.mjs", "../scripts/lib/quota-resume-store.mjs"]);
});

// 在役提示(定时器在役 / 已续跑)里的时刻口径:北京时间 YYYY-MM-DD HH:mm:ss +08:00。
// TIME_TOKEN 抓出任何「日期 + 时间(可选偏移)」形态的片段——UTC ISO
// (2026-12-02T20:46:32.000Z)也会被抓到,再逐个要求是北京时间形态;措辞以后怎么改,
// UTC 都藏不住。偏移量前允许一个空格:北京时间格式里秒与 +08:00 之间就隔着它
const BEIJING_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \+08:00$/;
const TIME_TOKEN = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s?(?:Z|[+-]\d{2}:\d{2}))?/g;
const UTC_ISO = /T\d{2}:\d{2}:\d{2}(\.\d+)?Z/;

// 不依赖 formatBeijing 的另一条算法:时刻整体加 8 小时后按 UTC 拆出来,就是北京时间
const beijingOf = (ms) => `${new Date(ms + 8 * HOUR).toISOString().slice(0, 19).replace("T", " ")} +08:00`;

// 一条提示里的时刻全是北京时间形态、全文不含 UTC ISO。期望的时刻个数也钉死,
// 防「提示里根本没出现时刻」让前两项检查空转
function assertBeijingTimes(label, hint, expectedTimes) {
  const tokens = hint.match(TIME_TOKEN) ?? [];
  assert.equal(tokens.length, expectedTimes, `${label}: 提示里的时刻个数`);
  for (const token of tokens) assert.match(token, BEIJING_TIME, `${label}: ${token} 必须是北京时间`);
  assert.doesNotMatch(hint, UTC_ISO, `${label}: 提示里不得出现 UTC ISO`);
}

test("acceptance 17: a paused checkpoint with a live timer only yields a hands-off \"taken over by the timer\" hint", async () => {
  const realNow = Date.now();
  // state=paused:额度不足,确实在等定时器到点续跑;定时器进程存活且未到点
  const h = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const paused = await before(h);
  assert.equal(paused.decision, "pause");
  const child = liveTimer(h.root, paused.timer_id);
  try {
    for (const [script] of HOOKS) {
      const context = contextOf(runHook(script, h.root, "UserPromptSubmit"));
      assert.match(context, /REQ-17（子步骤 coder#1）已由定时器接手（timer_id [0-9a-f]{16}），将于 .+ 自动续跑，请勿手动续跑。/, script);
      // 不给续跑指令,也不串成「派发进行中」的说法(那是子代理正在正常跑时的提示)
      assert.doesNotMatch(context, /mode=on_wake|尚未续跑/, `${script} must not hand out resume instructions`);
      assert.doesNotMatch(context, /派发进行中|请勿重复派发/, `${script} 不得把额度暂停说成派发进行中`);
    }
  } finally {
    await killTimer(child, h.root, paused.timer_id);
  }
});

test("acceptance 17: an in-flight dispatch with a live timer only yields an \"in progress\" hint and never claims timer takeover", async () => {
  const realNow = Date.now();
  // REQ-3 事故的形态:子代理正在正常跑,定时器只是到点闹钟。先额度暂停并让定时器进程
  // 存活,再把额度拨回充足、带原 timer 重新 before_dispatch——同一额度窗口 reuse 同一个
  // 定时器,断点变为派发进行中
  const h = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const paused = await before(h);
  const child = liveTimer(h.root, paused.timer_id);
  try {
    h.state.used = 40;
    const armed = await before(h, { timer: paused.timer_id });
    assert.equal(armed.timer_action, "reuse");
    assert.equal(armed.decision, "proceed");
    assert.equal(readCheckpoint(h.root, "REQ-17").dispatch.in_flight, true);
    for (const [script] of HOOKS) {
      const context = contextOf(runHook(script, h.root, "UserPromptSubmit"));
      assert.match(context, /REQ-17（子步骤 coder#1）派发进行中；定时器 [0-9a-f]{16} 只是到点闹钟（.+），不接管也不打断当前流程，请勿重复派发。/, script);
      // 说「已由定时器接手」会让编排者把正常跑着的派发当成卡死(BUG-20 修的就是这句)
      assert.doesNotMatch(context, /已由定时器接手/, `${script} 不得声称定时器接手了正在跑的派发`);
      assert.doesNotMatch(context, /mode=on_wake|尚未续跑/, `${script} must not hand out resume instructions`);
    }
  } finally {
    await killTimer(child, h.root, paused.timer_id);
  }
});

test("acceptance 17: a resumed checkpoint (resumed_at set) only yields a \"resuming\" hint without resume instructions", async () => {
  const realNow = Date.now();
  // 断点已被接手:on_wake 时额度充足,断点顶层记下 resumed_at
  const taken = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const takenPaused = await before(taken);
  taken.state.nowMs = realNow;
  taken.state.resetMs = realNow + 4 * HOUR;
  taken.state.used = 5;
  assert.equal((await wake(taken, takenPaused.timer_id)).decision, "resume");
  for (const [script] of HOOKS) {
    const context = contextOf(runHook(script, taken.root, "UserPromptSubmit"));
    assert.match(context, /REQ-17（子步骤 coder#1）正在续跑，请勿手动续跑。/, script);
    assert.doesNotMatch(context, /mode=on_wake|尚未续跑/, `${script} must not hand out resume instructions`);
  }
  // 续跑过之后(顶层 resumed_at 有值)无论过多久都只提示「正在续跑」,不给续跑指令
  const laterHint = quotaResumeHint(taken.root, { now: () => new Date(realNow + 31 * MINUTE) });
  assert.match(laterHint, /正在续跑，请勿手动续跑。/);
  assert.doesNotMatch(laterHint, /mode=on_wake|尚未续跑/);
  // 终态工单不提示
  const terminal = harness({ used: 93, nowMs: realNow - 6 * HOUR, resetMs: realNow - HOUR });
  await before(terminal);
  setItemStatus(terminal.root, "abandoned");
  assert.equal(runHook("quota-prompt.mjs", terminal.root, "UserPromptSubmit").stdout, "");
});

test("quota resume (BUG-20): hands-off hints render times in Beijing time and never emit UTC ISO strings", async () => {
  // formatBeijing 从工具模块搬到 store 并导出:2026-12-02T20:46:32.000Z 是北京时间
  // 次日 04:46(跨日 + 8 小时,最容易读错的一组)
  assert.equal(formatBeijing(1796244392000), "2026-12-03 04:46:32 +08:00");

  const realNow = Date.now();
  // 额度暂停 → 派发进行中:同一个存活定时器,两条在役提示各带一个到点时刻
  const h = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const paused = await before(h);
  const child = liveTimer(h.root, paused.timer_id);
  try {
    const pausedHint = quotaResumeHint(h.root, { now: () => new Date(realNow) });
    h.state.used = 40;
    const armed = await before(h, { timer: paused.timer_id });
    assert.equal(armed.timer_action, "reuse");
    const inFlightHint = quotaResumeHint(h.root, { now: () => new Date(realNow) });
    // 展示的是定时器的到点时刻(重置时刻 + 缺省 2 分钟宽限),不是重置时刻本身
    const dueMs = armed.due_epoch_s * 1000;
    assert.equal(armed.due_epoch_s, Math.floor((realNow + 2 * HOUR) / 1000) + 2 * 60);
    assertBeijingTimes("额度暂停", pausedHint, 1);
    assertBeijingTimes("派发进行中", inFlightHint, 1);
    for (const [label, hint] of [["额度暂停", pausedHint], ["派发进行中", inFlightHint]]) {
      assert.ok(hint.includes(beijingOf(dueMs)), `${label}: 提示里必须是定时器的到点时刻`);
    }
  } finally {
    await killTimer(child, h.root, paused.timer_id);
  }

  // 已续跑的提示不带时刻,同样不得出现 UTC ISO
  const taken = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const takenPaused = await before(taken);
  taken.state.resetMs = realNow + 4 * HOUR;
  taken.state.used = 5;
  assert.equal((await wake(taken, takenPaused.timer_id)).decision, "resume");
  const resumedHint = quotaResumeHint(taken.root, { now: () => new Date(realNow) });
  assert.match(resumedHint, /正在续跑，请勿手动续跑。/);
  assertBeijingTimes("已续跑", resumedHint, 0);
});

test("quota resume (BUG-20): state wins over in_flight — a re-paused checkpoint still reads as timer-taken-over", async () => {
  const realNow = Date.now();
  // 派发进行中 → 到点唤醒时额度仍不足:on_wake 写回的 paused 沿用原 dispatch 块,
  // in_flight 标记留着;但 state=paused、额度不足才是它当下的事实,分流时 paused 优先
  const h = harness({ used: 40, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  const armed = await before(h);
  const wakeAt = realNow + 2 * HOUR + 3 * MINUTE;
  h.state.used = 93;
  h.state.resetMs = realNow + 4 * HOUR;
  h.state.nowMs = wakeAt;
  const again = await wake(h, armed.timer_id);
  assert.equal(again.decision, "pause");
  const stored = readCheckpoint(h.root, "REQ-17");
  assert.equal(stored.state, "paused");
  assert.equal(stored.dispatch.in_flight, true, "on_wake 重新暂停时保留原 in_flight 标记");
  assert.equal(stored.resumed_at, null);
  // 窗口已换,重新暂停上的是新定时器:提示里点名的必须是断点当前的这一个
  const child = liveTimer(h.root, stored.timer.id);
  try {
    const hint = quotaResumeHint(h.root, { now: () => new Date(wakeAt) });
    assert.match(hint, new RegExp(`已由定时器接手（timer_id ${stored.timer.id}），将于 .+ 自动续跑，请勿手动续跑。`));
    assert.doesNotMatch(hint, /派发进行中|请勿重复派发/);
    assert.doesNotMatch(hint, /mode=on_wake|尚未续跑/);
  } finally {
    await killTimer(child, h.root, stored.timer.id);
  }
});

test("quota resume: enabled=false silences both hooks — the same switch as the tool", async () => {
  const realNow = Date.now();
  const h = harness({ used: 93, nowMs: realNow, resetMs: realNow + 2 * HOUR });
  await before(h);
  const configFile = path.join(h.root, ".hulane", "quota-resume", "config.json");
  for (const enabled of [true, false]) {
    fs.writeFileSync(configFile, JSON.stringify({ enabled }));
    const prompt = runHook("quota-prompt.mjs", h.root, "UserPromptSubmit");
    const session = contextOf(runHook("context.mjs", h.root, "SessionStart"));
    assert.equal(prompt.status, 0);
    assert.equal(quotaResumeHint(h.root, { now: () => new Date(realNow) }) !== null, enabled);
    if (enabled) {
      assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /尚未续跑/);
      assert.match(session, /额度续跑/);
    } else {
      assert.equal(prompt.stdout, "");
      assert.doesNotMatch(session, /额度续跑|hulane_quota_resume/);
      assert.match(session, /Active Work Items: REQ-17:doing@r\d+\. Hydrate GitHub before resuming one\.$/);
    }
  }
  // 配置损坏时回默认值(启用),提示照常
  fs.writeFileSync(configFile, "{not json");
  assert.match(quotaResumeHint(h.root, { now: () => new Date(realNow) }), /尚未续跑/);
});

test("acceptance 19: a hook that fails while reading checkpoints exits 0 and never blocks", () => {
  const root = managedRepository();
  const dir = path.join(root, ".hulane", "quota-resume", "checkpoints");
  fs.mkdirSync(dir, { recursive: true });
  let permissionDenied = false;
  try {
    // 让读断点目录抛异常(非 root 环境下生效)
    fs.chmodSync(dir, 0o000);
    try {
      fs.readdirSync(dir);
    } catch (error) {
      permissionDenied = error.code === "EACCES";
    }
    for (const [script, event] of HOOKS) {
      const result = runHook(script, root, event);
      assert.equal(result.status, 0, script);
      assert.doesNotMatch(result.stdout, /decision|block/i, script);
      if (script === "context.mjs") assert.match(contextOf(result), /Active Work Items/);
    }
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  // 确认异常路径确实被触发(root 下 chmod 不生效,只能退化为「无断点」路径)
  assert.ok(permissionDenied || process.getuid?.() === 0, "the checkpoint directory read must throw");

  // stdin 不是合法 JSON 同样静默放行
  const broken = spawnSync(process.execPath, [path.join(hooks, "quota-prompt.mjs")], { cwd: root, input: "not json", encoding: "utf8" });
  assert.equal(broken.status, 0);
  assert.equal(broken.stdout, "");
});

// ── 结构、路由、异常路径 ────────────────────────────────────────────────────

test("hooks.json wires UserPromptSubmit to quota-prompt.mjs without a matcher", () => {
  const config = JSON.parse(fs.readFileSync(path.join(hooks, "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(config.hooks).sort(), ["PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
  const submit = config.hooks.UserPromptSubmit;
  assert.equal(submit.length, 1);
  assert.equal(submit[0].matcher, undefined);
  assert.deepEqual(submit[0].hooks, [{ type: "process", command: "node", args: ["${ZCODE_PLUGIN_ROOT}/hooks/quota-prompt.mjs"], timeoutMs: 5000 }]);
  // SessionStart 复用现有条目,不加进程
  assert.deepEqual(config.hooks.SessionStart[0].hooks.map((hook) => hook.args[0]), ["${ZCODE_PLUGIN_ROOT}/hooks/context.mjs"]);
});

test("quota resume is routed as the only promise-returning MCP tool and validates its input", async () => {
  const tool = TOOL_DEFINITIONS.find((entry) => entry.name === "hulane_quota_resume");
  assert.ok(tool, "hulane_quota_resume must exist in the catalog");
  const valid = { id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL, timer: STRANGER };
  assert.deepEqual(validateInput(tool.inputSchema, valid), []);
  for (const bad of [
    { mode: "resume" },
    { timer: "nothex" },
    { timer: "0123456789abcde" },
    { step: 'coder"$(reboot)"' },
    { step: "coder;rm -rf" },
    { id: "REQ-0" },
    { id: "../REQ-17" },
    { extra: true },
  ]) {
    assert.ok(validateInput(tool.inputSchema, { ...valid, ...bad }).length > 0, JSON.stringify(bad));
  }
  // validate.mjs 不支持 maxLength,输入 schema 里不能出现
  assert.equal(JSON.stringify(tool.inputSchema).includes("maxLength"), false);

  const root = managedRepository();
  const routed = callTool("hulane_quota_resume", { id: "REQ-17", mode: "before_dispatch", step: "coder#1" }, { cwd: root });
  assert.equal(routed instanceof Promise, true);
  assert.equal((await routed).enabled, false);
  assert.equal(callTool("hulane_validate", {}, { cwd: root }) instanceof Promise, false);
  // 依赖可经 context.quotaResume 注入;before_dispatch 必须带一个纯文本的 step
  const h = harness();
  const { sessionId, ...injectable } = h.deps;
  const injected = await callTool("hulane_quota_resume", { id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL }, {
    cwd: h.root, sessionId: "session-abc", quotaResume: injectable,
  });
  assert.equal(injected.decision, "proceed");
  assert.equal(injected.timer_action, "arm");
  assert.equal(checkpointOf(h.root).session_hint, "session-abc");
  await assert.rejects(quotaResume({ id: "REQ-17", mode: "before_dispatch" }, { root }), /plain step name/);
  await assert.rejects(quotaResume({ id: "REQ-17", mode: "before_dispatch", step: "coder$(reboot)" }, { root }), /plain step name/);
});

test("quota resume (BUG-19): only on_wake rejects a missing timer — dispatch_done books without one — before the key is read or the API is called", async () => {
  // before_dispatch 首次上定时器允许不带 timer
  const h = harness();
  await before(h);
  const snapshot = fs.readFileSync(checkpointFile(h.root), "utf8");
  const originalRead = fs.readFileSync;
  let configReads = 0;
  fs.readFileSync = function patchedReadFileSync(file, ...rest) {
    if (String(file) === h.configFile) configReads += 1;
    return originalRead.call(fs, file, ...rest);
  };
  try {
    // 仅 on_wake 缺 timer 报错;dispatch_done 缺 timer 照常记账(记账不验凭证)
    await assert.rejects(h.run({ id: "REQ-17", mode: "on_wake", session_model: MODEL }), (error) => {
      assert.equal(error.message, "on_wake requires the timer id issued by before_dispatch or on_wake");
      return true;
    });
    const done = await h.run({ id: "REQ-17", mode: "dispatch_done", session_model: MODEL });
    assert.equal(done.decision, "proceed");
    assert.equal(checkpointOf(h.root).state, "idle");
    assert.equal(checkpointOf(h.root).dispatch.in_flight, false);
    // 没有断点的工单,on_wake 同样必须带 timer
    await assert.rejects(harness().run({ id: "REQ-17", mode: "on_wake", session_model: MODEL }), /on_wake requires the timer id/);
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.equal(configReads, 0, "the key file must not be read");
  assert.equal(h.fetchCalls.length, 1, "the API must not be called");
  assert.notEqual(fs.readFileSync(checkpointFile(h.root), "utf8"), snapshot);

  // 唯一例外:断点存在但本身没有定时器(定时器命令生成不了的那条降级路径),没有可出示
  // 的 id——钩子对这类断点的续跑提示里本来就没有 timer 可带
  const bare = harness();
  const quiet = relocate(bare, "git", "tag", "repo");
  bare.state.used = 93;
  assert.equal((await quiet.run({})).decision, "pause");
  assert.equal(checkpointOf(quiet.root).timer, null);
  bare.state.nowMs = AT_RESET;
  bare.state.resetMs = AT_RESET + 5 * HOUR;
  bare.state.used = 5;
  const resumed = await quiet.run({ mode: "on_wake" });
  assert.equal(resumed.decision, "resume");
  assert.equal(bare.fetchCalls.length, 2);
});

test("quota resume: the timer command really runs under sh — it records its own pid, waits, then prints the payload", async (t) => {
  if (spawnSync("sh", ["-c", "exit 0"]).error) {
    t.skip("sh is not available on this machine, so the timer command cannot be executed here");
    return;
  }
  const h = harness();
  const result = await before(h);
  // 只把等待秒数改成 2:写 pid、until 循环、输出 payload 都按生成的原样执行。
  // 循环步长仍是 sleep 10,所以这条用例约 10 秒
  const command = result.timer_command.replace(/target=\$\(\(start\+\d+\)\)/, "target=$((start+2))");
  assert.notEqual(command, result.timer_command);
  const startedAt = Date.now();
  const run = spawnSync("sh", ["-c", command], { encoding: "utf8" });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${payloadOf(result.timer_command)}\n`);
  const pidFile = pidFileOf(result.timer_command);
  assert.equal(fs.existsSync(pidFile), true);
  // $$ 就是执行这条命令的 shell 自己:pid 文件里记的正是 spawnSync 起的那个 sh
  assert.equal(fs.readFileSync(pidFile, "utf8").trim(), String(run.pid));
  assert.ok(Date.now() - startedAt >= 2000, "the command waited for its target time");
  // 进程已退出:这个 pid 不再存活(定时器到点即退出,靠输出唤醒会话)
  assert.equal(isTimerAlive(h.root, result.timer_id), false);
});

// ── BUG-25:工单终态后断点收口、定时器提前自杀 ─────────────────────────────

// waiting_close → done 需要的完整交付证据:done 校验按全量不变量验,缺一项就抛错
const SHA40 = "a".repeat(40);
const doneEvidencePatch = {
  human_approval: "approved",
  tester_result: "passed",
  reviewer_result: "approved",
  pr_checks: "passed",
  pr_head_sha: SHA40,
  pr_check_name: "ci",
  pr_check_run_url: "https://github.com/acme/demo/runs/1",
  merge_guard_mode: "control_plane_verified",
  required_checks_enforced: false,
  merged_sha: SHA40,
  spec_sync_required: false,
};

test("BUG-25: the issue_closed transition to done closes the item's checkpoint with the on_wake terminal shape", async () => {
  const h = harness({ status: "waiting_close", itemPatch: doneEvidencePatch });
  const armed = await before(h);
  assert.equal(checkpointOf(h.root).state, "armed");
  const result = callTool("hulane_transition", {
    id: "REQ-17", event: "issue_closed", actor: "orchestrator", evidence: "release verified; issue closed", sync: false,
  }, { cwd: h.root });
  // 状态机照常走到 done,断点顺手收口为 closed
  assert.equal(result.item.status, "done");
  const stored = checkpointOf(h.root);
  // 形状与 on_wake 终态分支一致:state=closed、in_flight=false、ended_at 有值
  assert.equal(stored.state, "closed");
  assert.equal(stored.dispatch.in_flight, false);
  assert.ok(typeof stored.dispatch.ended_at === "string" && !Number.isNaN(Date.parse(stored.dispatch.ended_at)), "ended_at is a timestamp");
  assert.ok(typeof stored.updated_at === "string" && !Number.isNaN(Date.parse(stored.updated_at)), "updated_at is a timestamp");
  // 其余字段原样保留:定时器、子步骤、重置时刻、派发起点都不丢
  assert.deepEqual(stored.timer, { id: armed.timer_id, due_epoch_s: armed.due_epoch_s, armed_at: NOW_ISO });
  assert.equal(stored.dispatch.step, "coder#1");
  assert.equal(stored.dispatch.started_at, NOW_ISO);
  assert.equal(stored.next_reset_ms, RESET_MS);
  // 审计留痕:checkpoint_written,purpose=transition,键形与三个 mode 的写断点记录相同
  const closeLine = auditOf(h.root).find((line) => line.purpose === "transition");
  assert.ok(closeLine, "a transition-purpose audit line exists");
  const { at, ...line } = closeLine;
  assert.ok(typeof at === "string");
  assert.deepEqual(line, { event: "checkpoint_written", item: "REQ-17", purpose: "transition", state: "closed", step: "coder#1" });
});

test("BUG-25: the abandon transition closes the checkpoint and a later issue_closed self-loop stays silent", async () => {
  const h = harness({ used: 93 });
  const paused = await before(h);
  assert.equal(checkpointOf(h.root).state, "paused");
  const result = callTool("hulane_transition", {
    id: "REQ-17", event: "abandon", actor: "human:qa", evidence: "no longer needed", sync: false,
  }, { cwd: h.root });
  assert.equal(result.item.status, "abandoned");
  const closed = checkpointOf(h.root);
  assert.equal(closed.state, "closed");
  assert.equal(closed.dispatch.in_flight, false);
  assert.ok(closed.dispatch.ended_at, "closed checkpoint records ended_at");
  assert.deepEqual(closed.timer, { id: paused.timer_id, due_epoch_s: paused.due_epoch_s, armed_at: NOW_ISO });
  // abandoned 上的 issue_closed 自环:断点已 closed → 幂等空操作,字节不动、审计不加行
  const snapshot = fs.readFileSync(checkpointFile(h.root), "utf8");
  const auditsBefore = auditOf(h.root).length;
  const selfLoop = callTool("hulane_transition", {
    id: "REQ-17", event: "issue_closed", actor: "orchestrator", evidence: "closed as not planned", sync: false,
  }, { cwd: h.root });
  assert.equal(selfLoop.item.status, "abandoned");
  assert.equal(fs.readFileSync(checkpointFile(h.root), "utf8"), snapshot, "an already-closed checkpoint is not rewritten");
  assert.equal(auditOf(h.root).length, auditsBefore, "no extra audit line for an already-closed checkpoint");
});

test("BUG-25: a non-terminal transition never touches the checkpoint", async () => {
  const h = harness({ status: "testing" });
  await before(h);
  const snapshot = fs.readFileSync(checkpointFile(h.root), "utf8");
  const auditsBefore = auditOf(h.root).length;
  const result = callTool("hulane_transition", {
    id: "REQ-17", event: "tests_passed", actor: "orchestrator", evidence: "all green", sync: false,
  }, { cwd: h.root });
  assert.equal(result.item.status, "review");
  assert.equal(fs.readFileSync(checkpointFile(h.root), "utf8"), snapshot, "the checkpoint is byte-identical after a non-terminal transition");
  assert.equal(auditOf(h.root).length, auditsBefore, "no closure audit line after a non-terminal transition");
});

test("BUG-25: a terminal transition without a checkpoint file completes silently", () => {
  const root = managedRepository("waiting_close", doneEvidencePatch);
  const result = callTool("hulane_transition", {
    id: "REQ-17", event: "issue_closed", actor: "orchestrator", evidence: "issue closed", sync: false,
  }, { cwd: root });
  // 状态机照常完成转换;没有断点就静默跳过,连审计文件都不建
  assert.equal(result.item.status, "done");
  assert.equal(fs.existsSync(checkpointFile(root)), false);
  assert.equal(fs.existsSync(path.join(root, ".hulane", "quota-resume", "audit.jsonl")), false);
});

test("BUG-25: a corrupt checkpoint file degrades to an audit event and the transition still completes", () => {
  const root = managedRepository("waiting_close", doneEvidencePatch);
  fs.mkdirSync(path.dirname(checkpointFile(root)), { recursive: true });
  fs.writeFileSync(checkpointFile(root), "糟糕的 JSON {{{");
  const result = callTool("hulane_transition", {
    id: "REQ-17", event: "issue_closed", actor: "orchestrator", evidence: "issue closed", sync: false,
  }, { cwd: root });
  // 无抛错、状态机照常到 done
  assert.equal(result.item.status, "done");
  // 收口失败降级为审计事件,损坏文件原样保留
  const line = auditOf(root).at(-1);
  assert.equal(line.event, "checkpoint_close_failed");
  assert.equal(line.item, "REQ-17");
  assert.equal(line.purpose, "transition");
  assert.match(line.error, /not valid JSON/);
  assert.equal(fs.readFileSync(checkpointFile(root), "utf8"), "糟糕的 JSON {{{", "the corrupt file is left untouched");
  assert.equal(auditOf(root).some((entry) => entry.event === "checkpoint_written" && entry.purpose === "transition"), false);
});

test("BUG-25: closeTerminalCheckpoint honors injected time, is idempotent, silent for a missing file, and loud for corrupt JSON", () => {
  // 成功路径:注入 now,ended_at / updated_at 与审计 at 用同一时刻
  const root = managedRepository("doing");
  fs.mkdirSync(path.dirname(checkpointFile(root)), { recursive: true });
  fs.writeFileSync(checkpointFile(root), JSON.stringify({
    schema_version: 1, item: "REQ-17", state: "paused", session_model: MODEL,
    dispatch: { step: "coder#1", in_flight: false, started_at: null, ended_at: null },
    item_status_at_arm: "doing", next_reset_ms: RESET_MS,
    timer: { id: STRANGER, due_epoch_s: RESET_MS / 1000 + 120, armed_at: NOW_ISO },
    resumed_at: null, session_hint: "s", updated_at: NOW_ISO,
  }));
  const closeAt = new Date(NOW_MS + 5 * MINUTE);
  const outcome = closeTerminalCheckpoint(root, "REQ-17", { now: () => closeAt });
  assert.equal(outcome.closed, true);
  const stored = checkpointOf(root);
  assert.equal(stored.dispatch.ended_at, closeAt.toISOString());
  assert.equal(stored.updated_at, closeAt.toISOString());
  // 幂等:已 closed 再收口是空操作
  const snapshot = fs.readFileSync(checkpointFile(root), "utf8");
  const auditsBefore = auditOf(root).length;
  const again = closeTerminalCheckpoint(root, "REQ-17", { now: () => closeAt });
  assert.equal(again.closed, false);
  assert.equal(again.reason, "already_closed");
  assert.equal(fs.readFileSync(checkpointFile(root), "utf8"), snapshot);
  assert.equal(auditOf(root).length, auditsBefore);
  // 缺失:静默跳过,不建目录、不留审计
  const bare = managedRepository("doing");
  const missing = closeTerminalCheckpoint(bare, "REQ-17");
  assert.equal(missing.closed, false);
  assert.equal(missing.reason, "missing");
  assert.equal(fs.existsSync(path.join(bare, ".hulane", "quota-resume", "audit.jsonl")), false);
  // 损坏 JSON:留 checkpoint_close_failed 审计,文件不动,绝不抛错
  const corrupt = managedRepository("doing");
  fs.mkdirSync(path.dirname(checkpointFile(corrupt)), { recursive: true });
  fs.writeFileSync(checkpointFile(corrupt), "{{{");
  const degraded = closeTerminalCheckpoint(corrupt, "REQ-17");
  assert.equal(degraded.closed, false);
  assert.equal(degraded.reason, "degraded");
  const line = auditOf(corrupt).at(-1);
  assert.equal(line.event, "checkpoint_close_failed");
  assert.equal(line.item, "REQ-17");
  assert.match(line.error, /not valid JSON/);
  assert.equal(fs.readFileSync(checkpointFile(corrupt), "utf8"), "{{{");
});

test("BUG-25: the armed timer really kills itself early once the checkpoint is closed, without printing the payload", async (t) => {
  if (spawnSync("sh", ["-c", "exit 0"]).error) {
    t.skip("sh is not available on this machine, so the timer command cannot be executed here");
    return;
  }
  // 轮询子进程退出必须让出事件循环:exitCode 由 libuv 的 SIGCHLD 回调刷新,主线程
  // 被 sleepSync 占住时永远不刷新(现有 liveTimer/killTimer 轮询的是直接系统调用,
  // 才可以用 sleepSync)。这里一律 await 让出,再用短超时兜底防挂死
  const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const exited = (child) => !(child.exitCode === null && child.signalCode === null);

  const h = harness();
  const armed = await before(h);
  // 等待秒数改成 12:保证定时器至少完整跑过一轮 grep → sleep 10 → 再 grep 的循环
  const command = armed.timer_command.replace(/target=\$\(\(start\+\d+\)\)/, "target=$((start+12))");
  const startedAt = Date.now();
  const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  // 运行 1 秒后把断点收口为 closed(直接走 ① 的收口函数,顺带自证形状)
  await waitMs(1000);
  const outcome = closeTerminalCheckpoint(h.root, "REQ-17");
  assert.equal(outcome.closed, true);
  // 下一轮 grep 命中 closed:远早于 target(12 秒)就退出,且不输出唤醒 payload
  const deadline = Date.now() + 15000;
  while (!exited(child) && Date.now() < deadline) await waitMs(100);
  assert.ok(exited(child), "the timer exited before its target time");
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 11800, `the timer exited early (after ${elapsed}ms; target was 12s)`);
  assert.equal(stdout, "", "no wake payload is printed once the checkpoint is closed");
  assert.equal(isTimerAlive(h.root, armed.timer_id), false);
  // 收口在先、启动在后:第一轮 grep 就命中,立即退出
  const second = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
  let secondStdout = "";
  second.stdout.on("data", (chunk) => { secondStdout += chunk; });
  const secondStart = Date.now();
  const secondDeadline = secondStart + 5000;
  while (!exited(second) && Date.now() < secondDeadline) await waitMs(50);
  assert.ok(exited(second), "a timer started after closure exits on its first check");
  assert.ok(Date.now() - secondStart < 2500, `the pre-closed timer exits immediately (after ${Date.now() - secondStart}ms)`);
  assert.equal(secondStdout, "");
});

test("the MCP server awaits the quota resume tool", () => {
  const root = managedRepository();
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hulane_quota_resume", arguments: { id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: KIMI } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hulane_quota_resume", arguments: { id: "REQ-17", mode: "resume" } } },
  ];
  const result = spawnSync(process.execPath, [server], { cwd: root, input: `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const tools = responses.find((response) => response.id === 1).result.tools;
  assert.equal(tools.length, 17);
  assert.equal(tools.filter((entry) => entry.name === "hulane_quota_resume").length, 1);
  const call = responses.find((response) => response.id === 2).result;
  assert.equal(call.isError, undefined);
  assert.equal(call.structuredContent.enabled, false);
  assert.equal(call.structuredContent.decision, "proceed");
  assert.equal(responses.find((response) => response.id === 3).error.code, -32602);
});

test("quota resume: the MCP server records the ZCode session id as the checkpoint's session_hint when the env var is set", () => {
  // 不联网的路径:沙箱 HOME 下没有 ZCode 配置(密钥缺失)→ 回退到当天日志里最近一条 1308
  // 记录拿到重置时刻 → 暂停并写断点。server 进程用默认路径(HOME 已指向沙箱)
  const realNow = Date.now();
  const pad = (value) => String(value).padStart(2, "0");
  const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const beijing = new Date(realNow + 10 * HOUR);
  const resetText = `${beijing.getUTCFullYear()}-${pad(beijing.getUTCMonth() + 1)}-${pad(beijing.getUTCDate())} `
    + `${pad(beijing.getUTCHours())}:${pad(beijing.getUTCMinutes())}:${pad(beijing.getUTCSeconds())}`;
  const logDir = path.join(os.homedir(), ".zcode", "cli", "log");
  fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(path.join(logDir, `zcode-${localDate(new Date(realNow))}.jsonl`), `${JSON.stringify({
    timestamp: new Date(realNow).toISOString(), level: "error", event: "model.request.failed",
    context: { statusMessage: `[1308][已达到 5 小时的使用上限。您的限额将在 ${resetText} 重置。]` },
  })}\n`);

  // 每个用例各用一个新仓库,互不串写断点(BUG-19 去锁后同仓连调也不会互拒,仅隔离)
  const call = (env, root) => {
    // 运行测试的环境里可能本来就带着会话变量:先摘掉再按用例补回
    const base = { ...process.env };
    delete base.ZCODE_SESSION_ID;
    delete base.CLAUDE_SESSION_ID;
    const result = spawnSync(process.execPath, [server], {
      cwd: root,
      env: { ...base, ...env },
      input: `${JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "hulane_quota_resume", arguments: { id: "REQ-17", mode: "before_dispatch", step: "coder#1", session_model: MODEL } },
      })}\n`,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).result.structuredContent;
  };
  for (const [env, hint] of [
    [{ ZCODE_SESSION_ID: "session-env-1" }, "session-env-1"],
    [{ CLAUDE_SESSION_ID: "session-claude-1" }, "session-claude-1"],
    [{}, "unknown"],
  ]) {
    const root = managedRepository();
    assert.equal(call(env, root).decision, "pause");
    assert.equal(checkpointOf(root).session_hint, hint);
  }
});

test("quota resume: an internal failure before dispatch degrades to proceed without leaking the key", async () => {
  const h = harness();
  // 把 checkpoints 位置占成文件,断点写不进去
  fs.mkdirSync(path.join(h.root, ".hulane", "quota-resume"), { recursive: true });
  fs.writeFileSync(path.join(h.root, ".hulane", "quota-resume", "checkpoints"), "not a directory");
  const result = await before(h);
  assert.equal(result.decision, "proceed");
  assert.equal(result.degraded, "internal_error");
  assert.equal(result.timer_command, null);
  assert.equal(result.checkpoint, null);
  assert.equal(typeof result.error, "string");
  assertNoSecret(JSON.stringify(result), result.error);
});

test("acceptance 3 (failure path): once the key was read, every exit carries the notice and never the key", async () => {
  // ① before_dispatch:密钥已读、额度已查之后才失败(timers 位置被占成文件)→ 降级结果照常带提示
  const h = harness();
  fs.mkdirSync(path.join(h.root, ".hulane", "quota-resume"), { recursive: true });
  fs.writeFileSync(path.join(h.root, ".hulane", "quota-resume", "timers"), "not a directory");
  const degraded = await before(h);
  assert.equal(degraded.decision, "proceed");
  assert.equal(degraded.degraded, "internal_error");
  assert.equal(h.fetchCalls.length, 1, "the key was read and the API was called before the failure");
  assert.equal(Object.keys(degraded)[0], "notice");
  assert.match(degraded.notice, /读取了 BigModel coding plan 的密钥/);
  assert.equal(degraded.timer_command, null);
  assert.equal(fs.existsSync(checkpointFile(h.root)), false);
  assertNoSecret(JSON.stringify(degraded), fs.readFileSync(degraded.audit_path, "utf8"));

  // ② on_wake:续跑分支写断点失败 → 抛出的错误信息以同一句提示开头,且不含密钥
  const w = harness();
  const armed = await before(w);
  w.state.nowMs = AT_RESET;
  const restoreWake = patchCheckpointRename(new Error(`EACCES: permission denied, rename '${SECRET}'`));
  try {
    await assert.rejects(wake(w, armed.timer_id), (error) => {
      assert.ok(error.message.startsWith(armed.notice), "the thrown message starts with the key-read notice");
      assert.match(error.message, /permission denied/);
      assertNoSecret(error.message);
      return true;
    });
  } finally {
    restoreWake();
  }
  // 失败的这一次没有改写断点
  assert.equal(checkpointOf(w.root).resumed_at, null);
  assert.equal(w.fetchCalls.length, 2);

  // ③ 读密钥之前就失败:没有提示可带,错误信息原样以原因开头
  const early = harness();
  const earlyArmed = await before(early);
  fs.writeFileSync(path.join(early.root, ".hulane", "state.json"), "{broken");
  await assert.rejects(wake(early, earlyArmed.timer_id), (error) => {
    assert.match(error.message, /^hulane state store failed to load/);
    return true;
  });

  // ④ dispatch_done 只是派发后的记账:写断点失败也不抛错,降级返回;它不读密钥,所以没有提示
  const d = harness();
  const dArmed = await before(d);
  const restoreDone = patchCheckpointRename(new Error("EACCES: permission denied, rename 'REQ-17.json'"));
  try {
    const done = await d.run({ id: "REQ-17", mode: "dispatch_done", timer: dArmed.timer_id });
    assert.equal(done.decision, "proceed");
    assert.equal(done.degraded, "internal_error");
    assert.equal(done.notice, null);
    assert.match(done.error, /permission denied/);
    assert.equal(d.fetchCalls.length, 1, "dispatch_done reads no key");
  } finally {
    restoreDone();
  }
  assert.equal(checkpointOf(d.root).dispatch.in_flight, true, "the failed bookkeeping left the in-flight flag on");

  // ⑤ 真实的只读断点目录(root 下 chmod 不生效,这一段只能跳过)
  const r = harness();
  const rArmed = await before(r);
  r.state.nowMs = AT_RESET;
  const dir = path.join(r.root, ".hulane", "quota-resume", "checkpoints");
  const probe = path.join(dir, ".probe");
  fs.chmodSync(dir, 0o500);
  let blocked = false;
  try {
    try {
      fs.writeFileSync(probe, "");
    } catch {
      blocked = true;
    }
    if (blocked) {
      await assert.rejects(wake(r, rArmed.timer_id), (error) => {
        assert.ok(error.message.startsWith(rArmed.notice));
        assert.match(error.message, /EACCES|permission denied/);
        return true;
      });
    }
  } finally {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(probe, { force: true });
  }
  assert.ok(blocked || process.getuid?.() === 0, "the read-only checkpoint directory must block writes (root excepted)");
});

test("quota resume: on_wake surfaces an unreadable state store as a thrown, key-free error", async () => {
  const h = harness();
  const armed = await before(h);
  fs.writeFileSync(path.join(h.root, ".hulane", "state.json"), "{broken");
  await assert.rejects(wake(h, armed.timer_id), (error) => {
    assert.match(error.message, /state store failed to load/);
    assertNoSecret(error.message);
    return true;
  });
});

test("quota resume keeps the legacy control directory for repositories initialized before the rename", async () => {
  const h = harness();
  const legacy = path.join(h.root, ".cmdb-dev");
  fs.mkdirSync(legacy);
  fs.renameSync(path.join(h.root, ".hulane", "state.json"), path.join(legacy, "state.json"));
  fs.rmSync(path.join(h.root, ".hulane"), { recursive: true, force: true });
  const result = await before(h);
  assert.equal(result.decision, "proceed");
  assert.equal(result.checkpoint.path, path.join(legacy, "quota-resume", "checkpoints", "REQ-17.json"));
  assert.equal(result.audit_path, path.join(legacy, "quota-resume", "audit.jsonl"));
});
