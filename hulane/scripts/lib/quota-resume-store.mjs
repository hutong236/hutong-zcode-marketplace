// hulane/scripts/lib/quota-resume-store.mjs — GLM 额度续跑的旁路文件存储(REQ-17)
//
// 只读写控制目录 resolveControlDir(root)/quota-resume/ 下的旁路文件:
//   config.json           开关、阈值与宽限(缺省即内置默认值;enabled=false 时工具不启用、钩子不提示)
//   checkpoints/<ID>.json 每张工单一个断点(BUG-19 起定时器是纯闹钟,断点里不再有锁)
//   timers/<timer_id>.pid 由定时器命令自己写,用于判断定时器进程是否存活
//   audit.jsonl           append-only 审计
// 断点、审计都在状态机之外:不改 state.json、不改 schema。写入方式照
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
// 等待态统一看护(REQ-29)的配置缺省:与三个既有键同一份 config.json 下的
// watchdog 子对象,缺失/损坏/非法类型逐键回默认。max_runtime_minutes 允许小数
// (最小 0.01 分钟),供测试以极小值验证兜底触发;ci_poll_seconds 下限 30。
export const WATCHDOG_DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  dispatch_ttl_minutes: 45,
  ci_ttl_minutes: 120,
  ci_poll_seconds: 60,
  max_runtime_minutes: 240,
  quota_overdue_margin_minutes: 5,
});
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

// 配置缺失、损坏或字段类型不对时逐项回默认值。REQ-29 起追加 watchdog 子对象
// (既有三键的归一行为零变化):子对象缺失/不是对象时整体回默认,键值缺失或
// 非法类型(非有限数、越出范围、非布尔)逐键回默认
function boundedNumber(value, fallback, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum ? value : fallback;
}

