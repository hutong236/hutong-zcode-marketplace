// hulane/scripts/lib/quota-resume.mjs — GLM 套餐额度预检与定时器唤醒(REQ-17)
//
// MCP 工具 hulane_quota_resume 的全部逻辑,三种 mode:
//   before_dispatch  Gate A 之后每次派发子代理之前:查额度;额度不足则暂停并上
//                    定时器,额度充足则先写「派发进行中」断点再返回定时器命令
//   dispatch_done    派发返回后把断点记为该子步骤已完成(定时器与 pid 文件不动)
//   on_wake          定时器退出唤醒会话后再查一次额度:足够则续跑,仍不足则重新上定时器
//
// 密钥安全:密钥只在本进程内存里存在一次调用的时长——不落盘、不进审计/断点/
// 结果/错误信息,也不走命令行(命令行带密钥会出现在进程列表里)。每次读密钥当场
// 提示(结果第一个字段 notice)并记一条不含密钥的审计。
//
// 降级策略:额度接口、密钥位置、日志格式都是 ZCode 内部格式(没有公开文档),
// 每一处失败都降级为「照常派发并提示」,绝不阻断流水线。派发前预检与派发后的
// 记账(dispatch_done)的内部错误同样降级;on_wake 的内部错误如实抛出(错误信息
// 已做密钥清洗)。
//
// 读密钥提示不变量:只要本次调用读过密钥,结果的 notice 必非空,抛出的错误信息
// 必以同一句提示开头。「读没读过密钥」是调用内的状态(ctx.keyRead),提示只在
// 出口处统一贴上,不靠各个分支自己记得。
//
// 依赖全部可注入(fetch、配置路径、日志目录、now、控制根),测试不联网、不读真实配置。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { randomBytes } from "node:crypto";
import { evaluateCommand } from "../../hooks/guard.mjs";
import { isTerminalState } from "./state-machine.mjs";
import { findControlRoot, readStore } from "./state-store.mjs";
import {
  CHECKPOINT_SCHEMA_VERSION,
  LOCK_LEASE_MS,
  appendAudit,
  auditPath,
  checkpointPath,
  isLiveCheckpoint,
  isTimerAlive,
  lockView,
  quotaResumeDir,
  readCheckpoint,
  readConfig,
  timerPidPath,
  timersDir,
  writeCheckpoint,
} from "./quota-resume-store.mjs";

export const QUOTA_MODES = Object.freeze(["before_dispatch", "dispatch_done", "on_wake"]);

// BigModel coding plan 额度接口(无公开文档,会超时):请求头 Authorization: Bearer
const QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const QUOTA_TIMEOUT_MS = 10000;
// 密钥位置固定读 coding-plan 这一个 provider:本机还有 start-plan、zai-coding-plan
// 与按量 bigmodel 三个 GLM provider,不能按「是 GLM」泛判
const CODING_PLAN_PROVIDER = "builtin:bigmodel-coding-plan";
// 密钥长度下限:短于它的值不当作密钥。真密钥远长于此;而过短的串(1–2 个字符)
// 做兜底清洗时会把结果里的键名一并替换掉(enabled、notice 都会中招)
const MIN_KEY_LENGTH = 8;

const KEY_READ_NOTICE = "hulane_quota_resume 刚读取了 BigModel coding plan 的密钥（~/.zcode/v2/config.json，provider builtin:bigmodel-coding-plan），仅用于本次额度查询；密钥不落盘，不进结果、断点、审计与钩子输出。";

// 续跑不改变任何人工门禁:这三个状态,加上需要交付的 waiting_tag_confirm
const HUMAN_GATE_STATUSES = Object.freeze(["waiting_approval", "waiting_human_merge", "blocked"]);

const ITEM_ID_PATTERN = /^(REQ|BUG)-[1-9][0-9]*$/;
const TIMER_ID_PATTERN = /^[0-9a-f]{16}$/;
// 子步骤名直接进定时器 payload,只认这组字符(无引号、反引号、美元符)
const STEP_PATTERN = /^[A-Za-z0-9_#.-]{1,64}$/;
// 会话模型原样进 payload 的条件;不满足时写占位词
const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_.:/-]+$/;
// payload 禁用字符,以及绝不能出现的词:守卫正则会匹配同一段里的 git … push/tag,
// 一旦命中整条命令被拒
const PAYLOAD_FORBIDDEN = /["'`$\r\n]|\bgit\b/i;
const MIN_TIMER_SECONDS = 60;
// 当天日志可能很大,而要的是最近一条 1308 记录:超过这个大小只读尾部
const LOG_TAIL_BYTES = 1024 * 1024;
// 日志回退只认「5 小时」文案——每周额度耗尽的 1308 文案没见过,不猜
const LOG_RESET_PATTERN = /已达到\s*5\s*小时的?使用上限.*?限额将在\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s*重置/;

// ── 启用判定(§4.7)──────────────────────────────────────────────────────────
// 模型名由编排者声明传入(providerId/modelId):MCP 进程拿不到可靠的会话模型,
// 也不用「最近活跃会话」去猜。provider 同时含 bigmodel 与 coding-plan 两段、
// 且 modelId 以 GLM 开头才启用;其余(含没传)一律关闭
export function evaluateSessionModel(sessionModel) {
  const declared = typeof sessionModel === "string" ? sessionModel.trim() : "";
  const separator = declared.indexOf("/");
  if (separator <= 0 || separator === declared.length - 1) return { enabled: false, reason: "model_unknown" };
  const provider = declared.slice(0, separator).toLowerCase();
  const model = declared.slice(separator + 1);
  if (provider.includes("bigmodel") && provider.includes("coding-plan") && /^glm/i.test(model)) {
    return { enabled: true, reason: "ok" };
  }
  return { enabled: false, reason: "model_mismatch" };
}

function resolveEnablement(root, sessionModel) {
  const config = readConfig(root);
  if (!config.enabled) return { enabled: false, reason: "disabled", config };
  return { ...evaluateSessionModel(sessionModel), config };
}

// ── 读密钥与额度接口(F1)────────────────────────────────────────────────────

function defaultConfigFile() {
  return path.join(os.homedir(), ".zcode", "v2", "config.json");
}

function defaultLogDir() {
  return path.join(os.homedir(), ".zcode", "cli", "log");
}

// 只认 coding-plan 这一个 provider。配置缺失、损坏、没有该 provider、没有 key 或
// key 短于 MIN_KEY_LENGTH 一律返回 null(调用方降级为 key_missing,不发起任何请求)
export function readApiKey(configFile) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch {
    return null;
  }
  const providers = parsed?.provider;
  const entry = Array.isArray(providers)
    ? providers.find((candidate) => candidate && candidate.id === CODING_PLAN_PROVIDER)
    : providers?.[CODING_PLAN_PROVIDER];
  const value = typeof entry?.options?.apiKey === "string" ? entry.options.apiKey.trim() : "";
  return value.length >= MIN_KEY_LENGTH ? value : null;
}

