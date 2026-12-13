#!/usr/bin/env node
// hulane/scripts/hulane-watchdog.mjs — 等待态看护薄 CLI(REQ-29)
//
// argv 解析(--cwd/--item/--kind/--id/--deadline/--ci-run/--ci-repo/--poll-seconds)
// → runWatchdog(核心库)。命令由 hulane_watchdog 工具生成,形态固定:每个 flag
// 恰一个值。启动参数错误输出 `HULANE_WATCHDOG reason=start_failed …` 并退出
// (码 1);运行中的触发/消解/取代退出码一律 0(触发标记即唤醒,后台任务完成
// 即唤醒会话)。环境变量 HULANE_WATCHDOG_GH_BIN 可替换 gh 二进制(仅测试)。

import process from "node:process";
import { findControlRoot } from "./lib/state-store.mjs";
import { WATCHDOG_KINDS, runWatchdog } from "./lib/watchdog.mjs";

const WATCHDOG_ID_PATTERN = /^[0-9a-f]{16}$/;

function startFailed(message) {
  process.stdout.write(`HULANE_WATCHDOG reason=start_failed。看护脚本启动参数错误：${message}\n`);
  process.exitCode = 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag.startsWith("--") || value === undefined) {
      startFailed(`无法解析参数 ${flag}`);
      return;
    }
    const key = flag.slice(2).replaceAll("-", "_");
    if (key in options) {
      startFailed(`参数 ${flag} 重复`);
      return;
    }
    options[key] = value;
  }

  if (!options.cwd) return startFailed("缺少 --cwd");
  if (!options.item) return startFailed("缺少 --item");
  if (!WATCHDOG_KINDS.includes(options.kind)) return startFailed(`不支持的 --kind ${options.kind}`);
  if (!WATCHDOG_ID_PATTERN.test(String(options.id ?? ""))) return startFailed("缺少或非法的 --id(须为 16 位十六进制看护 id)");
  if (options.kind === "ci" && !options.ci_run) return startFailed("kind=ci 缺少 --ci-run");

  let root;
  try {
    root = findControlRoot(options.cwd);
  } catch (error) {
    return startFailed(`无法解析控制根: ${error.message}`);
  }

  let deadlineEpochS = null;
  if (options.deadline !== undefined) {
    deadlineEpochS = Number(options.deadline);
    if (!Number.isFinite(deadlineEpochS)) return startFailed("--deadline 必须是 epoch 秒数值");
  }
  let pollSeconds;
  if (options.poll_seconds !== undefined) {
    pollSeconds = Number(options.poll_seconds);
    if (!Number.isFinite(pollSeconds) || pollSeconds < 1) return startFailed("--poll-seconds 必须是不小于 1 的数值");
  }

  try {
    await runWatchdog({
      root,
      item: options.item,
      kind: options.kind,
      watchdogId: options.id,
      deadlineEpochS,
      ciRunId: options.ci_run ?? null,
      ciRepository: options.ci_repo ?? null,
      pollSeconds,
    });
  } catch (error) {
    // 运行期异常(旁路文件读写失败等):后台任务以非零码退出,stderr 带栈,
    // 不伪造 HULANE_WATCHDOG 触发标记;看护死亡由既有钩子层兜底
    process.stderr.write(`[hulane-watchdog] ${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

main();
