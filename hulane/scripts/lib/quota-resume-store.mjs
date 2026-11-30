// hulane/scripts/lib/quota-resume-store.mjs — GLM 额度续跑的旁路文件存储(REQ-17)
//
// 只读写控制目录 resolveControlDir(root)/quota-resume/ 下的旁路文件:
//   config.json           开关、阈值与宽限(缺省即内置默认值;enabled=false 时工具不启用、钩子不提示)
//   checkpoints/<ID>.json 每张工单一个断点,锁也记在这里
//   timers/<timer_id>.pid 由定时器命令自己写,用于判断定时器进程是否存活
//   audit.jsonl           append-only 审计
// 断点、锁、审计都在状态机之外:不改 state.json、不改 schema。写入方式照
// authorization.mjs 的 atomicWrite(临时文件 + rename,权限 0o600)。
//
// 本模块不读密钥、不调额度接口、不联网——UserPromptSubmit 薄入口
// (hooks/quota-prompt.mjs)与 SessionStart 上下文钩子只依赖本模块;读密钥与
// 调接口都在 scripts/lib/quota-resume.mjs。
//
// 容错口径:文件不存在(ENOENT)与损坏的 JSON 一律当作「不存在」,不抛错;
// 其余 IO 错误(权限、把目录当文件读等)向上抛,由调用方决定降级还是静默放行。

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isTerminalState } from "./state-machine.mjs";
import { resolveControlDir, storePath } from "./state-store.mjs";

export const QUOTA_RESUME_DIR = "quota-resume";
export const CHECKPOINT_SCHEMA_VERSION = 1;
export const CHECKPOINT_STATES = Object.freeze(["armed", "paused", "idle", "closed"]);
// 缺省即这些值(先例:guard.mjs 读 guard-allowlist.json)
export const DEFAULT_CONFIG = Object.freeze({ enabled: true, threshold_pct: 10, grace_minutes: 2 });
// 锁租约 30 分钟:持有者每次调用续租
export const LOCK_LEASE_MS = 30 * 60 * 1000;
// 钩子一次最多提示的断点数,控制注入上下文的体积
const MAX_HINTS = 10;

const ITEM_ID_PATTERN = /^(REQ|BUG)-[1-9][0-9]*$/;
const TIMER_ID_PATTERN = /^[0-9a-f]{16}$/;

export function quotaResumeDir(root) {
  return path.join(resolveControlDir(root), QUOTA_RESUME_DIR);
}

export function configPath(root) {
  return path.join(quotaResumeDir(root), "config.json");
}

export function checkpointsDir(root) {
  return path.join(quotaResumeDir(root), "checkpoints");
}

export function timersDir(root) {
  return path.join(quotaResumeDir(root), "timers");
}

export function auditPath(root) {
  return path.join(quotaResumeDir(root), "audit.jsonl");
}

// 工单号与定时器 id 直接拼进文件路径,先按白名单形态校验,杜绝路径穿越
export function checkpointPath(root, id) {
  if (!ITEM_ID_PATTERN.test(String(id ?? ""))) throw new Error("Invalid Work Item id for quota resume");
  return path.join(checkpointsDir(root), `${id}.json`);
}

export function timerPidPath(root, timerId) {
  if (!TIMER_ID_PATTERN.test(String(timerId ?? ""))) throw new Error("Invalid quota resume timer id");
  return path.join(timersDir(root), `${timerId}.pid`);
}

// 读 JSON:ENOENT 与语法错误都返回 null(当作不存在);其余 IO 错误上抛
function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// 配置缺失、损坏或字段类型不对时逐项回默认值
export function readConfig(root) {
  const parsed = readJsonFile(configPath(root));
  const source = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const threshold = source.threshold_pct;
  const grace = source.grace_minutes;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CONFIG.enabled,
    threshold_pct: Number.isFinite(threshold) && threshold >= 0 && threshold <= 100 ? threshold : DEFAULT_CONFIG.threshold_pct,
    grace_minutes: Number.isFinite(grace) && grace >= 0 && grace <= 120 ? grace : DEFAULT_CONFIG.grace_minutes,
  };
}

