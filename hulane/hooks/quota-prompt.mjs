#!/usr/bin/env node

// UserPromptSubmit 薄入口(REQ-17):只读控制目录下的额度续跑断点并拼接提示。
// 只 import store 模块——不读密钥、不调额度接口、不联网。任何异常都退出码 0
// 且输出里没有 decision(绝不拦截用户输入)。提示走 hookSpecificOutput.
// additionalContext(systemMessage 对非 Stop 事件不进界面,只作拦截原因)。

import process from "node:process";
import { findControlRoot } from "../scripts/lib/state-store.mjs";
import { quotaResumeHint } from "../scripts/lib/quota-resume-store.mjs";

async function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw || "{}");
  const hint = quotaResumeHint(findControlRoot(input.cwd ?? process.cwd()));
  if (!hint) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: input.hook_event_name ?? "UserPromptSubmit",
      additionalContext: hint,
    },
  }));
}

main().catch(() => {
  // 断点读取失败时静默放行:不拦截输入,也不输出任何内容
});
