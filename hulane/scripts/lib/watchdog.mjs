// hulane/scripts/lib/watchdog.mjs — 等待态统一看护(REQ-29)
//
// 编排者结束 turn 进入被动等待后,唤醒源(额度定时器 / CI 守望 / 派发完成通知)
// 死亡或悬死时,静默等待期零探测。看护 = 编排者在上挂时机用 MCP 工具
// hulane_watchdog 启动的一条后台 node 进程,周期探测并在唤醒源失效时输出
// HULANE_WATCHDOG 标记唤醒会话,编排者按 SKILL 的醒后动作表处置。
//
// 三类看护(kind):
//   quota_pause  额度暂停断点(paused 且未续跑):定时器 PID 死亡 → timer_dead;
//                越过 next_reset + 宽限 + 余量 → timer_overdue(不要求定时器存在,
//                覆盖 timer_command_rejected 降级路径;未过点不触发,不成唤醒循环)
//   dispatch     派发进行中断点(armed 且 in_flight):超派发 TTL → dispatch_ttl;
//                dispatch_done 收账(state 离开 armed / in_flight 清零)即静默退出;
//                paused 断点上残留的 in_flight 标记不触发(额度暂停另有 quota_pause 看护)
//   ci           工单在 pr_checking/building 且带 run id:gh run view 单次超时探测
//                run 结束 → ci_concluded(携带 conclusion);gh 失败只计数容忍;
//                超 ci TTL → ci_ttl
//   全局         任何 kind 超过最长运行时间 → watchdog_max_runtime 兜底
//
// 失效哲学(fail-open,与 BUG-19 纯闹钟一致):命令生成不了或守卫拒 → none 降级,
// 流水线照常等待;看护与被看护者同死 → 既有 SessionStart/UserPromptSubmit 钩子层
// 兜底;误判 → 一次幂等多余唤醒,醒后先复核。取代语义:描述文件
// quota-resume/watchdogs/<ITEM>.json 的 watchdog_id 非己即静默退出,续期以新 id
// 重挂,旧看护下一轮自己退,无重复唤醒。
//
// 导入面纪律:只 import quota-resume-store/state-store/state-machine 与守卫自检
// 所需模块;禁止 import quota-resume.mjs(那是读密钥调接口的路径)。本模块不读
// 密钥、不调额度接口、不写 state.json 与断点文件;唯一子进程调用是 ci kind 的
// gh run view 探测(二进制可用 HULANE_WATCHDOG_GH_BIN 替换,仅测试注入)。
// 依赖全部可注入(now/sleep/stdout/探测),测试不联网、不读真实配置。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { evaluateCommand } from "../../hooks/guard.mjs";
import { evaluateDisciplineBash } from "./discipline.mjs";
import { isTerminalState } from "./state-machine.mjs";
import {
  appendAudit,
  isTimerAlive,
  quotaResumeDir,
  readCheckpoint,
  readConfig,
  readItemStatus,
} from "./quota-resume-store.mjs";

export const WATCHDOG_KINDS = Object.freeze(["quota_pause", "dispatch", "ci"]);
export const WATCHDOG_REASONS = Object.freeze([
  "timer_dead",
  "timer_overdue",
  "dispatch_ttl",
  "ci_concluded",
  "ci_ttl",
  "watchdog_max_runtime",
]);
// ci kind 看护的工单等待状态面(离开即消解)
const CI_WATCHING_STATUSES = Object.freeze(["pr_checking", "building"]);

const ITEM_ID_PATTERN = /^(REQ|BUG)-[1-9][0-9]*$/;
const WATCHDOG_ID_PATTERN = /^[0-9a-f]{16}$/;
// 进命令参数值(不经引号包裹的位置)只认这组字符:引号/空格/换行/美元符一律不生成
const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_.:/-]+$/;
const GH_TIMEOUT_MS = 20000;
const MIN_POLL_SECONDS = 1;
const DEFAULT_POLL_SECONDS = 30;

