// REQ-29:等待态统一看护——定时器死亡 / CI 守望挂起 / 派发悬死三类卡死的检测与自愈
//
// 进程内保险(与 quota-resume.test.mjs 同纪律):
//   ① globalThis.fetch 换成直接抛错的函数——看护全程不联网,漏注入立即暴露;
//   ② HOME 指到临时目录——spawn 薄 CLI 时不读真实配置。
// 每条用例建临时控制根(git init + state.json + 可选断点/配置),不读真实仓库、
// 不联网;gh 探测一律用注入 probe(单元)或 HULANE_WATCHDOG_GH_BIN 假二进制(集成)。

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { TOOL_DEFINITIONS, callTool } from "../hulane/mcp/tools.mjs";
import { validateInput } from "../hulane/mcp/validate.mjs";
import {
  WATCHDOG_DEFAULT_CONFIG,
  readCheckpoint,
  readConfig,
  timerPidPath,
  writeCheckpoint,
} from "../hulane/scripts/lib/quota-resume-store.mjs";
import {
  WATCHDOG_KINDS,
  WATCHDOG_REASONS,
  evaluateWatchdogConditions,
  isWatchdogAlive,
  planWatchdog,
  probeCiRun,
  readWatchdogDescriptor,
  runWatchdog,
  watchdogDescriptorPath,
  watchdogMarker,
  writeWatchdogDescriptor,
} from "../hulane/scripts/lib/watchdog.mjs";
import { createWorkItem } from "../hulane/scripts/lib/state-machine.mjs";
import { writeStore } from "../hulane/scripts/lib/state-store.mjs";
import { evaluateDisciplineBash } from "../hulane/scripts/lib/discipline.mjs";
import { evaluateCommand } from "../hulane/hooks/guard.mjs";
import { assertTempDirsRemoved, cleanupTempDirs, makeTempDir, recordedTempDirs } from "./helpers/temp-dir.mjs";

// BUG-22:本套件自建的临时目录一律经 makeTempDir 登记,套件跑完后按记录路径统一
// 删除,净增为 0;变异自查:去掉 cleanupTempDirs() 本钩子即红
after(() => {
  const dirs = recordedTempDirs();
  cleanupTempDirs();
  assertTempDirsRemoved(dirs);
});

const networkForbidden = () => {
  throw new Error("network access is forbidden in watchdog tests");
};
globalThis.fetch = networkForbidden;
const sandboxHome = makeTempDir("hulane-watchdog-home-");
process.env.HOME = sandboxHome;

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repositoryRoot, "hulane", "scripts", "hulane-watchdog.mjs");

const ITEM = "REQ-29";
const OTHER_ITEM = "BUG-29";
const TIMER_ID = "0011223344556677";
const WATCHDOG_ID = "aabbccddeeff0011";
const DEAD_PID = 4194304; // 远超 pid_max,几乎必不存在 → isTimerAlive/isWatchdogAlive 按死亡处理
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// 额度窗口重置时刻:北京时间 2026-12-13 20:42:22
const RESET_MS = Date.parse("2026-12-13T20:42:22+08:00");
// 默认「现在」:北京时间 2026-12-13 12:00,距重置 8 小时 42 分
const NOW_MS = Date.parse("2026-12-13T12:00:00+08:00");
const NOW_ISO = new Date(NOW_MS).toISOString();
const RESULT_KEYS = [
  "watchdog_action", "watchdog_id", "kind", "deadline_epoch_s", "watchdog_command",
  "run_in_background", "reason", "degraded",
];

// ── 夹具 ─────────────────────────────────────────────────────────────────────

function setItemStatus(root, status, patch = {}, item = ITEM) {
  const workItem = {
    ...createWorkItem({
      id: item,
      issue_number: 29,
      title: "Waiting-state watchdog",
      risk_level: "low",
      delivery_required: false,
      delivery_reason: "docs",
      skip_allowed: true,
    }),
    status,
    ...patch,
  };
  writeStore(root, {
    schema_version: 2, repository: "acme/demo", revision: 0,
    updated_at: new Date().toISOString(), items: { [workItem.id]: workItem },
  });
}

function checkpointFixture(overrides = {}) {
  return {
    schema_version: 1,
    item: ITEM,
    state: "paused",
    session_model: null,
    dispatch: { step: "coder#1", in_flight: false, started_at: null, ended_at: null },
    item_status_at_arm: "doing",
    next_reset_ms: RESET_MS,
    timer: { id: TIMER_ID, due_epoch_s: Math.floor(RESET_MS / 1000) + 120, armed_at: NOW_ISO },
    session_hint: "session-1",
    resumed_at: null,
    updated_at: NOW_ISO,
    ...overrides,
  };
}