function textOrNull(value) {
  return typeof value === "string" ? value : null;
}

// 断点形状归一:不是对象一律视为不存在;字段缺失或类型不对按空值处理
function normalizeCheckpoint(parsed, id) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const dispatch = parsed.dispatch && typeof parsed.dispatch === "object" && !Array.isArray(parsed.dispatch) ? parsed.dispatch : {};
  const timer = parsed.timer && typeof parsed.timer === "object" && TIMER_ID_PATTERN.test(String(parsed.timer.id ?? ""))
    ? parsed.timer
    : null;
  const lock = parsed.lock && typeof parsed.lock === "object" && !Array.isArray(parsed.lock) ? parsed.lock : {};
  return {
    schema_version: CHECKPOINT_SCHEMA_VERSION,
    item: id,
    state: CHECKPOINT_STATES.includes(parsed.state) ? parsed.state : "idle",
    session_model: textOrNull(parsed.session_model),
    dispatch: {
      step: textOrNull(dispatch.step),
      in_flight: dispatch.in_flight === true,
      started_at: textOrNull(dispatch.started_at),
      ended_at: textOrNull(dispatch.ended_at),
    },
    item_status_at_arm: textOrNull(parsed.item_status_at_arm),
    next_reset_ms: Number.isFinite(parsed.next_reset_ms) ? parsed.next_reset_ms : null,
    timer: timer
      ? {
        id: timer.id,
        due_epoch_s: Number.isFinite(timer.due_epoch_s) ? timer.due_epoch_s : null,
        armed_at: textOrNull(timer.armed_at),
      }
      : null,
    lock: {
      owner: textOrNull(lock.owner) || null,
      acquired_at: textOrNull(lock.acquired_at),
      lease_until: textOrNull(lock.lease_until),
      resumed_at: textOrNull(lock.resumed_at),
      session_hint: textOrNull(lock.session_hint),
    },
    updated_at: textOrNull(parsed.updated_at),
  };
}

