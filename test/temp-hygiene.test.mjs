// BUG-22 临时目录卫生总账:逐套件在隔离沙箱里真实重跑,断言该套件对系统临时目录
// 的 hulane-* 条目净增为 0(套件只能清理本进程自己创建的目录)。
// 计数方式:把子进程的 TMPDIR 指到一个空沙箱目录,套件经 os.tmpdir() 建的所有
// 目录都落在沙箱里——跑完沙箱必须一个 hulane-* 条目都不剩。这样计数不受并行
// 测试文件与历史残留干扰,每套件的责任归属精确到用例文件。
// 变异自查:去掉任一套件的 after 清理钩子,本文件对应用例即红。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));

// 被审计的套件 = test/ 下全部套件文件(含子目录,与 node --test 的递归发现同口径),
// 排除本文件自身与 helpers 夹具目录
const suites = fs.readdirSync(testDir, { recursive: true })
  .filter((name) => name.endsWith(".test.mjs"))
  .filter((name) => name !== "temp-hygiene.test.mjs")
  .filter((name) => !name.startsWith(`helpers${path.sep}`));

for (const suite of suites) {
  test(`temp hygiene: ${suite} leaves zero hulane-* entries in the system temp directory`, () => {
    // 本用例自己的沙箱,充当子进程的系统临时目录;用例结束时由 finally 收走,
    // 不给真实临时目录添任何净增
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "hulane-hygiene-"));
    try {
      const result = spawnSync(process.execPath, [path.join(testDir, suite)], {
        encoding: "utf8",
        timeout: 180_000,
        env: { ...process.env, TMPDIR: sandbox },
      });
      assert.equal(result.status, 0, `套件 ${suite} 自身未跑绿:\n${result.stdout}\n${result.stderr}`);
      const leftovers = fs.readdirSync(sandbox).filter((name) => name.startsWith("hulane-"));
      assert.deepEqual(
        leftovers,
        [],
        `套件 ${suite} 在系统临时目录净增了 ${leftovers.length} 个 hulane-* 条目(套件只能清理本进程创建的目录): ${leftovers.slice(0, 5).join(", ")}`,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
