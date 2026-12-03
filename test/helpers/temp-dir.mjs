// BUG-22 共享夹具:登记每个测试进程自建的临时目录,供套件的 after 钩子统一清理。
// 只按创建时记录的路径删除,绝不按前缀全局扫删——非本进程创建的目录(并行跑的
// 其他测试进程、历史残留)一概不碰。
// 用法:夹具里用 makeTempDir() 代替裸 mkdtempSync;文件里挂一个
//   after(() => { const dirs = recordedTempDirs(); cleanupTempDirs(); assertTempDirsRemoved(dirs); });
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import test from "node:test";

// 本进程登记的临时目录
const registered = new Set();

// 建一个临时目录并登记;返回值语义与 fs.mkdtempSync 一致(macOS /var 软链是否
// 解析由调用方决定,与既有夹具的写法保持兼容)
export function makeTempDir(prefix) {
  // 夹具约定:前缀一律以 hulane- 开头——temp-hygiene 的「净增为 0」审计只数这个
  // 前缀,不守约定的夹具会漏账,所以在入口把约定与审计口径绑死
  assert.ok(prefix.startsWith("hulane-"), `临时目录前缀必须以 hulane- 开头(与 temp-hygiene 审计口径一致): ${prefix}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registered.add(dir);
  return dir;
}

// 已登记路径的快照;供 after 钩子在清理前留存,用于清理后核验
export function recordedTempDirs() {
  return [...registered];
}

// 按记录路径删除全部登记目录并清空登记;force 保证重复清理、目录已被 rename
// 外移或提前删除时幂等
export function cleanupTempDirs() {
  for (const dir of registered) fs.rmSync(dir, { recursive: true, force: true });
  registered.clear();
}

// 核验钩子:登记目录必须全部消失,套件对系统临时目录的净增才算 0。
// 变异自查:把套件 after 里的 cleanupTempDirs() 去掉,本断言即红。
export function assertTempDirsRemoved(dirs) {
  for (const dir of dirs) {
    assert.equal(fs.existsSync(dir), false, `临时目录未被清理: ${dir}`);
  }
}

// node --test 的默认发现模式会把 test/ 下所有 .mjs 当测试文件执行,本模块被这么
// 执行时注册一条占位用例,保证 0 用例文件在不同调用方式(默认发现 / 显式给路径)
// 下不再出现过与挂行为不一致的问题;被普通 import 时不会触发。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  test("temp-dir helper is a fixture module, not a test suite", () => {});
}