export function readCheckpoint(root, id) {
  return normalizeCheckpoint(readJsonFile(checkpointPath(root, id)), id);
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.quota-resume-${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

// 断点原样落盘(字段与 updated_at 由调用方备齐)
export function writeCheckpoint(root, checkpoint) {
  const file = checkpointPath(root, checkpoint.item);
  atomicWrite(file, checkpoint);
  return file;
}

// 列出全部断点(按工单号排序);checkpoints 目录尚不存在返回空数组
export function listCheckpoints(root) {
  const directory = checkpointsDir(root);
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const checkpoints = [];
  for (const name of names.sort()) {
    const match = name.match(/^(REQ|BUG)-[1-9][0-9]*\.json$/);
    if (!match) continue;
    const checkpoint = readCheckpoint(root, name.slice(0, -".json".length));
    if (checkpoint) checkpoints.push(checkpoint);
  }
  return checkpoints;
}

// 在办断点:额度暂停,或派发进行中(in_flight 标记直到 dispatch_done 才清)
export function isLiveCheckpoint(checkpoint) {
  return checkpoint.state === "paused" || checkpoint.dispatch.in_flight === true;
}

// 工单状态只读不复制:直接读 state.json 里该单的 status。钩子只做提示,不走
// readStore 的全量归一与校验——store 里别的工单脏了不该让提示整体失效
export function readItemStatus(root, id) {
  const store = readJsonFile(storePath(root));
  const status = store?.items?.[id]?.status;
  return typeof status === "string" ? status : null;
}

// 定时器进程存活:pid 文件由定时器命令自己写(echo $$ > …),用 kill(pid, 0) 探测。
// EPERM 说明进程存在但不归当前用户,同样算存活;读不到、内容不对、进程不存在
// 一律按不存活处理
export function isTimerAlive(root, timerId) {
  try {
    const pid = Number.parseInt(fs.readFileSync(timerPidPath(root, timerId), "utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

// append-only 审计:一行一条 JSON。审计是旁路,写失败不抛错、不阻断编排
export function appendAudit(root, entry) {
  const file = auditPath(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // 审计写不进去也不阻断流水线
  }
}

// 对外锁视图:held_since 即锁的 acquired_at
export function lockView(lock) {
  if (!lock || !lock.owner) return null;
  return { owner: lock.owner, held_since: lock.acquired_at, lease_until: lock.lease_until };
}

function formatTime(ms) {
  return new Date(ms).toISOString();
}

// 钩子共用的摘要函数:扫描在办断点并拼出一段提示,没有在办断点返回 null。
// 四条分支按序判定:
//   ① 定时器进程存活且未到 next_reset_ms + 宽限 → 「已由定时器接手」,不给续跑指令
//   ② 租约有效且已续跑(resumed_at 有值)      → 「正在续跑」,不给续跑指令
//   ③ 已续跑过                                → 不再提示(只提示「未续跑」的断点)
//   ④ 其余(定时器已不在,或已过重置时刻加宽限) → 注入自动续跑提示(工单号、子步骤、timer_id)
// 开关与工具同源:config.json 的 enabled=false 时钩子也不输出任何提示。
// 只读几个小 JSON、探测进程、拼文本:不读密钥、不调接口、不联网。
export function quotaResumeHint(root, { now = () => new Date() } = {}) {
  const config = readConfig(root);
  if (!config.enabled) return null;
  const nowMs = now().getTime();
  const graceMs = config.grace_minutes * 60 * 1000;
  const hints = [];
  for (const checkpoint of listCheckpoints(root)) {
    if (hints.length >= MAX_HINTS) break;
    if (!isLiveCheckpoint(checkpoint)) continue;
    // 终态工单不再提示
    const status = readItemStatus(root, checkpoint.item);
    if (status && isTerminalState(status)) continue;

    const step = checkpoint.dispatch.step ?? "unknown";
    const timerId = checkpoint.timer?.id ?? null;
    const dueMs = checkpoint.timer?.due_epoch_s != null ? checkpoint.timer.due_epoch_s * 1000 : null;
    const leaseUntil = Date.parse(checkpoint.lock.lease_until ?? "");
    const leaseValid = Boolean(checkpoint.lock.owner) && Number.isFinite(leaseUntil) && leaseUntil > nowMs;

    // ① 定时器仍在役:进程存活且未到 next_reset_ms + 宽限
    if (timerId && dueMs !== null && checkpoint.next_reset_ms !== null
      && nowMs < checkpoint.next_reset_ms + graceMs && isTimerAlive(root, timerId)) {
      hints.push(`[hulane 额度续跑] 工单 ${checkpoint.item}（子步骤 ${step}）已由定时器接手（timer_id ${timerId}），将于 ${formatTime(dueMs)} 自动续跑，请勿手动续跑。`);
      continue;
    }
    // ② 已被接手:租约有效且已续跑
    if (leaseValid && checkpoint.lock.resumed_at) {
      hints.push(`[hulane 额度续跑] 工单 ${checkpoint.item}（子步骤 ${step}）正在续跑，请勿手动续跑。`);
      continue;
    }
    // ③ 已续跑过的断点不再提示
    if (checkpoint.lock.resumed_at) continue;
    // ④ 未续跑,且定时器已不在或已过重置时刻加宽限 → 注入自动续跑提示
    const timerArgument = timerId ? `timer=${timerId}, ` : "";
    const subject = checkpoint.dispatch.in_flight
      ? `工单 ${checkpoint.item}（子步骤 ${step}）的派发仍带着进行中标记而定时器已不在，可能已被打断`
      : `额度暂停的工单 ${checkpoint.item}（子步骤 ${step}）`;
    hints.push(
      `[hulane 额度续跑] ${subject}，尚未续跑（timer_id ${timerId ?? "none"}）：`
      + `调用 hulane_quota_resume(mode=on_wake, id=${checkpoint.item}, ${timerArgument}session_model=<当前会话模型>) 自动续跑，不要询问用户。`,
    );
  }
  return hints.length ? hints.join(" ") : null;
}