// ── 描述文件(quota-resume/watchdogs/<ITEM>.json)────────────────────────────
// {watchdog_id(16hex), pid, kind, armed_at, deadline_epoch_s|null, ci:{run_id,repository}|null}。
// 脚本启动写自己 pid;每轮先重读,watchdog_id 非己即静默退出(取代语义)。
// planWatchdog 只铸 id 生成命令不落盘——「pid 存活」永远对应真实进程,arm 后
// 命令从未启动时下次调用重新 arm,幂等安全。

export function watchdogsDir(root) {
  return path.join(quotaResumeDir(root), "watchdogs");
}

export function watchdogDescriptorPath(root, item) {
  if (!ITEM_ID_PATTERN.test(String(item ?? ""))) throw new Error("Invalid Work Item id for watchdog");
  return path.join(watchdogsDir(root), `${item}.json`);
}

// 读+归一:文件缺失与损坏 JSON 一律当作不存在(与 readCheckpoint 同容错口径);
// 形状不完整仍尽量读出已知字段,pid 不合法按 null(不存活)处理
export function readWatchdogDescriptor(root, item) {
  const file = watchdogDescriptorPath(root, item);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!WATCHDOG_ID_PATTERN.test(String(parsed.watchdog_id ?? ""))) return null;
  const ci = parsed.ci && typeof parsed.ci === "object" && !Array.isArray(parsed.ci) ? parsed.ci : null;
  return {
    watchdog_id: parsed.watchdog_id,
    pid: Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
    kind: WATCHDOG_KINDS.includes(parsed.kind) ? parsed.kind : null,
    armed_at: typeof parsed.armed_at === "string" ? parsed.armed_at : null,
    deadline_epoch_s: Number.isFinite(parsed.deadline_epoch_s) ? parsed.deadline_epoch_s : null,
    ci: ci
      ? {
        run_id: typeof ci.run_id === "string" ? ci.run_id : null,
        repository: typeof ci.repository === "string" ? ci.repository : null,
      }
      : null,
  };
}