function harness({ status = "doing", checkpoint = null, config = null, item = ITEM } = {}) {
  const root = makeTempDir("hulane-watchdog-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  setItemStatus(root, status, {}, item);
  if (checkpoint) writeCheckpoint(root, checkpoint);
  if (config) {
    const dir = path.join(root, ".hulane", "quota-resume");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
  }
  return { root };
}

const descriptorFile = (root) => watchdogDescriptorPath(root, ITEM);
const descriptorOf = (root) => JSON.parse(fs.readFileSync(descriptorFile(root), "utf8"));
const auditOf = (root) => fs.readFileSync(path.join(root, ".hulane", "quota-resume", "audit.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));
const storeFileOf = (root) => path.join(root, ".hulane", "state.json");

// 顶一个真实存活的进程(顶替定时器/看护探活)
function liveProcess() {
  const child = spawn("sh", ["-c", "exec sleep 30"], { stdio: "ignore" });
  return child;
}

// 写定时器 pid 文件(timers 目录由 planTimer 建仓,测试里自己建)
function writeTimerPid(root, id, pid) {
  const file = timerPidPath(root, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${pid}\n`);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function waitForExit(child, timeoutMs = 15000) {
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const [code, signal] = await once(child, "exit");
  clearTimeout(timer);
  return { code, signal };
}

function runCli(args, { env = {}, cwd } = {}) {
  return spawn(process.execPath, [cli, ...args], {
    cwd: cwd ?? repositoryRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function collectOutput(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const outcome = await waitForExit(child);
  return { ...outcome, stdout, stderr };
}

const plan = (root, extra = {}) => planWatchdog({
  root, pluginRoot: path.join(repositoryRoot, "hulane"),
  item: ITEM, now: () => new Date(NOW_MS), ...extra,
});

// ── 配置归一(验收 8)────────────────────────────────────────────────────────

test("acceptance 8: readConfig falls back to watchdog defaults key by key", () => {
  const bare = harness();
  const defaults = readConfig(bare.root);
  assert.deepEqual(defaults.watchdog, { ...WATCHDOG_DEFAULT_CONFIG });
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.threshold_pct, 10);
  assert.equal(defaults.grace_minutes, 2);

  const tuned = harness({ config: {
    enabled: true,
    threshold_pct: 5,
    grace_minutes: 3,
    watchdog: { enabled: false, dispatch_ttl_minutes: 30, ci_ttl_minutes: 90, ci_poll_seconds: 45, max_runtime_minutes: 180, quota_overdue_margin_minutes: 7 },
  } });
  const tunedConfig = readConfig(tuned.root);
  assert.deepEqual(tunedConfig.watchdog, { enabled: false, dispatch_ttl_minutes: 30, ci_ttl_minutes: 90, ci_poll_seconds: 45, max_runtime_minutes: 180, quota_overdue_margin_minutes: 7 });
  // 既有三键行为零变化
  assert.equal(tunedConfig.threshold_pct, 5);
  assert.equal(tunedConfig.grace_minutes, 3);

  const corrupt = harness({ config: "{not json" });
  assert.deepEqual(readConfig(corrupt.root).watchdog, { ...WATCHDOG_DEFAULT_CONFIG });

  const invalid = harness({ config: JSON.stringify({ watchdog: { enabled: "yes", dispatch_ttl_minutes: "45", ci_ttl_minutes: -3, ci_poll_seconds: 10, max_runtime_minutes: Number.NaN, quota_overdue_margin_minutes: null } }) });
  assert.deepEqual(readConfig(invalid.root).watchdog, { ...WATCHDOG_DEFAULT_CONFIG });

  const notObject = harness({ config: JSON.stringify({ watchdog: ["nope"] }) });
  assert.deepEqual(readConfig(notObject.root).watchdog, { ...WATCHDOG_DEFAULT_CONFIG });
});

// ── planWatchdog:kind 前置 / arm / reuse / extend(验收 1-8)──────────────

test("acceptance 1: planWatchdog arms a quota_pause watchdog on a paused, not-yet-resumed checkpoint", () => {
  const h = harness({ checkpoint: checkpointFixture() });
  const result = plan(h.root, { kind: "quota_pause" });
  assert.deepEqual(Object.keys(result), RESULT_KEYS);
  assert.equal(result.watchdog_action, "arm");
  assert.match(result.watchdog_id, /^[0-9a-f]{16}$/);
  assert.equal(result.kind, "quota_pause");
  assert.equal(result.deadline_epoch_s, null);
  assert.equal(result.run_in_background, true);
  assert.equal(result.degraded, null);
  // quota_pause 无截止:命令不带 --deadline;poll 固定 30
  assert.ok(result.watchdog_command.includes(`--item ${ITEM}`));
  assert.ok(result.watchdog_command.includes("--kind quota_pause"));
  assert.ok(result.watchdog_command.includes(`--id ${result.watchdog_id}`));
  assert.ok(!result.watchdog_command.includes("--deadline"));
  assert.ok(result.watchdog_command.includes("--poll-seconds 30"));
  assert.ok(result.watchdog_command.startsWith("node '"));
  assert.equal(result.watchdog_command.match(/--cwd '([^']+)'/)[1], h.root);
  assert.deepEqual(auditOf(h.root).filter((entry) => entry.event === "watchdog_armed").map((entry) => entry.action), ["arm"]);
});

test("planWatchdog quota_pause preconditions: resumed, idle, missing, or disabled checkpoints return none", () => {
  const resumed = harness({ checkpoint: checkpointFixture({ resumed_at: NOW_ISO }) });
  assert.equal(plan(resumed.root, { kind: "quota_pause" }).reason, "checkpoint_not_paused");
  const idle = harness({ checkpoint: checkpointFixture({ state: "idle" }) });
  assert.equal(plan(idle.root, { kind: "quota_pause" }).reason, "checkpoint_not_paused");
  const none = harness({});
  assert.equal(plan(none.root, { kind: "quota_pause" }).reason, "checkpoint_not_paused");
  const outerOff = harness({ checkpoint: checkpointFixture(), config: { enabled: false } });
  assert.equal(plan(outerOff.root, { kind: "quota_pause" }).reason, "disabled");
  const watchdogOff = harness({ checkpoint: checkpointFixture(), config: { watchdog: { enabled: false } } });
  const off = plan(watchdogOff.root, { kind: "quota_pause" });
  assert.equal(off.watchdog_action, "none");
  assert.equal(off.reason, "watchdog_disabled");
  assert.equal(off.watchdog_command, null);
  assert.equal(plan(harness().root, { kind: "unknown" }).reason, "unsupported_kind");
  assert.equal(plan(harness().root, { kind: "quota_pause", item: "../escape" }).reason, "invalid_item");
});

test("acceptance 4 (arm side): planWatchdog dispatch deadline is started_at + ttl; extend=true moves it to now + ttl", () => {
  const armed = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  const result = plan(armed.root, { kind: "dispatch" });
  assert.equal(result.watchdog_action, "arm");
  assert.equal(result.deadline_epoch_s, Math.floor((NOW_MS + WATCHDOG_DEFAULT_CONFIG.dispatch_ttl_minutes * 60000) / 1000));
  assert.ok(result.watchdog_command.includes(`--deadline ${result.deadline_epoch_s}`));
  assert.ok(result.watchdog_command.includes("--kind dispatch"));

  const later = NOW_MS + 10 * MINUTE;
  const extended = planWatchdog({
    root: armed.root, pluginRoot: path.join(repositoryRoot, "hulane"),
    item: ITEM, kind: "dispatch", extend: true, now: () => new Date(later),
  });
  assert.equal(extended.deadline_epoch_s, Math.floor((later + WATCHDOG_DEFAULT_CONFIG.dispatch_ttl_minutes * 60000) / 1000));

  const notInFlight = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: false, started_at: NOW_ISO, ended_at: NOW_ISO } }) });
  assert.equal(plan(notInFlight.root, { kind: "dispatch" }).reason, "checkpoint_not_dispatching");
  // paused 断点上残留的 in_flight 标记:state 不是 armed,前置即不满足
  const stale = harness({ checkpoint: checkpointFixture({ state: "paused", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  assert.equal(plan(stale.root, { kind: "dispatch" }).reason, "checkpoint_not_dispatching");
});

test("acceptance 5 (arm side): planWatchdog ci requires pr_checking/building plus a run id and arms at now + ci_ttl", () => {
  for (const status of ["pr_checking", "building"]) {
    const h = harness({ status });
    const result = plan(h.root, { kind: "ci", ciRunId: "12345", ciRepository: "acme/demo" });
    assert.equal(result.watchdog_action, "arm");
    assert.equal(result.deadline_epoch_s, Math.floor((NOW_MS + WATCHDOG_DEFAULT_CONFIG.ci_ttl_minutes * 60000) / 1000));
    assert.ok(result.watchdog_command.includes("--ci-run 12345"));
    assert.ok(result.watchdog_command.includes("--ci-repo acme/demo"));
    // ci kind 的轮询间隔来自 ci_poll_seconds(默认 60)
    assert.ok(result.watchdog_command.includes("--poll-seconds 60"));
  }
  const wrongStatus = harness({ status: "doing" });
  assert.equal(plan(wrongStatus.root, { kind: "ci", ciRunId: "12345" }).reason, "item_not_watching_ci");
  const noRun = harness({ status: "pr_checking" });
  assert.equal(plan(noRun.root, { kind: "ci" }).reason, "ci_run_id_required");
  assert.equal(plan(noRun.root, { kind: "ci", ciRunId: "12 34;evil" }).reason, "ci_run_id_required");
  const noRepo = harness({ status: "pr_checking" });
  const withoutRepo = plan(noRepo.root, { kind: "ci", ciRunId: "12345" });
  assert.equal(withoutRepo.watchdog_action, "arm");
  assert.ok(!withoutRepo.watchdog_command.includes("--ci-repo"));
});

// REQ-30:state.json 路径被目录占用(EISDIR)是环境级 IO 错误——降级 none 不抛错、
// 不生成命令、不记 arm 审计;ENOENT 仍由 readItemStatus 内部当 null 走原路径
test("planWatchdog ci preconditions: environment-level IO errors reading state.json degrade to none + item_status_unreadable", () => {
  const h = harness({ status: "pr_checking" });
  fs.rmSync(storeFileOf(h.root));
  fs.mkdirSync(storeFileOf(h.root)); // 路径被目录占用:readFileSync 抛 EISDIR
  let result;
  assert.doesNotThrow(() => {
    result = plan(h.root, { kind: "ci", ciRunId: "12345", item: "REQ-30" });
  });
  assert.equal(result.watchdog_action, "none");
  assert.equal(result.reason, "item_status_unreadable");
  assert.equal(result.degraded, null);
  assert.equal(result.watchdog_command, null);
  assert.equal(result.watchdog_id, null);
  const auditEntries = fs.existsSync(path.join(h.root, ".hulane", "quota-resume", "audit.jsonl"))
    ? auditOf(h.root).filter((entry) => entry.event === "watchdog_armed")
    : [];
  assert.deepEqual(auditEntries, []);
});

test("acceptance 6: a live same-kind watchdog whose deadline has not passed is reused without a new command", async () => {
  const h = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  const child = liveProcess();
  try {
    writeWatchdogDescriptor(h.root, ITEM, {
      watchdog_id: WATCHDOG_ID, pid: child.pid, kind: "dispatch", armed_at: NOW_ISO,
      deadline_epoch_s: Math.floor((NOW_MS + 10 * MINUTE) / 1000), ci: null,
    });
    const result = plan(h.root, { kind: "dispatch" });
    assert.equal(result.watchdog_action, "reuse");
    assert.equal(result.watchdog_id, WATCHDOG_ID);
    assert.equal(result.deadline_epoch_s, Math.floor((NOW_MS + 10 * MINUTE) / 1000));
    assert.equal(result.watchdog_command, null);
    assert.equal(result.reason, "live_watchdog_reused");
    assert.deepEqual(auditOf(h.root).filter((entry) => entry.event === "watchdog_armed").map((entry) => entry.action), ["reuse"]);

    // extend=true 一律重挂新 id(续期以新截止换新 id,旧看护静默退出),不 reuse
    const extended = plan(h.root, { kind: "dispatch", extend: true });
    assert.equal(extended.watchdog_action, "arm");
    assert.notEqual(extended.watchdog_id, WATCHDOG_ID);
    assert.ok(extended.watchdog_command);

    // pid 已死 → 重新 arm;截止已过 → 重新 arm;kind 不同 → 重新 arm
    writeWatchdogDescriptor(h.root, ITEM, { watchdog_id: WATCHDOG_ID, pid: DEAD_PID, kind: "dispatch", armed_at: NOW_ISO, deadline_epoch_s: Math.floor((NOW_MS + 10 * MINUTE) / 1000), ci: null });
    assert.equal(plan(h.root, { kind: "dispatch" }).watchdog_action, "arm");
    writeWatchdogDescriptor(h.root, ITEM, { watchdog_id: WATCHDOG_ID, pid: child.pid, kind: "dispatch", armed_at: NOW_ISO, deadline_epoch_s: Math.floor((NOW_MS - MINUTE) / 1000), ci: null });
    assert.equal(plan(h.root, { kind: "dispatch" }).watchdog_action, "arm");
    writeWatchdogDescriptor(h.root, ITEM, { watchdog_id: WATCHDOG_ID, pid: child.pid, kind: "quota_pause", armed_at: NOW_ISO, deadline_epoch_s: null, ci: null });
    assert.equal(plan(h.root, { kind: "dispatch" }).watchdog_action, "arm");
  } finally {
    child.kill("SIGTERM");
  }
});

test("acceptance 8 (live-pid probe): isWatchdogAlive mirrors the isTimerAlive semantics", async () => {
  const child = liveProcess();
  try {
    assert.equal(isWatchdogAlive(child.pid), true);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
  assert.equal(isWatchdogAlive(DEAD_PID), false);
  assert.equal(isWatchdogAlive(0), false);
  assert.equal(isWatchdogAlive(-1), false);
  assert.equal(isWatchdogAlive(null), false);
});

// ── 命令双自检:零误拒 + 被拒降级(验收 7)────────────────────────────────

test("acceptance 7: generated commands pass both guards with zero false rejections", () => {
  const h = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  const dispatchPlan = plan(h.root, { kind: "dispatch" });
  const quotaPlan = planWatchdog({
    root: harness({ checkpoint: checkpointFixture() }).root,
    pluginRoot: path.join(repositoryRoot, "hulane"), item: ITEM, kind: "quota_pause",
    now: () => new Date(NOW_MS),
  });
  const ciPlan = planWatchdog({
    root: harness({ status: "pr_checking" }).root,
    pluginRoot: path.join(repositoryRoot, "hulane"), item: ITEM, kind: "ci",
    ciRunId: "12345", ciRepository: "acme/demo", now: () => new Date(NOW_MS),
  });
  for (const command of [dispatchPlan.watchdog_command, quotaPlan.watchdog_command, ciPlan.watchdog_command]) {
    assert.ok(command, "arm must return a command");
    const privilege = evaluateCommand({ cwd: h.root, command });
    const discipline = evaluateDisciplineBash({ cwd: h.root, command });
    assert.deepEqual([privilege.allowed, discipline.allowed], [true, true], `${command} must pass both guards`);
  }
});

test("acceptance 7: guard-rejected commands degrade to none + watchdog_command_rejected with no command returned", () => {
  // 控制根路径同时带 git 与 tag 词(guard.mjs 的既知误判形态,同 timer_command_rejected 先例)
  const root = makeTempDir("hulane-git-tag-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  setItemStatus(root, "doing");
  writeCheckpoint(root, checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }));
  const rejected = plan(root, { kind: "dispatch" });
  assert.equal(rejected.watchdog_action, "none");
  assert.equal(rejected.reason, "command_rejected");
  assert.equal(rejected.degraded, "watchdog_command_rejected");
  assert.equal(rejected.watchdog_command, null);
  assert.equal(rejected.watchdog_id, null);
  // 被拒不落 watchdog_armed 审计(audit.jsonl 尚不存在也是「没有 arm 审计」)
  const auditEntries = fs.existsSync(path.join(root, ".hulane", "quota-resume", "audit.jsonl"))
    ? auditOf(root).filter((entry) => entry.event === "watchdog_armed" && entry.action === "arm")
    : [];
  assert.deepEqual(auditEntries, []);

  // 路径含单引号拼不出安全命令:同一降级口径
  const quoted = makeTempDir("hulane-quoted-");
  fs.mkdirSync(path.join(quoted, "can't"), { recursive: true });
  const quotedRoot = path.join(quoted, "can't");
  execFileSync("git", ["init", "-q"], { cwd: quotedRoot });
  setItemStatus(quotedRoot, "doing");
  writeCheckpoint(quotedRoot, checkpointFixture());
  const unsafe = plan(quotedRoot, { kind: "quota_pause" });
  assert.equal(unsafe.watchdog_action, "none");
  assert.equal(unsafe.reason, "command_unsafe");
  assert.equal(unsafe.degraded, "watchdog_command_rejected");
  assert.equal(unsafe.watchdog_command, null);
});

test("planWatchdog without pluginRoot degrades to none instead of guessing a script path", () => {
  const h = harness({ checkpoint: checkpointFixture() });
  const result = planWatchdog({ root: h.root, pluginRoot: null, item: ITEM, kind: "quota_pause", now: () => new Date(NOW_MS) });
  assert.deepEqual([result.watchdog_action, result.reason, result.watchdog_command], ["none", "plugin_root_missing", null]);
});

// ── evaluateWatchdogConditions:全分支(验收 1-5)────────────────────────────

function conditions(h, extra = {}) {
  return evaluateWatchdogConditions({
    root: h.root, item: ITEM, nowMs: NOW_MS, deadlineEpochS: null, armedAtMs: NOW_MS,
    graceMinutes: WATCHDOG_DEFAULT_CONFIG.grace_minutes ?? 2,
    overdueMarginMinutes: WATCHDOG_DEFAULT_CONFIG.quota_overdue_margin_minutes,
    maxRuntimeMinutes: WATCHDOG_DEFAULT_CONFIG.max_runtime_minutes,
    ciProbeResult: null, ciRunId: null, ...extra,
  });
}

test("acceptance 1: a paused checkpoint with a dead timer PID fires timer_dead", () => {
  const h = harness({ checkpoint: checkpointFixture() });
  writeTimerPid(h.root, TIMER_ID, DEAD_PID);
  const outcome = conditions(h, { kind: "quota_pause" });
  assert.equal(outcome.action, "fire");
  assert.equal(outcome.reason, "timer_dead");
  assert.ok(outcome.marker.startsWith(`HULANE_WATCHDOG reason=timer_dead item=${ITEM} step=coder#1 timer=${TIMER_ID}`));
  assert.ok(outcome.marker.includes(`hulane_quota_resume(mode=on_wake, id=${ITEM}, timer=${TIMER_ID}, session_model=<当前会话模型>)`));
});

test("acceptance 3: a live timer not yet due keeps the watchdog silent", async () => {
  const h = harness({ checkpoint: checkpointFixture() });
  const child = liveProcess();
  try {
    writeTimerPid(h.root, TIMER_ID, child.pid);
    assert.deepEqual(conditions(h, { kind: "quota_pause" }), { action: "none" });
  } finally {
    child.kill("SIGTERM");
  }
});

test("acceptance 2: timer_overdue fires past next_reset + grace + margin without requiring a timer; before the point nothing fires", () => {
  // timer_command_rejected 降级路径:断点没有定时器(timer=null),越过重置+宽限+余量即触发。
  // armedAtMs 跟随被测时刻:否则全局 max_runtime(240 分钟 < 5 小时窗口)会抢先兜底
  const noTimer = harness({ checkpoint: checkpointFixture({ timer: null }) });
  const overdueAt = RESET_MS + 2 * MINUTE + WATCHDOG_DEFAULT_CONFIG.quota_overdue_margin_minutes * MINUTE + 1;
  const fired = conditions(noTimer, { kind: "quota_pause", nowMs: overdueAt, armedAtMs: overdueAt });
  assert.equal(fired.action, "fire");
  assert.equal(fired.reason, "timer_overdue");
  assert.ok(fired.marker.includes(`timer=none`));
  assert.ok(fired.marker.includes(`hulane_quota_resume(mode=on_wake, id=${ITEM}, session_model=<当前会话模型>)`));

  // 未过点:即使没有定时器也不触发,不成唤醒循环
  const before = conditions(noTimer, {
    kind: "quota_pause",
    nowMs: RESET_MS + 2 * MINUTE + WATCHDOG_DEFAULT_CONFIG.quota_overdue_margin_minutes * MINUTE - 1,
    armedAtMs: overdueAt,
  });
  assert.deepEqual(before, { action: "none" });
  // 未过点但定时器死亡:timer_dead 命中(timer_dead 优先于 overdue)
  const deadTimer = harness({ checkpoint: checkpointFixture({ timer: { id: TIMER_ID, due_epoch_s: Math.floor(overdueAt / 1000), armed_at: NOW_ISO } }) });
  writeTimerPid(deadTimer.root, TIMER_ID, DEAD_PID);
  const deadBeforeDue = conditions(deadTimer, { kind: "quota_pause", nowMs: NOW_MS, armedAtMs: NOW_MS });
  assert.deepEqual([deadBeforeDue.action, deadBeforeDue.reason], ["fire", "timer_dead"]);
  // 优先级钉扎:A 类条件与全局 max_runtime 同时满足时,A 类先命中(首个命中即退)
  const both = conditions(noTimer, { kind: "quota_pause", nowMs: overdueAt, armedAtMs: NOW_MS - 10 * HOUR });
  assert.deepEqual([both.action, both.reason], ["fire", "timer_overdue"]);
});

test("acceptance 3: resumed, idle, closed, or terminal items resolve the quota_pause watchdog silently", () => {
  const resumed = harness({ checkpoint: checkpointFixture({ resumed_at: NOW_ISO }) });
  assert.deepEqual(conditions(resumed, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  const idle = harness({ checkpoint: checkpointFixture({ state: "idle" }) });
  assert.deepEqual(conditions(idle, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  const closed = harness({ checkpoint: checkpointFixture({ state: "closed" }) });
  assert.deepEqual(conditions(closed, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  // 终态工单(done 的 store 校验需要全套证据,abandoned 是轻量终态,二者 isTerminalState 等价)
  const terminal = harness({ status: "abandoned", checkpoint: checkpointFixture() });
  assert.deepEqual(conditions(terminal, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  // 断点缺失(文件不存在/损坏)同样消解
  const missing = harness({});
  assert.deepEqual(conditions(missing, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  const corrupt = harness({});
  fs.mkdirSync(path.dirname(path.join(corrupt.root, ".hulane", "quota-resume", "checkpoints", `${ITEM}.json`)), { recursive: true });
  fs.writeFileSync(path.join(corrupt.root, ".hulane", "quota-resume", "checkpoints", `${ITEM}.json`), "{not json");
  assert.deepEqual(conditions(corrupt, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
  // 额度恢复后转 armed 的断点同样离开等待面(那是 dispatch 看护的领地)
  const armed = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  assert.deepEqual(conditions(armed, { kind: "quota_pause" }), { action: "exit", reason: "resolved" });
});

test("acceptance 4: dispatch_ttl fires past the deadline; accounting, terminal items, and paused leftovers resolve silently", () => {
  const armed = (dispatch) => harness({ checkpoint: checkpointFixture({ state: "armed", dispatch }) });
  const deadline = Math.floor(NOW_MS / 1000) - 60;
  const fired = conditions(armed({ step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null }), { kind: "dispatch", deadlineEpochS: deadline });
  assert.equal(fired.action, "fire");
  assert.equal(fired.reason, "dispatch_ttl");
  assert.ok(fired.marker.startsWith(`HULANE_WATCHDOG reason=dispatch_ttl item=${ITEM} step=coder#1`));
  assert.ok(fired.marker.includes("extend=true"));
  assert.ok(fired.marker.includes("git status"));
  const pending = conditions(armed({ step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null }), { kind: "dispatch", deadlineEpochS: deadline + 120 });
  assert.deepEqual(pending, { action: "none" });
  // dispatch_done 收账:in_flight 清零 + state=idle → 消解
  const settled = harness({ checkpoint: checkpointFixture({ state: "idle", dispatch: { step: "coder#1", in_flight: false, started_at: NOW_ISO, ended_at: NOW_ISO } }) });
  assert.deepEqual(conditions(settled, { kind: "dispatch", deadlineEpochS: deadline }), { action: "exit", reason: "resolved" });
  // paused 断点上残留的 stale in_flight 不触发(额度暂停另有 quota_pause 看护)
  const stale = harness({ checkpoint: checkpointFixture({ state: "paused", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  assert.deepEqual(conditions(stale, { kind: "dispatch", deadlineEpochS: deadline }), { action: "exit", reason: "resolved" });
  const terminal = harness({ status: "abandoned", checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  assert.deepEqual(conditions(terminal, { kind: "dispatch", deadlineEpochS: deadline }), { action: "exit", reason: "resolved" });
});

test("acceptance 5: ci_concluded fires with the conclusion; gh failures only count; ci_ttl and max_runtime are the fallbacks", () => {
  const ci = (extra) => conditions(harness({ status: "pr_checking" }), { kind: "ci", ciRunId: "12345", ...extra });
  const concluded = ci({ ciProbeResult: { status: "completed", conclusion: "success" } });
  assert.equal(concluded.action, "fire");
  assert.equal(concluded.reason, "ci_concluded");
  assert.ok(concluded.marker.startsWith(`HULANE_WATCHDOG reason=ci_concluded item=${ITEM}`));
  assert.ok(concluded.marker.includes("run=12345 conclusion=success"));
  assert.ok(concluded.marker.includes("gh run list"));
  // gh 失败/悬死:只计数容忍,不触发
  assert.deepEqual(ci({ ciProbeResult: { error: "gh run view timed out" } }), { action: "none" });
  assert.deepEqual(ci({ ciProbeResult: { error: "gh run view exited 1" } }), { action: "none" });
  // run 尚未结束:静默
  assert.deepEqual(ci({ ciProbeResult: { status: "in_progress", conclusion: null } }), { action: "none" });
  // ci_ttl:守望超时
  const ttl = ci({ deadlineEpochS: Math.floor(NOW_MS / 1000) - 1 });
  assert.equal(ttl.reason, "ci_ttl");
  assert.ok(ttl.marker.includes("run=12345"));
  // 工单离开等待面 → 消解
  const left = conditions(harness({ status: "doing" }), { kind: "ci", ciRunId: "12345" });
  assert.deepEqual(left, { action: "exit", reason: "resolved" });

  // 全局兜底:watchdog_max_runtime(所有 kind;断点不带定时器,避免 timer_dead 抢占)
  const quota = harness({ checkpoint: checkpointFixture({ timer: null }) });
  const maxRuntime = conditions(quota, { kind: "quota_pause", maxRuntimeMinutes: 0.05, armedAtMs: NOW_MS });
  assert.deepEqual(maxRuntime, { action: "none" });
  const expired = conditions(quota, { kind: "quota_pause", maxRuntimeMinutes: 0.05, armedAtMs: NOW_MS - 5 * MINUTE });
  assert.equal(expired.reason, "watchdog_max_runtime");
  assert.ok(expired.marker.includes(`kind=quota_pause`));
  assert.equal(conditions(quota, { kind: "nonsense" }).action, "exit");
});

test("the reason vocabulary is closed and the markers carry no key material", () => {
  assert.deepEqual([...WATCHDOG_KINDS], ["quota_pause", "dispatch", "ci"]);
  assert.deepEqual([...WATCHDOG_REASONS], ["timer_dead", "timer_overdue", "dispatch_ttl", "ci_concluded", "ci_ttl", "watchdog_max_runtime"]);
  for (const reason of WATCHDOG_REASONS) {
    const marker = watchdogMarker({ reason, item: ITEM, step: "coder#1", kind: "dispatch", timer: TIMER_ID, run: "12345", conclusion: "success" });
    assert.ok(marker.startsWith(`HULANE_WATCHDOG reason=${reason} item=${ITEM} step=coder#1`), marker);
    // 与 HULANE_QUOTA_TIMER 同风格:标记是给编排者的醒后指令,不携带任何凭证
    assert.equal(marker.includes("apiKey"), false);
    assert.equal(marker.includes("Authorization"), false);
    assert.ok(marker.length > 40);
  }
  const dispatchMarker = watchdogMarker({ reason: "dispatch_ttl", item: ITEM, step: "coder#1" });
  assert.ok(dispatchMarker.includes("find"));
  assert.ok(dispatchMarker.includes("单写者"));
  assert.ok(dispatchMarker.includes("半成品"));
});

// ── probeCiRun 与 runWatchdog(注入面)──────────────────────────────────────

test("probeCiRun returns {error} for a missing binary and a working probe shape via a fake gh", () => {
  const missing = probeCiRun({ ghBin: "/nonexistent/gh-binary", ciRunId: "1" });
  assert.ok(missing.error);
  assert.equal(missing.status, undefined);

  // 假 gh 二进制(集成测试同款):输出固定 JSON
  const fake = makeTempDir("hulane-watchdog-fakegh-");
  const script = path.join(fake, "gh");
  fs.writeFileSync(script, "#!/bin/sh\necho '{\"status\":\"completed\",\"conclusion\":\"success\"}'\n");
  fs.chmodSync(script, 0o755);
  const probe = probeCiRun({ ghBin: script, ciRunId: "12345", ciRepository: "acme/demo" });
  assert.deepEqual(probe, { status: "completed", conclusion: "success" });
});

test("runWatchdog fires on its first round for an already-dead timer and never touches state.json or the checkpoint", async () => {
  const h = harness({ checkpoint: checkpointFixture() });
  writeTimerPid(h.root, TIMER_ID, DEAD_PID);
  const storeBefore = fs.readFileSync(storeFileOf(h.root));
  const checkpointBefore = fs.readFileSync(path.join(h.root, ".hulane", "quota-resume", "checkpoints", `${ITEM}.json`));
  let marker = null;
  const outcome = await runWatchdog({
    root: h.root, item: ITEM, kind: "quota_pause", watchdogId: WATCHDOG_ID,
    now: () => new Date(NOW_MS), sleep: async () => { throw new Error("must not sleep before firing"); },
    stdout: { write: (text) => { marker = text; } },
  });
  assert.equal(outcome.fired, "timer_dead");
  assert.ok(marker.includes(`HULANE_WATCHDOG reason=timer_dead item=${ITEM}`));
  // 启动写自己 pid 的描述文件
  const descriptor = descriptorOf(h.root);
  assert.equal(descriptor.watchdog_id, WATCHDOG_ID);
  assert.equal(descriptor.pid, process.pid);
  assert.equal(descriptor.kind, "quota_pause");
  assert.equal(descriptor.deadline_epoch_s, null);
  // 旁路无副作用(验收 8):state.json 与断点文件逐字节不变;审计新增无密钥事件
  assert.deepEqual(fs.readFileSync(storeFileOf(h.root)), storeBefore);
  assert.deepEqual(fs.readFileSync(path.join(h.root, ".hulane", "quota-resume", "checkpoints", `${ITEM}.json`)), checkpointBefore);
  const audit = auditOf(h.root);
  assert.deepEqual(audit.map((entry) => entry.event), ["watchdog_fired"]);
  assert.equal(audit[0].reason, "timer_dead");
  assert.equal(audit[0].watchdog_id, WATCHDOG_ID);
  assert.equal(JSON.stringify(audit).includes("apiKey"), false);
});

test("runWatchdog resolves silently once the checkpoint leaves the waiting state; ci probes are injected", async () => {
  const h = harness({ checkpoint: checkpointFixture() });
  const child = liveProcess();
  try {
    writeTimerPid(h.root, TIMER_ID, child.pid);
    let rounds = 0;
    const outcome = await runWatchdog({
      root: h.root, item: ITEM, kind: "quota_pause", watchdogId: WATCHDOG_ID,
      now: () => new Date(NOW_MS),
      sleep: async () => {
        rounds += 1;
        // 首轮静默后,断点被收账(模拟 dispatch_done/人工收口)
        writeCheckpoint(h.root, checkpointFixture({ state: "idle", dispatch: { step: "coder#1", in_flight: false, started_at: null, ended_at: NOW_ISO } }));
      },
    });
    assert.equal(outcome.exited, "resolved");
    assert.equal(rounds, 1);
    assert.deepEqual(auditOf(h.root).filter((entry) => entry.event === "watchdog_exit").map((entry) => entry.reason), ["resolved"]);
  } finally {
    child.kill("SIGTERM");
  }
});

test("runWatchdog exits silently when superseded (descriptor re-armed with a fresh id)", async () => {
  const h = harness({ checkpoint: checkpointFixture() });
  const child = liveProcess();
  try {
    writeTimerPid(h.root, TIMER_ID, child.pid);
    let marker = "";
    let rounds = 0;
    const outcome = await runWatchdog({
      root: h.root, item: ITEM, kind: "quota_pause", watchdogId: WATCHDOG_ID,
      now: () => new Date(NOW_MS),
      sleep: async () => {
        rounds += 1;
        // 续期重挂:描述文件换新 id → 旧看护下一轮静默退出,不输出标记
        writeWatchdogDescriptor(h.root, ITEM, {
          watchdog_id: "ffffffffffffffff", pid: process.pid, kind: "quota_pause",
          armed_at: NOW_ISO, deadline_epoch_s: null, ci: null,
        });
      },
      stdout: { write: (text) => { marker += text; } },
    });
    assert.equal(outcome.exited, "superseded");
    assert.equal(rounds, 1);
    assert.equal(marker, "");
    assert.deepEqual(auditOf(h.root).filter((entry) => entry.event === "watchdog_exit").map((entry) => entry.reason), ["superseded"]);
  } finally {
    child.kill("SIGTERM");
  }
});

test("runWatchdog ci kind uses the injected probe and counts gh failures without firing", async () => {
  const h = harness({ status: "pr_checking" });
  const probes = [];
  let rounds = 0;
  const outcome = await runWatchdog({
    root: h.root, item: ITEM, kind: "ci", watchdogId: WATCHDOG_ID,
    deadlineEpochS: Math.floor((NOW_MS + 60 * MINUTE) / 1000), ciRunId: "12345",
    now: () => new Date(NOW_MS),
    probe: () => {
      probes.push(1);
      return { error: "gh run view exited 1" };
    },
    sleep: async () => {
      rounds += 1;
      if (rounds >= 2) {
        // 第 3 轮前工单离开等待面 → 消解退出(gh 全程失败未触发)
        setItemStatus(h.root, "doing");
      }
    },
  });
  assert.equal(outcome.exited, "resolved");
  assert.ok(probes.length >= 2, "ci kind probes every round");
  const exits = auditOf(h.root).filter((entry) => entry.event === "watchdog_exit");
  assert.equal(exits[0].gh_failures, probes.length);
});

// ── MCP 工具面 ───────────────────────────────────────────────────────────────

test("the hulane_watchdog tool is registered with the closed input schema", () => {
  assert.equal(TOOL_DEFINITIONS.some((tool) => tool.name === "hulane_watchdog"), true);
  const tool = TOOL_DEFINITIONS.find((entry) => entry.name === "hulane_watchdog");
  const base = { id: ITEM, kind: "dispatch" };
  assert.deepEqual(validateInput(tool.inputSchema, base), []);
  for (const field of ["id", "kind"]) {
    const { [field]: omitted, ...rest } = base;
    assert.ok(validateInput(tool.inputSchema, rest).some((error) => error.includes(`.${field}`)), `missing ${field} must be rejected`);
  }
  assert.ok(validateInput(tool.inputSchema, { id: ITEM, kind: "bogus" }).some((error) => error.includes("kind")));
  assert.ok(validateInput(tool.inputSchema, { id: ITEM, kind: "ci" }).some((error) => error.includes("ci_run_id")) === false);
  assert.ok(validateInput(tool.inputSchema, { id: ITEM, kind: "dispatch", extend: "yes" }).some((error) => error.includes("extend")));
  assert.ok(validateInput(tool.inputSchema, { id: ITEM, kind: "dispatch", unexpected: 1 }).some((error) => error.includes("unexpected")));
});

test("callTool wires hulane_watchdog to planWatchdog with the server-provided pluginRoot", () => {
  const h = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  const context = { cwd: h.root, pluginRoot: path.join(repositoryRoot, "hulane") };
  const result = callTool("hulane_watchdog", { id: ITEM, kind: "dispatch" }, context);
  assert.equal(result.watchdog_action, "arm");
  assert.ok(result.watchdog_command.includes("hulane-watchdog.mjs"));
  // 缺 pluginRoot(上下文没给)→ 降级 none,不猜脚本路径
  const bare = callTool("hulane_watchdog", { id: ITEM, kind: "dispatch" }, { cwd: h.root });
  assert.equal(bare.watchdog_action, "none");
  assert.equal(bare.reason, "plugin_root_missing");
});

// ── 集成:spawn 薄 CLI(poll-seconds=1)───────────────────────────────────────

test("integration (acceptance 1): the CLI fires timer_dead for a dead timer PID and exits 0", async () => {
  const h = harness({ checkpoint: checkpointFixture() });
  writeTimerPid(h.root, TIMER_ID, DEAD_PID);
  const storeBefore = fs.readFileSync(storeFileOf(h.root));
  const child = runCli(["--cwd", h.root, "--item", ITEM, "--kind", "quota_pause", "--id", WATCHDOG_ID, "--poll-seconds", "1"]);
  const outcome = await collectOutput(child);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(outcome.stdout.includes(`HULANE_WATCHDOG reason=timer_dead item=${ITEM} step=coder#1 timer=${TIMER_ID}`), outcome.stdout);
  assert.ok(outcome.stdout.includes("mode=on_wake"));
  assert.deepEqual(fs.readFileSync(storeFileOf(h.root)), storeBefore);
  assert.ok(auditOf(h.root).some((entry) => entry.event === "watchdog_fired" && entry.reason === "timer_dead"));
});

test("integration (acceptance 4): the CLI fires dispatch_ttl past the deadline and resolves silently after accounting", async () => {
  const fired = harness({ checkpoint: checkpointFixture({ state: "armed", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  const past = Math.floor(Date.now() / 1000) - 60;
  const child = runCli(["--cwd", fired.root, "--item", ITEM, "--kind", "dispatch", "--id", WATCHDOG_ID, "--deadline", String(past), "--poll-seconds", "1"]);
  const outcome = await collectOutput(child);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(outcome.stdout.includes(`HULANE_WATCHDOG reason=dispatch_ttl item=${ITEM}`), outcome.stdout);

  // 收账后(dispatch_done 落 idle):无标记静默退出
  const settled = harness({ checkpoint: checkpointFixture({ state: "idle", dispatch: { step: "coder#1", in_flight: false, started_at: NOW_ISO, ended_at: NOW_ISO } }) });
  const quiet = runCli(["--cwd", settled.root, "--item", ITEM, "--kind", "dispatch", "--id", WATCHDOG_ID, "--deadline", String(past), "--poll-seconds", "1"]);
  const quietOutcome = await collectOutput(quiet);
  assert.equal(quietOutcome.code, 0, quietOutcome.stderr);
  assert.equal(quietOutcome.stdout, "");
  assert.deepEqual(auditOf(settled.root).filter((entry) => entry.event === "watchdog_exit").map((entry) => entry.reason), ["resolved"]);
});

test("integration (acceptance 5): a fake gh makes the CLI fire ci_concluded with the conclusion", async () => {
  const h = harness({ status: "pr_checking" });
  const fake = makeTempDir("hulane-watchdog-fakegh-");
  const script = path.join(fake, "gh");
  fs.writeFileSync(script, "#!/bin/sh\necho '{\"status\":\"completed\",\"conclusion\":\"success\"}'\n");
  fs.chmodSync(script, 0o755);
  const child = runCli(
    ["--cwd", h.root, "--item", ITEM, "--kind", "ci", "--id", WATCHDOG_ID, "--ci-run", "12345", "--ci-repo", "acme/demo", "--poll-seconds", "1"],
    { env: { HULANE_WATCHDOG_GH_BIN: script } },
  );
  const outcome = await collectOutput(child);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(outcome.stdout.includes(`HULANE_WATCHDOG reason=ci_concluded item=${ITEM}`), outcome.stdout);
  assert.ok(outcome.stdout.includes("run=12345 conclusion=success"), outcome.stdout);
  assert.ok(auditOf(h.root).some((entry) => entry.event === "watchdog_fired" && entry.reason === "ci_concluded"));
});

test("integration (acceptance 5): a permanently failing gh stays silent until the tiny max_runtime fallback fires", async () => {
  // 极小 max_runtime(0.03 分钟 ≈ 1.8 秒)触发全局兜底;此前轮次 gh 连续失败只计数
  const h = harness({
    status: "pr_checking",
    config: { watchdog: { max_runtime_minutes: 0.03 } },
  });
  const fake = makeTempDir("hulane-watchdog-fakegh-");
  const script = path.join(fake, "gh");
  fs.writeFileSync(script, "#!/bin/sh\nexit 1\n");
  fs.chmodSync(script, 0o755);
  const child = runCli(
    ["--cwd", h.root, "--item", ITEM, "--kind", "ci", "--id", WATCHDOG_ID, "--ci-run", "12345", "--poll-seconds", "1"],
    { env: { HULANE_WATCHDOG_GH_BIN: script } },
  );
  const outcome = await collectOutput(child, 20000);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(outcome.stdout.includes(`HULANE_WATCHDOG reason=watchdog_max_runtime item=${ITEM}`), outcome.stdout);
  assert.equal(outcome.stdout.includes("ci_concluded"), false);
  const fired = auditOf(h.root).filter((entry) => entry.event === "watchdog_fired");
  assert.equal(fired.length, 1);
  assert.ok(fired[0].gh_failures >= 1, "gh failures are counted, never fired on");
});

test("integration (acceptance 6): a superseded descriptor makes the running CLI exit silently with no marker", async () => {
  // paused 断点 + 活定时器 → 首轮静默;sleep 一轮后改写描述文件 id → 静默退出
  const h = harness({ checkpoint: checkpointFixture() });
  const child = liveProcess();
  try {
    writeTimerPid(h.root, TIMER_ID, child.pid);
    const cliChild = runCli(["--cwd", h.root, "--item", ITEM, "--kind", "quota_pause", "--id", WATCHDOG_ID, "--poll-seconds", "1"]);
    // 等 CLI 落盘自己的描述文件
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !fs.existsSync(descriptorFile(h.root))) sleepSync(20);
    assert.ok(fs.existsSync(descriptorFile(h.root)), "the CLI writes its descriptor on startup");
    // 续期重挂:换新 id
    writeWatchdogDescriptor(h.root, ITEM, {
      watchdog_id: "ffffffffffffffff", pid: process.pid, kind: "quota_pause",
      armed_at: NOW_ISO, deadline_epoch_s: null, ci: null,
    });
    const outcome = await collectOutput(cliChild);
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(outcome.stdout, "", "a superseded watchdog exits silently");
    assert.deepEqual(auditOf(h.root).filter((entry) => entry.event === "watchdog_exit").map((entry) => entry.reason), ["superseded"]);
  } finally {
    child.kill("SIGTERM");
  }
});

test("integration: CLI argument errors print HULANE_WATCHDOG reason=start_failed and exit 1", async () => {
  const badKind = await collectOutput(runCli(["--cwd", "/tmp", "--item", ITEM, "--kind", "bogus", "--id", WATCHDOG_ID]));
  assert.equal(badKind.code, 1);
  assert.ok(badKind.stdout.includes("HULANE_WATCHDOG reason=start_failed"), badKind.stdout);
  const missingCwd = await collectOutput(runCli(["--item", ITEM, "--kind", "quota_pause", "--id", WATCHDOG_ID]));
  assert.equal(missingCwd.code, 1);
  assert.ok(missingCwd.stdout.includes("HULANE_WATCHDOG reason=start_failed"), missingCwd.stdout);
  const badId = await collectOutput(runCli(["--cwd", "/tmp", "--item", ITEM, "--kind", "quota_pause", "--id", "not-hex"]));
  assert.equal(badId.code, 1);
  assert.ok(badId.stdout.includes("HULANE_WATCHDOG reason=start_failed"), badId.stdout);
});

test("integration: readWatchdogDescriptor tolerates a missing or corrupt descriptor", () => {
  const h = harness({});
  assert.equal(readWatchdogDescriptor(h.root, ITEM), null);
  fs.mkdirSync(path.dirname(descriptorFile(h.root)), { recursive: true });
  fs.writeFileSync(descriptorFile(h.root), "{not json");
  assert.equal(readWatchdogDescriptor(h.root, ITEM), null);
  fs.writeFileSync(descriptorFile(h.root), JSON.stringify({ watchdog_id: "short" }));
  assert.equal(readWatchdogDescriptor(h.root, ITEM), null);
  assert.throws(() => watchdogDescriptorPath(h.root, "../escape"), /Invalid Work Item id/);
  // 断点归一读回:残留 in_flight 的 paused 断点(重要行为前提)
  const stale = harness({ checkpoint: checkpointFixture({ state: "paused", dispatch: { step: "coder#1", in_flight: true, started_at: NOW_ISO, ended_at: null } }) });
  assert.equal(readCheckpoint(stale.root, ITEM).dispatch.in_flight, true);
  assert.equal(readCheckpoint(stale.root, ITEM).state, "paused");
});