export function readConfig(root) {
  const parsed = readJsonFile(configPath(root));
  const source = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const threshold = source.threshold_pct;
  const grace = source.grace_minutes;
  const watchdogSource = source.watchdog && typeof source.watchdog === "object" && !Array.isArray(source.watchdog)
    ? source.watchdog
    : {};
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CONFIG.enabled,
    threshold_pct: Number.isFinite(threshold) && threshold >= 0 && threshold <= 100 ? threshold : DEFAULT_CONFIG.threshold_pct,
    grace_minutes: Number.isFinite(grace) && grace >= 0 && grace <= 120 ? grace : DEFAULT_CONFIG.grace_minutes,
    watchdog: {
      enabled: typeof watchdogSource.enabled === "boolean" ? watchdogSource.enabled : WATCHDOG_DEFAULT_CONFIG.enabled,
      dispatch_ttl_minutes: boundedNumber(watchdogSource.dispatch_ttl_minutes, WATCHDOG_DEFAULT_CONFIG.dispatch_ttl_minutes, 1, 1440),
      ci_ttl_minutes: boundedNumber(watchdogSource.ci_ttl_minutes, WATCHDOG_DEFAULT_CONFIG.ci_ttl_minutes, 1, 20160),
      ci_poll_seconds: boundedNumber(watchdogSource.ci_poll_seconds, WATCHDOG_DEFAULT_CONFIG.ci_poll_seconds, 30, 600),
      max_runtime_minutes: boundedNumber(watchdogSource.max_runtime_minutes, WATCHDOG_DEFAULT_CONFIG.max_runtime_minutes, 0.01, 20160),
      quota_overdue_margin_minutes: boundedNumber(
        watchdogSource.quota_overdue_margin_minutes,
        WATCHDOG_DEFAULT_CONFIG.quota_overdue_margin_minutes,
        0,
        1440,
      ),
    },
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
    // BUG-19 去锁后 resumed_at 与 session_hint 都在断点顶层;旧文件遗留的 lock 块
    // 读出来直接丢弃(里面若已有 resumed_at 则迁移到顶层,保证「已续跑」提示不丢)
    resumed_at: textOrNull(parsed.resumed_at) ?? textOrNull(lock.resumed_at),
    session_hint: textOrNull(parsed.session_hint) ?? textOrNull(lock.session_hint),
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

// 重置时刻按北京时间展示,与 1308 文案同一口径。定时器 payload 与钩子提示共用这一份
// (BUG-20 从 quota-resume.mjs 搬来):钩子提示原先用 UTC ISO,20:46Z 实际是次日 04:46,
// 用户和模型都容易读错 8 小时
export function formatBeijing(ms) {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} `
    + `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())} +08:00`;
}

// BUG-25 终态收口:hulane_transition 落终态事件(issue_closed / abandon)成功后,把该单
// 断点顺手置 closed——否则在役定时器会空跑到额度重置 + 宽限、把会话无效唤醒一次,最后
// 才由 on_wake 终态分支 noop 收口。形状与 on_wake 终态分支一致(state=closed、
// dispatch.in_flight=false、ended_at 有值,其余字段原样保留),审计沿用 checkpoint_written
// (purpose=transition,键形与三个 mode 写断点的那条相同)。
// 本函数绝不抛错、绝不阻断状态机转换:
//   · 断点文件不存在 → 静默跳过(大多数工单根本没有断点,也不留审计痕迹);
//   · 断点已 closed → 静默跳过(abandoned 上的 issue_closed 自环等重复收口是幂等空操作);
//   · 其余失败(损坏 JSON、IO 错误、工单号非法)→ 降级为一条 checkpoint_close_failed 审计。
// 时刻由 now 注入;closed 断点落盘后,②的定时器 sleep 循环每轮 grep 到 closed 即提前退出。
export function closeTerminalCheckpoint(root, id, { now = () => new Date() } = {}) {
  try {
    const file = checkpointPath(root, id);
    const parsed = readJsonFile(file);
    if (parsed === null) {
      // store 容错口径:缺失与损坏 JSON 都「当作不存在」。文件确实不在 → 静默;
      // 文件在但内容不可解析 → 旁路文件出过错,值得留一条审计
      try {
        fs.statSync(file);
      } catch (error) {
        if (error && error.code === "ENOENT") return { closed: false, reason: "missing" };
        throw error;
      }
      throw new Error("checkpoint file exists but is not valid JSON");
    }
    const existing = normalizeCheckpoint(parsed, id);
    if (!existing) throw new Error("checkpoint file has no recognizable checkpoint object");
    if (existing.state === "closed") return { closed: false, reason: "already_closed" };
    const timestamp = now().toISOString();
    const closed = {
      ...existing,
      state: "closed",
      dispatch: { ...existing.dispatch, in_flight: false, ended_at: timestamp },
      updated_at: timestamp,
    };
    const written = writeCheckpoint(root, closed);
    appendAudit(root, {
      at: timestamp,
      event: "checkpoint_written",
      item: existing.item,
      purpose: "transition",
      state: closed.state,
      step: closed.dispatch.step,
    });
    return { closed: true, file: written };
  } catch (error) {
    appendAudit(root, {
      at: now().toISOString(),
      event: "checkpoint_close_failed",
      item: id,
      purpose: "transition",
      error: String(error?.message ?? error),
    });
    return { closed: false, reason: "degraded", error: String(error?.message ?? error) };
  }
}

// 钩子共用的摘要函数:扫描在办断点并拼出一段提示,没有在办断点返回 null。
// 三条分支按序判定(BUG-19 去锁后的三态;BUG-20 起 ① 按断点状态分流):
//   ① 定时器进程存活且未到 next_reset_ms + 宽限 → 都不给续跑指令,但按断点状态分两种说法:
//      · state=paused(额度不足,确实在等定时器到点续跑)→ 「已由定时器接手」+ 到点时刻
//      · 其余在办断点(state≠paused 且 in_flight=true,子代理正在正常跑)→ 「派发进行中;定时器只是
//        到点闹钟,不接管也不打断」——这个状态下定时器只是闹钟,说「已接手」会让编排者
//        把正常跑着的派发当成卡死,再把「等定时器唤醒」当成解卡选项报给用户
//   ② 断点顶层 resumed_at 有值 → 「正在续跑」,不给续跑指令(含「已续跑过不再提示」)
//   ③ 其余(定时器进程已不在,或已过重置时刻加宽限,且未续跑) → 注入自动续跑提示(工单号、子步骤、timer_id)
// 在役提示里的时刻一律走 formatBeijing(北京时间),不输出 UTC ISO。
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

    // ① 定时器仍在役:进程存活且未到 next_reset_ms + 宽限
    if (timerId && dueMs !== null && checkpoint.next_reset_ms !== null
      && nowMs < checkpoint.next_reset_ms + graceMs && isTimerAlive(root, timerId)) {
      // 同样是「定时器在役」,两种断点的处境相反,不能给同一句话(BUG-20):paused 是
      // 额度不足、确实在等定时器到点续跑;in_flight 是子代理正在正常跑,定时器只是闹钟。
      // paused 优先:唤醒后额度仍不足而重新暂停的断点还带着旧的 in_flight 标记,但
      // 「额度不足、等定时器」才是它当下的事实
      const handsOff = checkpoint.state === "paused"
        ? `已由定时器接手（timer_id ${timerId}），将于 ${formatBeijing(dueMs)} 自动续跑，请勿手动续跑。`
        : `派发进行中；定时器 ${timerId} 只是到点闹钟（${formatBeijing(dueMs)}），不接管也不打断当前流程，请勿重复派发。`;
      hints.push(`[hulane 额度续跑] 工单 ${checkpoint.item}（子步骤 ${step}）${handsOff}`);
      continue;
    }
    // ② 已续跑(resumed_at 有值):正在续跑的断点不再注入续跑指令
    if (checkpoint.resumed_at) {
      hints.push(`[hulane 额度续跑] 工单 ${checkpoint.item}（子步骤 ${step}）正在续跑，请勿手动续跑。`);
      continue;
    }
    // ③ 未续跑,且定时器已不在或已过重置时刻加宽限 → 注入自动续跑提示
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