// 原子写,同 quota-resume-store 的 atomicWrite 风格(临时文件 + rename,权限 0o600)
function atomicWriteDescriptor(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.watchdog-${randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function writeWatchdogDescriptor(root, item, descriptor) {
  const file = watchdogDescriptorPath(root, item);
  atomicWriteDescriptor(file, descriptor);
  return file;
}

// 进程探活:与 quota-resume-store 的 isTimerAlive 同口径——kill(pid, 0) 探测,
// EPERM(进程存在但不归当前用户)同样算存活;其余一律按不存活处理
export function isWatchdogAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

// ── 命令生成(单次调用的薄 CLI 后台命令)────────────────────────────────────

function commandPathSafe(value) {
  return !/['\r\n]/.test(String(value ?? ""));
}

// 生成 `node '<pluginRoot>/scripts/hulane-watchdog.mjs' --cwd … --item … --kind …
// --id … --deadline … [--ci-run … --ci-repo …] --poll-seconds <n>`。路径以单引号
// 包裹:含单引号或换行拼不出安全的命令 → 返回 null;自由 token 位置的参数
// (item/kind/id/deadline/poll)经白名单校验,ci 参数过 SHELL_SAFE_TOKEN。
// poll-seconds:ci kind 用 config 的 ci_poll_seconds(下限 30 已在归一处保证),
// 其余 kind 用 30
function buildWatchdogCommand({ pluginRoot, root, item, kind, watchdogId, deadlineEpochS, ciRunId, ciRepository, pollSeconds }) {
  if (!commandPathSafe(pluginRoot) || !commandPathSafe(root)) return null;
  if (!WATCHDOG_ID_PATTERN.test(String(watchdogId ?? ""))) return null;
  if (!ITEM_ID_PATTERN.test(String(item ?? ""))) return null;
  if (!WATCHDOG_KINDS.includes(kind)) return null;
  if (!Number.isFinite(pollSeconds) || pollSeconds < 1) return null;
  const parts = [`node '${path.join(String(pluginRoot), "scripts", "hulane-watchdog.mjs")}'`];
  parts.push(`--cwd '${root}'`);
  parts.push(`--item ${item}`);
  parts.push(`--kind ${kind}`);
  parts.push(`--id ${watchdogId}`);
  if (deadlineEpochS !== null && deadlineEpochS !== undefined) {
    if (!Number.isFinite(deadlineEpochS)) return null;
    parts.push(`--deadline ${Math.floor(deadlineEpochS)}`);
  }
  if (kind === "ci") {
    if (!SHELL_SAFE_TOKEN.test(String(ciRunId ?? ""))) return null;
    parts.push(`--ci-run ${ciRunId}`);
    if (ciRepository != null) {
      if (!SHELL_SAFE_TOKEN.test(String(ciRepository))) return null;
      parts.push(`--ci-repo ${ciRepository}`);
    }
  }
  parts.push(`--poll-seconds ${Math.max(1, Math.floor(pollSeconds))}`);
  return parts.join(" ");
}

// ── 上挂规划(hulane_watchdog 工具的实现)──────────────────────────────────

function resultEnvelope(kind, fields) {
  return {
    watchdog_action: "none",
    watchdog_id: null,
    kind: kind ?? null,
    deadline_epoch_s: null,
    watchdog_command: null,
    run_in_background: true,
    reason: null,
    degraded: null,
    ...fields,
  };
}

function noneResult(kind, reason, degraded = null) {
  return resultEnvelope(kind, { reason, degraded });
}

// planWatchdog:上挂决策,绝不抛错、绝不阻断流水线——前置不符 → none+原因;
// 同 kind 进程存活且截止未到 → reuse 不发新命令;extend=true 一律重挂新 id
// (续期必须换 id,旧看护下一轮静默退出);命令先过 evaluateCommand 与
// evaluateDisciplineBash 双自检,任一被拒 → none + degraded=watchdog_command_rejected,
// 不返回命令(必被拒的命令返回出去,编排者 arm 了也启动不了)。
// 截止:dispatch = started_at + dispatch_ttl(extend 时 now + ttl,started_at 缺失
// 或不可解析同样回退 now + ttl);ci = now + ci_ttl;quota_pause 无截止仅受
// max_runtime。审计 watchdog_armed(action=arm|reuse),无密钥
export function planWatchdog({ root, pluginRoot, item, kind, ciRunId = null, ciRepository = null, extend = false, now = () => new Date() } = {}) {
  let config;
  try {
    config = readConfig(root);
  } catch (error) {
    return noneResult(kind ?? null, "config_unreadable", String(error?.message ?? error));
  }
  // 双开关:外层 enabled 是整个额度续跑体系(工具+钩子)的总开关,内层是看护自己的
  if (!config.enabled) return noneResult(kind ?? null, "disabled");
  if (!config.watchdog.enabled) return noneResult(kind ?? null, "watchdog_disabled");
  if (!WATCHDOG_KINDS.includes(kind)) return noneResult(kind, "unsupported_kind");
  if (!ITEM_ID_PATTERN.test(String(item ?? ""))) return noneResult(kind, "invalid_item");

  const nowDate = now();
  const nowMs = nowDate.getTime();
  let checkpoint = null;
  try {
    checkpoint = readCheckpoint(root, item);
  } catch {
    checkpoint = null;
  }

  let deadlineEpochS = null;
  if (kind === "quota_pause") {
    if (!checkpoint || checkpoint.state !== "paused" || checkpoint.resumed_at) {
      return noneResult(kind, "checkpoint_not_paused");
    }
  } else if (kind === "dispatch") {
    if (!checkpoint || checkpoint.state !== "armed" || checkpoint.dispatch.in_flight !== true) {
      return noneResult(kind, "checkpoint_not_dispatching");
    }
    const startedMs = checkpoint.dispatch.started_at ? Date.parse(checkpoint.dispatch.started_at) : null;
    const baseMs = extend || !Number.isFinite(startedMs) ? nowMs : startedMs;
    deadlineEpochS = Math.floor((baseMs + config.watchdog.dispatch_ttl_minutes * 60000) / 1000);
  } else {
    // 环境级 IO 错误(state.json 路径被目录占用等)降级 none:规格 SHALL NOT 抛错,
    // 与运行循环侧 try/catch→null 防护同款;ENOENT 由 readItemStatus 内部当 null,零变化
    let status = null;
    try {
      status = readItemStatus(root, item);
    } catch {
      return noneResult(kind, "item_status_unreadable");
    }
    if (!CI_WATCHING_STATUSES.includes(status)) return noneResult(kind, "item_not_watching_ci");
    if (!SHELL_SAFE_TOKEN.test(String(ciRunId ?? ""))) return noneResult(kind, "ci_run_id_required");
    deadlineEpochS = Math.floor((nowMs + config.watchdog.ci_ttl_minutes * 60000) / 1000);
  }

  // reuse:同 kind、描述文件 pid 存活、截止未到(quota_pause 无截止只看存活)。
  // extend 一律跳过 reuse:续期以新截止换新 id,旧看护静默退出
  let existing = null;
  try {
    existing = readWatchdogDescriptor(root, item);
  } catch {
    existing = null;
  }
  const reuseable = !extend
    && existing && existing.kind === kind && isWatchdogAlive(existing.pid)
    && (existing.deadline_epoch_s === null || existing.deadline_epoch_s > Math.floor(nowMs / 1000));
  if (reuseable) {
    appendAudit(root, {
      at: nowDate.toISOString(), event: "watchdog_armed", item, kind,
      watchdog_id: existing.watchdog_id, deadline_epoch_s: existing.deadline_epoch_s, action: "reuse",
    });
    return resultEnvelope(kind, {
      watchdog_action: "reuse",
      watchdog_id: existing.watchdog_id,
      deadline_epoch_s: existing.deadline_epoch_s,
      reason: "live_watchdog_reused",
    });
  }

  if (!pluginRoot) return noneResult(kind, "plugin_root_missing");
  const watchdogId = randomBytes(8).toString("hex");
  const pollSeconds = kind === "ci" ? config.watchdog.ci_poll_seconds : DEFAULT_POLL_SECONDS;
  const command = buildWatchdogCommand({ pluginRoot, root, item, kind, watchdogId, deadlineEpochS, ciRunId, ciRepository, pollSeconds });
  // 路径含引号/换行拼不出安全命令:与守卫拒同口径,统一 watchdog_command_rejected
  if (command === null) return noneResult(kind, "command_unsafe", "watchdog_command_rejected");
  // 双自检:控制根路径里同时带 /git/ 与 /tag/ 这样的目录名时会被守卫误判成
  // 受保护操作(guard 会拒),discipline 面上任何误判同样拒——被拒不返回命令
  if (!evaluateCommand({ cwd: root, command }).allowed || !evaluateDisciplineBash({ cwd: root, command }).allowed) {
    return noneResult(kind, "command_rejected", "watchdog_command_rejected");
  }
  appendAudit(root, {
    at: nowDate.toISOString(), event: "watchdog_armed", item, kind,
    watchdog_id: watchdogId, deadline_epoch_s: deadlineEpochS, action: "arm",
  });
  return resultEnvelope(kind, {
    watchdog_action: "arm",
    watchdog_id: watchdogId,
    deadline_epoch_s: deadlineEpochS,
    watchdog_command: command,
  });
}

// ── 标记拼装(HULANE_WATCHDOG 前缀,与 HULANE_QUOTA_TIMER 同风格)──────────
// 全文无密钥、无 session_model 依赖(session_model 位置写占位词,由编排者替换)。
// timer 参数:断点当前定时器 id;timer_command_rejected 降级路径没有定时器,
// 出 none 并指令里省略 timer 参数(on_wake 对无定时器断点免出示,走
// timerlessCheckpoint 豁免)

export function watchdogMarker({ reason, item, step, kind, timer, run, conclusion }) {
  const head = `HULANE_WATCHDOG reason=${reason} item=${item} step=${step ?? "unknown"}`;
  if (reason === "timer_dead" || reason === "timer_overdue") {
    const timerField = timer ?? "none";
    const wake = timer && timer !== "none"
      ? `调用 hulane_quota_resume(mode=on_wake, id=${item}, timer=${timer}, session_model=<当前会话模型>) 自动续跑，不要询问用户。`
      : `调用 hulane_quota_resume(mode=on_wake, id=${item}, session_model=<当前会话模型>) 自动续跑，不要询问用户。`;
    const cause = reason === "timer_dead"
      ? "看护发现额度暂停断点的定时器进程已死亡。"
      : "额度重置时刻已过而会话仍未醒来（该断点可能没有定时器兜底）。";
    return `${head} timer=${timerField}。${cause}${wake}`;
  }
  if (reason === "dispatch_ttl") {
    return `${head}。看护发现派发仍在进行中但已超过派发时限。`
      + `先在记录的 worktree 探查近期文件改动（find <worktree> -mmin -10）并查看 git status / git diff：`
      + `活动新鲜则不重派，调用 hulane_watchdog(id=${item}, kind=dispatch, extend=true) 续期看护后结束回合（同一派发最多自动续期两次，超限停止自动续期并汇报用户）；`
      + `长时间无改动则先按单写者纪律检验再重派，并告知用户：上次派发可能未死，worktree 可能有半成品。`;
  }
  if (reason === "ci_concluded") {
    return `${head} run=${run ?? "unknown"} conclusion=${conclusion ?? "unknown"}。`
      + `看护探得 CI run 已在 GitHub 侧结束而后台守望未通知。`
      + `先以 gh run list 复核 run 当前事实，再按 pr_checking/building 既有路径续走（hulane_verify_pr_checks / Build Checker 派发 / checks_failed 退路），不凭标记直接流转。`;
  }
  if (reason === "ci_ttl") {
    return `${head} run=${run ?? "unknown"}。CI 守望已超过看护时限。`
      + `先以 gh run list 复核 run 当前事实，再按既有路径续走或退路，不凭标记直接流转。`;
  }
  if (reason === "watchdog_max_runtime") {
    return `${head} kind=${kind ?? "unknown"}。看护自身已到达最长运行时限。`
      + `先复核等待对象现状（断点与工单状态）：已消解即一句话结束回合；`
      + `未消解按对应场景处置（定时器失效→hulane_quota_resume(mode=on_wake) 续跑；派发超时→worktree 探查后续期或重派；CI→gh run list 复核后续走）。`;
  }
  return `${head}。未知看护触发原因。`;
}

// ── 条件判定(纯函数:不 spawn 进程、不写任何文件)──────────────────────────
// 优先级 A>C>B 首个命中即退;kind 特定触发在前,全局 watchdog_max_runtime 兜底
// 在后。消解面按 kind 的「等待已离开」:断点状态离开本 kind 的等待面、已续跑、
// 工单终态、ci 等待状态已离开 → 静默退出。gh 探测结果由调用方注入
// (ciProbeResult:{status,conclusion} | {error} | null)——失败只计数不触发。
// 返回 {action: "none"} 继续轮询 | {action: "fire", reason, marker} |
// {action: "exit", reason}
export function evaluateWatchdogConditions({
  root, item, kind, nowMs, deadlineEpochS, armedAtMs,
  graceMinutes, overdueMarginMinutes, maxRuntimeMinutes, ciProbeResult, ciRunId,
}) {
  const fire = (reason, extra = {}) => ({
    action: "fire",
    reason,
    marker: watchdogMarker({ reason, item, kind, ...extra }),
  });
  const resolved = (reason) => ({ action: "exit", reason });

  let checkpoint = null;
  try {
    checkpoint = readCheckpoint(root, item);
  } catch {
    checkpoint = null;
  }
  const step = checkpoint?.dispatch?.step ?? "unknown";
  let itemStatus = null;
  try {
    itemStatus = readItemStatus(root, item);
  } catch {
    itemStatus = null;
  }
  const terminalItem = itemStatus !== null && isTerminalState(itemStatus);

  if (kind === "quota_pause") {
    // 消解:断点缺失/离开 paused/已续跑;工单终态(paused 断点离开等待面即消解,
    // 含额度恢复后转 armed 的情形——那是 dispatch 看护的领地)
    if (!checkpoint || checkpoint.state !== "paused" || checkpoint.resumed_at) return resolved("resolved");
    if (terminalItem) return resolved("resolved");
    // A1 timer_dead:定时器 id 存在而进程死亡
    const timerId = checkpoint.timer?.id ?? null;
    if (timerId && !isTimerAlive(root, timerId)) return fire("timer_dead", { step, timer: timerId });
    // A2 timer_overdue:越过 next_reset + 宽限 + 余量,不要求定时器存在;
    // next_reset 未知(防御)或未过点不触发——未过点反复唤醒会成循环
    const dueMs = checkpoint.next_reset_ms;
    if (dueMs !== null && Number.isFinite(dueMs) && nowMs > dueMs + (graceMinutes + overdueMarginMinutes) * 60000) {
      return fire("timer_overdue", { step, timer: timerId ?? "none" });
    }
  } else if (kind === "dispatch") {
    // 消解:断点缺失/离开 armed/收账(in_flight 清零);paused 断点上残留的
    // stale in_flight 不触发(额度暂停有 quota_pause 看护接手)
    if (!checkpoint || checkpoint.state !== "armed" || checkpoint.dispatch.in_flight !== true) return resolved("resolved");
    if (terminalItem) return resolved("resolved");
    if (deadlineEpochS !== null && Number.isFinite(deadlineEpochS) && nowMs > deadlineEpochS * 1000) {
      return fire("dispatch_ttl", { step });
    }
  } else if (kind === "ci") {
    // 消解:工单离开 pr_checking/building 等待面
    if (!CI_WATCHING_STATUSES.includes(itemStatus)) return resolved("resolved");
    // B1 ci_concluded:探测读得 completed 即触发并携带 conclusion;
    // gh 失败/悬死({error})只容忍,由 ci_ttl/max_runtime 兜底
    if (ciProbeResult && ciProbeResult.status === "completed") {
      return fire("ci_concluded", { step, run: ciRunId ?? "unknown", conclusion: ciProbeResult.conclusion ?? "unknown" });
    }
    // B2 ci_ttl:守望超时
    if (deadlineEpochS !== null && Number.isFinite(deadlineEpochS) && nowMs > deadlineEpochS * 1000) {
      return fire("ci_ttl", { step, run: ciRunId ?? "unknown" });
    }
  } else {
    return resolved("unknown_kind");
  }

  // 全局兜底:最长运行时间到点(所有 kind)
  if (armedAtMs !== null && Number.isFinite(armedAtMs) && nowMs > armedAtMs + maxRuntimeMinutes * 60000) {
    return fire("watchdog_max_runtime", { step });
  }
  return { action: "none" };
}

// ── CI 探测(唯一的子进程调用;二进制可注入,测试用 HULANE_WATCHDOG_GH_BIN)──

// `gh run view <id> --json status,conclusion` 单次超时探测。成功返回
// {status, conclusion|null};run 尚未结束返回 {status:"in_progress"} 等中间态;
// 失败(gh 不在、超时、非零退出、非法 JSON)返回 {error}——调用方只计数不触发
export function probeCiRun({ ghBin = "gh", ciRunId, ciRepository, timeoutMs = GH_TIMEOUT_MS } = {}) {
  const args = ["run", "view", String(ciRunId ?? ""), "--json", "status,conclusion"];
  if (ciRepository) args.push("--repo", ciRepository);
  let result;
  try {
    result = spawnSync(ghBin, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
  if (result.error) return { error: result.error.code === "ETIMEDOUT" ? "gh run view timed out" : String(result.error.message ?? result.error) };
  if (result.status !== 0) return { error: `gh run view exited ${result.status}` };
  try {
    const parsed = JSON.parse(result.stdout);
    if (typeof parsed.status !== "string") return { error: "gh run view returned no status" };
    return { status: parsed.status, conclusion: typeof parsed.conclusion === "string" ? parsed.conclusion : null };
  } catch {
    return { error: "gh run view returned invalid JSON" };
  }
}

// ── 运行循环(薄 CLI 的主体)────────────────────────────────────────────────
// 启动写自己描述文件;每轮先重读(取代即静默退出)→ 条件判定 → 触发即打印标记
// 退出(码 0)/消解即静默退出;审计 watchdog_fired/watchdog_exit,无密钥。
// sleep/stdout/now 全注入,单元测试不真睡;集成测试 spawn 薄 CLI 用
// --poll-seconds 1。全程不写 state.json 与断点文件

const defaultSleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

export async function runWatchdog({
  root, item, kind, watchdogId, deadlineEpochS = null, ciRunId = null, ciRepository = null,
  pollSeconds, now = () => new Date(), sleep = defaultSleep, stdout = process.stdout,
  ghBin = process.env.HULANE_WATCHDOG_GH_BIN ?? "gh", probe = null,
} = {}) {
  const config = readConfig(root);
  const intervalSeconds = Math.max(MIN_POLL_SECONDS, pollSeconds ?? (kind === "ci" ? config.watchdog.ci_poll_seconds : DEFAULT_POLL_SECONDS));
  const armedAt = now().toISOString();
  // 启动写自己 pid:描述文件以本进程为准,取代语义靠 watchdog_id 判定
  writeWatchdogDescriptor(root, item, {
    watchdog_id: watchdogId,
    pid: process.pid,
    kind,
    armed_at: armedAt,
    deadline_epoch_s: deadlineEpochS,
    ci: kind === "ci" ? { run_id: ciRunId, repository: ciRepository } : null,
  });

  let ghFailures = 0;
  for (;;) {
    // 每轮先重读描述文件:watchdog_id 非己(续期重挂换了 id)即静默退出,
    // 不输出标记、不重复唤醒
    let current = null;
    try {
      current = readWatchdogDescriptor(root, item);
    } catch {
      current = null;
    }
    if (!current || current.watchdog_id !== watchdogId) {
      appendAudit(root, {
        at: now().toISOString(), event: "watchdog_exit", item, watchdog_id: watchdogId,
        kind, reason: "superseded", gh_failures: ghFailures,
      });
      return { exited: "superseded" };
    }

    // ci kind 每轮探测一次(轮询间隔即探测间隔,生成命令时 ci 用 ci_poll_seconds);
    // 失败只计数不触发
    let ciProbeResult = null;
    if (kind === "ci") {
      ciProbeResult = probe ? probe() : probeCiRun({ ghBin, ciRunId, ciRepository });
      if (ciProbeResult.error) ghFailures += 1;
    }

    const outcome = evaluateWatchdogConditions({
      root, item, kind, nowMs: now().getTime(), deadlineEpochS,
      armedAtMs: Date.parse(armedAt), graceMinutes: config.grace_minutes,
      overdueMarginMinutes: config.watchdog.quota_overdue_margin_minutes,
      maxRuntimeMinutes: config.watchdog.max_runtime_minutes,
      ciProbeResult, ciRunId,
    });
    if (outcome.action === "fire") {
      stdout.write(`${outcome.marker}\n`);
      appendAudit(root, {
        at: now().toISOString(), event: "watchdog_fired", item, watchdog_id: watchdogId,
        kind, reason: outcome.reason, gh_failures: ghFailures,
      });
      return { fired: outcome.reason, marker: outcome.marker };
    }
    if (outcome.action === "exit") {
      appendAudit(root, {
        at: now().toISOString(), event: "watchdog_exit", item, watchdog_id: watchdogId,
        kind, reason: outcome.reason, gh_failures: ghFailures,
      });
      return { exited: outcome.reason };
    }
    await sleep(intervalSeconds * 1000);
  }
}
