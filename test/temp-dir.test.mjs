// BUG-22 清理夹具自身的钉子用例:清理必须删净登记目录、不碰未登记路径、幂等。
// 变异自查:helpers/temp-dir.mjs 里把 rmSync 循环注释掉,本文件的用例即红。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertTempDirsRemoved, cleanupTempDirs, makeTempDir, recordedTempDirs } from "./helpers/temp-dir.mjs";

test("cleanup removes every recorded temporary directory", () => {
  const dir = makeTempDir("hulane-pin-recorded-");
  assert.equal(fs.existsSync(dir), true); // 夹具自证:目录确实建出来了
  cleanupTempDirs();
  assert.equal(fs.existsSync(dir), false, "登记过的目录清理后必须不存在");
});

test("cleanup never touches directories it did not record", () => {
  // 同前缀的陌生目录(非本夹具登记):清理后必须原样存活——禁止按前缀全局扫删
  const stranger = fs.mkdtempSync(path.join(os.tmpdir(), "hulane-pin-stranger-"));
  try {
    cleanupTempDirs();
    assert.equal(fs.existsSync(stranger), true, "未登记的目录绝不能被清理误删");
  } finally {
    fs.rmSync(stranger, { recursive: true, force: true }); // 用例自己的垃圾自己收
  }
});

test("cleanup is idempotent and tolerates externally removed recorded directories", () => {
  const dir = makeTempDir("hulane-pin-idem-");
  fs.rmSync(dir, { recursive: true, force: true }); // 模拟登记目录已被 rename 外移或提前删掉
  cleanupTempDirs(); // 不得抛错
  cleanupTempDirs(); // 重复调用同样安全
  assert.equal(fs.existsSync(dir), false);
});

test("registry snapshot tracks creation and cleanup clears it", () => {
  const dir = makeTempDir("hulane-pin-snapshot-");
  assert.ok(recordedTempDirs().includes(dir), "新建目录必须进入登记表");
  cleanupTempDirs();
  assert.deepEqual(recordedTempDirs(), [], "清理后登记表必须清空");
});

test("assertTempDirsRemoved fails while a recorded directory still exists", () => {
  const dir = makeTempDir("hulane-pin-assert-");
  assert.throws(() => assertTempDirsRemoved([dir]), /临时目录未被清理/);
  cleanupTempDirs();
  assertTempDirsRemoved([dir]); // 清理后再核验必须通过
});

test("makeTempDir rejects prefixes outside the hulane- convention", () => {
  // hygiene 审计只数 hulane-* 前缀条目:不守约定的前缀必须在 makeTempDir 入口被拒
  assert.throws(() => makeTempDir("foreign-prefix-"), /前缀必须以 hulane- 开头/);
});

// 兜底:本文件任何用例漏收的登记目录,文件跑完后统一清理
after(cleanupTempDirs);