// 严格取数:null/undefined/空串都算缺失(不把 Number(null)===0 当成有效值)
function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

// 降级原因随错误带出:接口没给出可用的 5 小时窗口 → next_reset_unknown;
// 其余(超时、非 200、非法 JSON、业务码不对)→ api_unavailable
function quotaError(message, degraded) {
  const error = new Error(message);
  error.degraded = degraded;
  return error;
}

// 解析额度接口响应:{code:200,data:{limits:[{unit,number,percentage,nextResetTime}]}}。
// percentage 是「已用」百分比,nextResetTime 是毫秒时间戳。5 小时窗口 unit=3、
// number=5;每周窗口 unit=6、number=1(只解析展示,不参与暂停判定)。
// 缺 5 小时条目、或该条目缺已用百分比/重置时刻,按拿不到重置时刻处理(抛错,由调用方降级)
export function parseQuotaResponse(body) {
  const limits = body?.code === 200 && body.success !== false && Array.isArray(body?.data?.limits)
    ? body.data.limits
    : null;
  if (!limits) throw quotaError("quota API response has no limits", "api_unavailable");
  const isWindow = (limit, unit, number) => Number(limit?.unit) === unit && Number(limit?.number) === number;
  const windowOf = (limit) => {
    const used = finiteNumber(limit?.percentage);
    const reset = finiteNumber(limit?.nextResetTime);
    if (used === null || reset === null || reset <= 0) return null;
    return { used_pct: used, remaining_pct: Math.max(0, Math.round((100 - used) * 10000) / 10000), next_reset_ms: reset };
  };
  const fiveHour = windowOf(limits.find((limit) => isWindow(limit, 3, 5)));
  if (!fiveHour) throw quotaError("quota API response has no 5-hour window", "next_reset_unknown");
  return { source: "api", five_hour: fiveHour, weekly: windowOf(limits.find((limit) => isWindow(limit, 6, 1))) };
}

// 请求头只在这里出现;抛出的错误信息只带状态码,绝不回显请求头或响应体
async function requestQuota({ fetchImpl, key, timeoutMs }) {
  const response = await fetchImpl(QUOTA_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const status = Number(response?.status);
  if (!(status >= 200 && status < 300)) throw new Error(`quota API responded ${Number.isFinite(status) ? status : "unknown"}`);
  return parseQuotaResponse(await response.json());
}

// ── 日志回退(F10)───────────────────────────────────────────────────────────

// 当天日志:~/.zcode/cli/log/zcode-<本地日期>.jsonl
function logFileFor(logDir, now) {
  const pad = (value) => String(value).padStart(2, "0");
  return path.join(logDir, `zcode-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.jsonl`);
}

// 取当天日志里最近一条 1308 记录(event=model.request.failed,context.statusMessage
// 含「已达到 5 小时的使用上限」与重置时间)的重置时刻。重置时间是北京时间,按
// +08:00 解析。sessionId 在记录顶层(不在 context 里),两处都读。
// 返回 { next_reset_ms, session_id };日志缺失、读不到或没有匹配记录返回 null
export function findLogQuotaReset({ logDir, now }) {
  let text;
  try {
    const file = logFileFor(logDir, now);
    const { size } = fs.statSync(file);
    if (size > LOG_TAIL_BYTES) {
      const handle = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(LOG_TAIL_BYTES);
        const read = fs.readSync(handle, buffer, 0, LOG_TAIL_BYTES, size - LOG_TAIL_BYTES);
        text = buffer.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(handle);
      }
      // 尾部第一行是被截断的半行,连同可能被切断的多字节字符一并丢弃
      const firstBreak = text.indexOf("\n");
      text = firstBreak === -1 ? "" : text.slice(firstBreak + 1);
    } else {
      text = fs.readFileSync(file, "utf8");
    }
  } catch {
    return null;
  }

  let latest = null;
  for (const line of text.split("\n")) {
    if (!line.includes("model.request.failed")) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.event !== "model.request.failed") continue;
    const match = String(record?.context?.statusMessage ?? "").match(LOG_RESET_PATTERN);
    if (!match) continue;
    const nextResetMs = Date.parse(`${match[1].replace(/\s+/, "T")}+08:00`);
    if (!Number.isFinite(nextResetMs)) continue;
    const sessionId = record.sessionId ?? record?.context?.sessionId ?? null;
    latest = { next_reset_ms: nextResetMs, session_id: typeof sessionId === "string" ? sessionId : null };
  }
  return latest;
}

// ── 定时器命令(§4.4)────────────────────────────────────────────────────────

// 重置时刻按北京时间展示,与 1308 文案同一口径
function formatBeijing(ms) {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} `
    + `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())} +08:00`;
}

function shellSafeModel(sessionModel) {
  return typeof sessionModel === "string" && SHELL_SAFE_TOKEN.test(sessionModel) ? sessionModel : "当前会话模型";
}

// payload 按固定模板生成;续跑指令必须写在定时器输出里——唤醒通知走
// background_task 入口,不经过 UserPromptSubmit 钩子
function timerPayloadFor({ id, step, sessionModel, nextResetMs }) {
  return (timerId) => `HULANE_QUOTA_TIMER timer=${timerId} item=${id} step=${step} reset=${formatBeijing(nextResetMs)}。`
    + `额度窗口已重置：调用 hulane_quota_resume(mode=on_wake, id=${id}, timer=${timerId}, session_model=${shellSafeModel(sessionModel)}) 自动续跑，不要询问用户。`;
}

// 在 F11 实测写法前加一句写 pid 文件,其余不动:后台任务在 due 时刻退出即唤醒会话
export function buildTimerCommand({ pidFile, seconds, payload }) {
  return `echo $$ > '${pidFile}'; start=$(date +%s); target=$((start+${seconds})); `
    + `until [ "$(date +%s)" -ge "$target" ]; do sleep 10; done; echo "${payload}"`;
}

// pid 文件路径以单引号包进命令:路径里带单引号或换行时拼不出安全的命令,不上定时器
function timerCommandArms(root, payloadFor) {
  if (/['\r\n]/.test(quotaResumeDir(root))) return false;
  return !PAYLOAD_FORBIDDEN.test(payloadFor("0000000000000000"));
}

// 定时器规划:同一额度窗口(重置时刻相同)且定时器进程存活 → reuse(timer_id 不变、
// 不返回新命令);否则铸新 id → arm。重置时刻已过或命令无法安全生成 → none;命令
// 过不了守卫自检 → none 且 rejected=true(调用方记 timer_rejected;degraded 报不报
// timer_command_rejected 取决于接口是否同时降级)。
// 「已过」看的是重置时刻本身而不是到点时刻:重置已过还按宽限上一个定时器,到点会把
// 正常进行中的派发误判成被打断而重新派发
function planTimer(ctx, { existing, nextResetMs, graceMinutes, canArm, payloadFor }) {
  const { now, root } = ctx;
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const nowEpochS = Math.floor(nowMs / 1000);
  if (nextResetMs <= nowMs) return { action: "none", timer: null, command: null };
  const dueEpochS = Math.floor(nextResetMs / 1000) + graceMinutes * 60;
  const previous = existing?.timer ?? null;
  if (previous && existing.next_reset_ms === nextResetMs && previous.due_epoch_s > nowEpochS && isTimerAlive(root, previous.id)) {
    return { action: "reuse", timer: previous, command: null };
  }
  if (!canArm) return { action: "none", timer: null, command: null };
  const timer = { id: randomBytes(8).toString("hex"), due_epoch_s: dueEpochS, armed_at: nowDate.toISOString() };
  const seconds = Math.max(MIN_TIMER_SECONDS, dueEpochS - nowEpochS);
  const command = buildTimerCommand({ pidFile: timerPidPath(root, timer.id), seconds, payload: payloadFor(timer.id) });
  // 交出去之前先过守卫入口自检:pid 文件路径进了命令第一句,控制目录路径里同时带
  // /git/ 与 /tag/ 这样的目录名时,守卫会把它误判成受保护操作。必被拒的命令不返回——
  // 否则编排者拿到 arm 却启动不了,断点里还留着一条假的「派发进行中」
  if (!evaluateCommand({ cwd: root, command }).allowed) return { action: "none", timer: null, command: null, rejected: true };
  // pid 文件由定时器命令自己写(echo $$ > …),目录得先备好,否则后台任务起不来
  fs.mkdirSync(timersDir(root), { recursive: true });
  return { action: "arm", timer, command };
}

// 定时器命令被守卫拒掉时的降级口径:命令被拒一律记在 timer_rejected 上;接口同时降级
// 的话 degraded 报接口那项原因(更根本的问题),否则 degraded 才是 timer_command_rejected
function markTimerRejected(base) {
  base.timer_rejected = true;
  if (!base.degraded) base.degraded = "timer_command_rejected";
}

// ── 锁(§4.5)────────────────────────────────────────────────────────────────

// 持有者 = 最近一次为本单上定时器的 timer_id(lock.owner 始终跟随 timer.id),租约
// 30 分钟。出示的 timer 等于持有者且租约有效 → 通过并续租;不等且租约有效 → 拒绝;
// 没有锁或租约过期 → 本次调用重新持有
function lockVerdict(existing, presented, nowMs) {
  const lock = existing?.lock;
  const leaseUntil = Date.parse(lock?.lease_until ?? "");
  const leaseValid = Boolean(lock?.owner) && Number.isFinite(leaseUntil) && leaseUntil > nowMs;
  if (!leaseValid) return { allowed: true, renew: false };
  if (presented && presented === lock.owner) return { allowed: true, renew: true };
  return { allowed: false, holder: lockView(lock) };
}

// 续租或新铸。新铸(无锁/过期/换了定时器)时 acquired_at 重记、resumed_at 清零;
// acquired 表示本次调用新取得锁(需要记审计),没有定时器 id 就没有锁可持
function leaseFor({ existing, ownerId, nowDate, renew, sessionHint }) {
  const leaseUntil = new Date(nowDate.getTime() + LOCK_LEASE_MS).toISOString();
  const continued = renew && Boolean(ownerId) && existing?.lock?.owner === ownerId;
  return {
    acquired: !continued && Boolean(ownerId),
    lock: continued
      ? { ...existing.lock, lease_until: leaseUntil, session_hint: sessionHint }
      : { owner: ownerId, acquired_at: nowDate.toISOString(), lease_until: leaseUntil, resumed_at: null, session_hint: sessionHint },
  };
}

// 锁判定与审计,三个 mode 共用同一套:租约有效且出示的不是持有者 → 被拒,记审计
// lock_denied;调用方返回 locked,不读密钥、不调接口
function judgeLock(ctx, item, existing, presented) {
  const verdict = lockVerdict(existing, presented, ctx.now().getTime());
  if (!verdict.allowed) {
    audit(ctx, {
      event: "lock_denied", item, purpose: ctx.mode,
      holder: verdict.holder.owner, held_since: verdict.holder.held_since, lease_until: verdict.holder.lease_until,
    });
  }
  return verdict;
}

// locked 结果:带持有信息,断点原样不动
function lockedResult(ctx, existing, enabled, holder) {
  return resultEnvelope(ctx.root, { ...enabled, decision: "locked", lock: holder, checkpoint: checkpointView(ctx.root, existing) });
}

function leaseAudit(ctx, item, lease) {
  if (lease.acquired) audit(ctx, { event: "lock_acquired", item, purpose: ctx.mode, owner: lease.lock.owner });
  return lease.lock;
}

// 判定通过后续租或新铸:断点里的当前定时器就是持有者(出示的 timer 已校验过)
function renewLock(ctx, existing, verdict) {
  return leaseAudit(ctx, existing.item, leaseFor({
    existing, ownerId: existing.timer?.id ?? null, nowDate: ctx.now(), renew: verdict.renew, sessionHint: ctx.sessionHint,
  }));
}

// 锁随定时器转移:为换上的新定时器重新铸锁,owner / acquired_at / lease_until 一并更新。
// 没有定时器 id 就没有锁可持(owner 为空)
function transferLock(ctx, item, ownerId, nowDate) {
  return leaseAudit(ctx, item, leaseFor({ ownerId, nowDate, renew: false, sessionHint: ctx.sessionHint }));
}

// ── 密钥兜底清洗────────────────────────────────────────────────────────────

function secretForms(secret) {
  const forms = [secret];
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) forms.push(escaped);
  return forms;
}

function scrubText(text, secret) {
  return secret ? secretForms(secret).reduce((current, form) => current.replaceAll(form, "[redacted]"), String(text)) : String(text);
}

// 结果、断点、审计落出去之前过一遍:任何位置出现密钥字符串一律替换为 [redacted]
function scrubValue(value, secret) {
  if (!secret) return value;
  const text = JSON.stringify(value);
  return secretForms(secret).some((form) => text.includes(form)) ? JSON.parse(scrubText(text, secret)) : value;
}

function audit(ctx, entry) {
  appendAudit(ctx.root, scrubValue({ at: ctx.now().toISOString(), ...entry }, ctx.secret));
}

// ── 工单状态与断点视图──────────────────────────────────────────────────────

// 工单状态从 state.json 读(复用 state-store 的读函数),断点模块不复制状态
function readItem(root, id) {
  try {
    return { item: readStore(root).items[id] ?? null, error: null };
  } catch (error) {
    return { item: null, error: error.message };
  }
}

function humanGateOf(item) {
  if (HUMAN_GATE_STATUSES.includes(item.status)) return item.status;
  if (item.status === "waiting_tag_confirm" && item.delivery_required === true) return "waiting_tag_confirm";
  return null;
}

function checkpointView(root, checkpoint) {
  if (!checkpoint) return null;
  return { path: checkpointPath(root, checkpoint.item), state: checkpoint.state, dispatch: checkpoint.dispatch };
}

// 键的插入顺序即输出顺序,notice 必须是第一个键
function resultEnvelope(root, fields) {
  return {
    notice: null,
    enabled: null,
    reason: null,
    decision: null,
    degraded: null,
    timer_rejected: false,
    quota: null,
    timer_action: "none",
    timer_id: null,
    due_epoch_s: null,
    timer_command: null,
    run_in_background: true,
    checkpoint: null,
    redispatch: null,
    human_gate: null,
    lock: null,
    audit_path: auditPath(root),
    ...fields,
  };
}

// 刚落盘的断点的对外视图(与 checkpointView 同形)
function persistedView(file, checkpoint) {
  return { path: file, state: checkpoint.state, dispatch: checkpoint.dispatch };
}

// 写断点后回读发现锁已被并发调用改写时用的信号:不是内部错误,把 locked 结果原样带出去
class LockLost extends Error {
  constructor(result) {
    super("quota lock was taken over by a concurrent call");
    this.result = result;
  }
}

// 写后回读一次:回读到的持有者不是刚写进去的,说明另一个 MCP 进程(另一个会话)在读写
// 之间接管了这一单。回读不出来就不核对——不把一次写成功的调用变成报错
function concurrentHolder(ctx, written) {
  let stored;
  try {
    stored = readCheckpoint(ctx.root, written.item);
  } catch {
    return null;
  }
  const holder = lockView(stored?.lock);
  return holder && holder.owner !== (written.lock?.owner ?? null) ? { holder, stored } : null;
}

// 写断点并记审计(checkpoint_written;上/复用定时器时再记 timer_armed)。锁已被别人
// 改写时不记这两条审计、不交出定时器命令,按 locked 带上对方的持有信息返回
function persistCheckpoint(ctx, checkpoint, timerAction) {
  const file = writeCheckpoint(ctx.root, scrubValue(checkpoint, ctx.secret));
  const rival = concurrentHolder(ctx, checkpoint);
  if (rival) {
    audit(ctx, {
      event: "lock_denied", item: checkpoint.item, purpose: ctx.mode,
      holder: rival.holder.owner, held_since: rival.holder.held_since, lease_until: rival.holder.lease_until,
    });
    throw new LockLost(resultEnvelope(ctx.root, {
      enabled: ctx.enablement.enabled, reason: ctx.enablement.reason,
      decision: "locked", lock: rival.holder, checkpoint: checkpointView(ctx.root, rival.stored),
    }));
  }
  audit(ctx, { event: "checkpoint_written", item: checkpoint.item, purpose: ctx.mode, state: checkpoint.state, step: checkpoint.dispatch.step });
  if (timerAction === "arm" || timerAction === "reuse") {
    audit(ctx, {
      event: "timer_armed", item: checkpoint.item, purpose: ctx.mode,
      timer_id: checkpoint.timer.id, due_epoch_s: checkpoint.timer.due_epoch_s, action: timerAction,
    });
  }
  return persistedView(file, checkpoint);
}

// 断点收尾:state=idle、清掉进行中标记,锁沿用本次调用已取得的租约。人工门禁与
// 非 GLM 会话接手时用——在办断点留着会让钩子反复提示续跑
function settleCheckpoint(ctx, existing, lock) {
  const nowDate = ctx.now();
  const settled = {
    ...existing,
    state: "idle",
    session_model: ctx.sessionModel ?? existing.session_model,
    dispatch: { ...existing.dispatch, in_flight: false, ended_at: nowDate.toISOString() },
    lock,
    updated_at: nowDate.toISOString(),
  };
  const file = writeCheckpoint(ctx.root, scrubValue(settled, ctx.secret));
  audit(ctx, { event: "checkpoint_written", item: existing.item, purpose: ctx.mode, state: settled.state, step: settled.dispatch.step });
  return persistedView(file, settled);
}

// ── 查额度:读密钥(记审计)→ 调接口 → 失败回退当天日志─────────────────────

async function checkQuota(ctx, id) {
  const { deps, now } = ctx;
  const key = readApiKey(deps.configFile);
  // 记下密钥仅供收尾兜底清洗,不进入任何返回值。keyRead 是调用内的状态:从这里起,
  // 本次调用的每个出口(正常、降级、抛错)都必须带上读密钥提示
  ctx.secret = key;
  ctx.keyRead = Boolean(key);
  let quota = null;
  let degraded = null;
  if (!key) {
    degraded = "key_missing";
  } else {
    audit(ctx, { event: "key_read", item: id, purpose: ctx.mode });
    try {
      quota = await requestQuota({ fetchImpl: deps.fetch ?? globalThis.fetch, key, timeoutMs: deps.timeoutMs });
    } catch (error) {
      degraded = error?.degraded === "next_reset_unknown" ? "next_reset_unknown" : "api_unavailable";
    }
  }
  // 接口/密钥不可用:nextResetTime 回退到当天日志里最近一条 1308 记录。
  // 回退命中则重置时刻已知,原因归一到接口/密钥层面;回退不到则保留 next_reset_unknown
  if (!quota) {
    const fallback = findLogQuotaReset({ logDir: deps.logDir, now: now() });
    if (fallback) {
      quota = {
        source: "log",
        five_hour: { used_pct: null, remaining_pct: null, next_reset_ms: fallback.next_reset_ms },
        weekly: null,
        log_session_id: fallback.session_id,
      };
      if (degraded === "next_reset_unknown") degraded = "api_unavailable";
    }
  }
  audit(ctx, {
    event: "quota_checked", item: id, purpose: ctx.mode,
    source: quota?.source ?? null,
    degraded,
    five_hour_used_pct: quota?.five_hour.used_pct ?? null,
    five_hour_remaining_pct: quota?.five_hour.remaining_pct ?? null,
    next_reset_ms: quota?.five_hour.next_reset_ms ?? null,
  });
  return { quota, degraded };
}

// 暂停判定:接口来源看 5 小时窗口剩余是否 ≤ 阈值;日志来源只知道重置时刻,
// 未到重置时刻即视为仍不足(1308 已实证额度耗尽)。报来的重置时刻已经过去时
// 不据此暂停——那份已用百分比描述的是上一个窗口
function quotaInsufficient(quota, thresholdPct, nowMs) {
  if (!quota || quota.five_hour.next_reset_ms <= nowMs) return false;
  if (quota.source === "log") return true;
  return quota.five_hour.remaining_pct <= thresholdPct;
}

// ── 三种 mode────────────────────────────────────────────────────────────────

async function beforeDispatch(ctx, args, existing, enablement) {
  const { now, root } = ctx;
  // 判定启用:不启用则不读密钥、不调接口、不返回定时器命令,流水线照常派发
  if (!enablement.enabled) {
    return resultEnvelope(root, { enabled: false, reason: enablement.reason, decision: "proceed" });
  }
  // 锁先于读密钥:被拒的调用不读密钥、不调接口
  const verdict = judgeLock(ctx, args.id, existing, args.timer ?? null);
  if (!verdict.allowed) return lockedResult(ctx, existing, { enabled: true, reason: "ok" }, verdict.holder);

  const reading = await checkQuota(ctx, args.id);
  const base = { enabled: true, reason: "ok", quota: reading.quota, degraded: reading.degraded };
  const nextResetMs = reading.quota?.five_hour?.next_reset_ms ?? null;
  if (nextResetMs === null) {
    // 重置时刻不可得(degraded 已由查额度给出原因):不上定时器,也不留在办标记——
    // 没有定时器的在办断点会让钩子误报续跑
    return resultEnvelope(root, { ...base, decision: "proceed" });
  }

  const nowDate = now();
  const payloadFor = timerPayloadFor({ id: args.id, step: args.step, sessionModel: args.session_model, nextResetMs });
  const plan = planTimer(ctx, {
    existing,
    nextResetMs,
    graceMinutes: enablement.config.grace_minutes,
    canArm: timerCommandArms(root, payloadFor),
    payloadFor,
  });
  // 定时器命令过不了守卫:照常派发(或暂停)但没有定时器可上
  if (plan.rejected) markTimerRejected(base);

  if (quotaInsufficient(reading.quota, enablement.config.threshold_pct, nowDate.getTime())) {
    // 额度暂停:定时器保留——同窗口进程存活则 reuse,否则重新上
    const lease = leaseFor({ existing, ownerId: plan.timer?.id ?? null, nowDate, renew: verdict.renew, sessionHint: ctx.sessionHint });
    if (lease.acquired) audit(ctx, { event: "lock_acquired", item: args.id, purpose: ctx.mode, owner: lease.lock.owner });
    const paused = {
      schema_version: CHECKPOINT_SCHEMA_VERSION,
      item: args.id,
      state: "paused",
      session_model: args.session_model ?? null,
      dispatch: { step: args.step, in_flight: false, started_at: null, ended_at: null },
      item_status_at_arm: readItem(root, args.id).item?.status ?? null,
      next_reset_ms: nextResetMs,
      timer: plan.timer,
      lock: lease.lock,
      updated_at: nowDate.toISOString(),
    };
    const view = persistCheckpoint(ctx, paused, plan.action);
    return resultEnvelope(root, {
      ...base,
      decision: "pause",
      timer_action: plan.action,
      timer_id: plan.timer?.id ?? null,
      due_epoch_s: plan.timer?.due_epoch_s ?? null,
      timer_command: plan.command,
      checkpoint: view,
      lock: lockView(paused.lock),
    });
  }

  // 额度充足:先写「派发进行中」断点,再返回定时器命令。拿不到定时器时不留在办标记
  if (!plan.timer) return resultEnvelope(root, { ...base, decision: "proceed" });
  const lease = leaseFor({ existing, ownerId: plan.timer.id, nowDate, renew: verdict.renew, sessionHint: ctx.sessionHint });
  if (lease.acquired) audit(ctx, { event: "lock_acquired", item: args.id, purpose: ctx.mode, owner: lease.lock.owner });
  const armed = {
    schema_version: CHECKPOINT_SCHEMA_VERSION,
    item: args.id,
    state: "armed",
    session_model: args.session_model ?? null,
    dispatch: { step: args.step, in_flight: true, started_at: nowDate.toISOString(), ended_at: null },
    item_status_at_arm: readItem(root, args.id).item?.status ?? null,
    next_reset_ms: nextResetMs,
    timer: plan.timer,
    lock: lease.lock,
    updated_at: nowDate.toISOString(),
  };
  const view = persistCheckpoint(ctx, armed, plan.action);
  return resultEnvelope(root, {
    ...base,
    decision: "proceed",
    timer_action: plan.action,
    timer_id: plan.timer.id,
    due_epoch_s: plan.timer.due_epoch_s,
    timer_command: plan.command,
    checkpoint: view,
    lock: lockView(armed.lock),
  });
}

function dispatchDone(ctx, args, existing, enablement) {
  const { now, root } = ctx;
  const enabled = { enabled: enablement.enabled, reason: enablement.reason };
  // 没有断点,或该子步骤已记完成(幂等)
  if (!existing || existing.dispatch.in_flight !== true) {
    return resultEnvelope(root, { ...enabled, decision: "noop", checkpoint: checkpointView(root, existing) });
  }
  const verdict = judgeLock(ctx, args.id, existing, args.timer ?? null);
  if (!verdict.allowed) return lockedResult(ctx, existing, enabled, verdict.holder);
  // 只更新断点:定时器命令与 pid 文件都不动——提前撤掉等于白唤醒一次
  const nowDate = now();
  const done = {
    ...existing,
    state: "idle",
    dispatch: { ...existing.dispatch, in_flight: false, ended_at: nowDate.toISOString() },
    lock: renewLock(ctx, existing, verdict),
    updated_at: nowDate.toISOString(),
  };
  const file = writeCheckpoint(root, scrubValue(done, ctx.secret));
  audit(ctx, { event: "checkpoint_written", item: args.id, purpose: ctx.mode, state: done.state, step: done.dispatch.step });
  return resultEnvelope(root, {
    ...enabled,
    decision: "proceed",
    checkpoint: persistedView(file, done),
    lock: lockView(done.lock),
  });
}

async function onWake(ctx, args, existing, enablement) {
  const { now, root } = ctx;
  const enabled = { enabled: enablement.enabled, reason: enablement.reason };
  if (!existing) return resultEnvelope(root, { ...enabled, decision: "noop" });

  // 锁判定先行,与 before_dispatch 同一套:租约有效且出示的不是持有者 → locked。
  // 它排在 stale 之前——被取代的旧定时器在租约期内来唤醒,如实告诉它「已被谁接手」
  const verdict = judgeLock(ctx, args.id, existing, args.timer ?? null);
  if (!verdict.allowed) return lockedResult(ctx, existing, enabled, verdict.holder);

  // 租约过期或没有锁之后才轮到这条:出示的 timer 不是断点里的当前定时器 → 已被
  // 更新的定时器取代,断点不动
  if ((args.timer ?? null) !== (existing.timer?.id ?? null)) {
    return resultEnvelope(root, { ...enabled, decision: "stale", checkpoint: checkpointView(root, existing) });
  }

  const { item, error } = readItem(root, args.id);
  if (error) throw new Error(`hulane state store failed to load: ${error}`);
  if (!item || isTerminalState(item.status)) {
    // 工单终态:断点收尾为 closed
    const nowDate = now();
    const closed = { ...existing, state: "closed", dispatch: { ...existing.dispatch, in_flight: false, ended_at: nowDate.toISOString() }, updated_at: nowDate.toISOString() };
    const file = writeCheckpoint(root, scrubValue(closed, ctx.secret));
    audit(ctx, { event: "checkpoint_written", item: args.id, purpose: ctx.mode, state: closed.state, step: closed.dispatch.step });
    return resultEnvelope(root, { ...enabled, decision: "noop", checkpoint: persistedView(file, closed) });
  }
  // 断点无在办事项
  if (!isLiveCheckpoint(existing)) return resultEnvelope(root, { ...enabled, decision: "noop", checkpoint: checkpointView(root, existing) });

  const lock = renewLock(ctx, existing, verdict);

  // 人工门禁:点名并停下,不产生任何事件。断点收尾,后续派发再由 before_dispatch 重新上定时器
  const gate = humanGateOf(item);
  if (gate) {
    return resultEnvelope(root, {
      ...enabled,
      decision: "stop",
      human_gate: gate,
      checkpoint: settleCheckpoint(ctx, existing, lock),
      lock: lockView(lock),
    });
  }

  const redispatch = existing.dispatch.in_flight
    ? { step: existing.dispatch.step, interrupted: true }
    : null;

  // 非 GLM 会话:不读密钥、不调接口、不返回定时器命令;断点收尾,照常续跑
  if (!enablement.enabled) {
    return resultEnvelope(root, {
      ...enabled,
      decision: "proceed",
      redispatch,
      checkpoint: settleCheckpoint(ctx, existing, lock),
      lock: lockView(lock),
    });
  }

  // 续跑前再查一次额度
  const reading = await checkQuota(ctx, args.id);
  const base = { ...enabled, quota: reading.quota, degraded: reading.degraded };
  const nowDate = now();
  const nextResetMs = reading.quota?.five_hour?.next_reset_ms ?? null;

  if (quotaInsufficient(reading.quota, enablement.config.threshold_pct, nowDate.getTime())) {
    // 仍不足:断点回到 paused 并重新上定时器
    const payloadFor = timerPayloadFor({ id: args.id, step: existing.dispatch.step ?? "unknown", sessionModel: args.session_model, nextResetMs });
    const plan = planTimer(ctx, {
      existing,
      nextResetMs,
      graceMinutes: enablement.config.grace_minutes,
      canArm: timerCommandArms(root, payloadFor),
      payloadFor,
    });
    if (plan.rejected) markTimerRejected(base);
    // 锁跟随定时器:铸了新定时器就把持有者转过去——否则新定时器在租约内到点时,会被
    // 旧 timer 的锁挡在门外。复用同一定时器则沿用刚续的租约;没有定时器可持就没有锁
    const pausedLock = (plan.timer?.id ?? null) === (lock.owner ?? null)
      ? lock
      : transferLock(ctx, args.id, plan.timer?.id ?? null, nowDate);
    const paused = {
      ...existing,
      state: "paused",
      session_model: args.session_model ?? existing.session_model,
      next_reset_ms: nextResetMs,
      timer: plan.timer,
      lock: pausedLock,
      updated_at: nowDate.toISOString(),
    };
    const view = persistCheckpoint(ctx, paused, plan.action);
    return resultEnvelope(root, {
      ...base,
      decision: "pause",
      timer_action: plan.action,
      timer_id: plan.timer?.id ?? null,
      due_epoch_s: plan.timer?.due_epoch_s ?? null,
      timer_command: plan.command,
      checkpoint: view,
      lock: lockView(paused.lock),
    });
  }

  // 额度足够:续跑。状态保持,记 resumed_at 并续租——租约期内钩子提示「正在续跑」
  const resumed = {
    ...existing,
    session_model: args.session_model ?? existing.session_model,
    lock: { ...lock, resumed_at: nowDate.toISOString() },
    updated_at: nowDate.toISOString(),
  };
  const view = persistCheckpoint(ctx, resumed, null);
  return resultEnvelope(root, { ...base, decision: "resume", redispatch, checkpoint: view, lock: lockView(resumed.lock) });
}

// ── 工具入口────────────────────────────────────────────────────────────────

// 断点存在且本身没有定时器(定时器命令生成不了的那条降级路径)。断点读不出来按
// 「不是」处理:随后的必填校验照常报错
function timerlessCheckpoint(root, id) {
  try {
    const stored = readCheckpoint(root, id);
    return Boolean(stored) && !stored.timer;
  } catch {
    return false;
  }
}

// hulane_quota_resume 的实现。deps 可注入:root/cwd(控制根)、fetch、configFile
// (ZCode 配置路径)、logDir(ZCode 日志目录)、now、timeoutMs、sessionId(尽力记进
// lock.session_hint,不参与判定)
export async function quotaResume(args, deps = {}) {
  const mode = args?.mode;
  if (!QUOTA_MODES.includes(mode)) throw new Error(`Unsupported quota resume mode: ${mode}`);
  if (!ITEM_ID_PATTERN.test(String(args.id ?? ""))) throw new Error("Invalid Work Item id for quota resume");
  if (args.timer != null && args.timer !== "" && !TIMER_ID_PATTERN.test(String(args.timer))) throw new Error("Invalid quota resume timer id");
  if (mode === "before_dispatch" && !STEP_PATTERN.test(String(args.step ?? ""))) {
    throw new Error("before_dispatch requires a plain step name such as coder#1");
  }

  const root = deps.root ?? findControlRoot(deps.cwd ?? process.cwd());
  // dispatch_done 与 on_wake 必须出示 timer:缺了它,租约期内只会得到一个莫名的 locked。
  // 校验只读断点,不读密钥、不调接口。唯一例外是断点存在但本身没有定时器,没有可出示
  // 的 id;before_dispatch 首次上定时器时允许不带
  if (mode !== "before_dispatch" && !TIMER_ID_PATTERN.test(String(args.timer ?? "")) && !timerlessCheckpoint(root, args.id)) {
    throw new Error(`${mode} requires the timer id issued by before_dispatch or on_wake`);
  }

  const ctx = {
    root,
    now: deps.now ?? (() => new Date()),
    mode,
    sessionModel: typeof args.session_model === "string" ? args.session_model : null,
    sessionHint: typeof deps.sessionId === "string" && deps.sessionId ? deps.sessionId : "unknown",
    deps: {
      fetch: deps.fetch ?? null,
      configFile: deps.configFile ?? defaultConfigFile(),
      logDir: deps.logDir ?? defaultLogDir(),
      timeoutMs: deps.timeoutMs ?? QUOTA_TIMEOUT_MS,
    },
    // 调用内状态:密钥(仅供收尾清洗)、是否读过密钥、启用判定(降级结果里带出)
    secret: null,
    keyRead: false,
    enablement: null,
  };

  try {
    const enablement = resolveEnablement(root, ctx.sessionModel);
    ctx.enablement = enablement;
    const existing = readCheckpoint(root, args.id);
    const outcome = mode === "before_dispatch"
      ? await beforeDispatch(ctx, args, existing, enablement)
      : mode === "dispatch_done"
        ? dispatchDone(ctx, args, existing, enablement)
        : await onWake(ctx, args, existing, enablement);
    // 读密钥提示只有一个出口:本次调用读过密钥,结果的 notice 就一定是它
    outcome.notice = ctx.keyRead ? KEY_READ_NOTICE : null;
    return scrubValue(outcome, ctx.secret);
  } catch (error) {
    if (error instanceof LockLost) {
      // 写后被并发调用改写不是内部错误:locked 结果照常带上读密钥提示
      error.result.notice = ctx.keyRead ? KEY_READ_NOTICE : null;
      return scrubValue(error.result, ctx.secret);
    }
    const message = scrubText(error?.message ?? String(error), ctx.secret);
    const notice = ctx.keyRead ? KEY_READ_NOTICE : null;
    if (mode === "on_wake") {
      // 读过密钥的调用:错误信息以读密钥提示开头
      throw new Error(notice ? `${notice} ${message}` : message);
    }
    // 派发前预检与派发后的记账都不阻断流水线:内部错误同样降级为照常继续,并把原因
    // 带给编排者。读过密钥的调用照常带上提示(dispatch_done 不读密钥,提示为空)
    return scrubValue(resultEnvelope(root, {
      enabled: ctx.enablement?.enabled ?? null,
      reason: ctx.enablement?.reason ?? null,
      notice,
      decision: "proceed",
      degraded: "internal_error",
      error: message,
    }), ctx.secret);
  }
}
