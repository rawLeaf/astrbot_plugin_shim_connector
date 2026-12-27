// 运行时数据路径解析（耗费 / 健康分 / 探测结果 / 被拒请求 / 账号池）。
//
// 这些数据需要跨重启保留，必须落在 AstrBot 官方插件数据目录：
//   <data>/plugin_data/astrbot_plugin_shim_connector/
// 不能写进插件安装目录（更新会被覆盖，审计时也无法区分代码和用户数据）。
//
// 优先级：
//   1. 显式环境变量（由 main.py 启动 shim 时注入）
//   2. ASTRBOT_CONFIG 推导：<data>/plugin_data/<插件名>/
//   3. 插件部署位置推导：<data>/plugins/<插件名>/shims/ → <data>/plugin_data/<插件名>/
//   4. 系统临时目录（仅当官方目录不可写）

import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

export const PLUGIN_NAME = "astrbot_plugin_shim_connector";

let cachedBase = "";

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** 官方插件数据目录（绝对路径）。 */
export function pluginDataDir() {
  if (cachedBase) return cachedBase;

  const explicit = (process.env.SHIM_PLUGIN_DATA_DIR || "").trim();
  if (explicit) {
    const dir = resolve(explicit);
    if (ensureDir(dir)) {
      cachedBase = dir;
      return cachedBase;
    }
  }

  // ASTRBOT_CONFIG = <data>/cmd_config.json
  const ac = (process.env.ASTRBOT_CONFIG || "").trim();
  if (ac) {
    const dir = join(dirname(resolve(ac)), "plugin_data", PLUGIN_NAME);
    if (ensureDir(dir)) {
      cachedBase = dir;
      return cachedBase;
    }
  }

  // <data>/plugins/<插件名>/shims/_runtime-data.mjs
  const here = dirname(fileURLToPath(import.meta.url));
  const pluginDir = dirname(here);
  if (dirname(pluginDir).toLowerCase().endsWith("plugins") ||
      dirname(pluginDir).split(/[\\/]/).pop().toLowerCase() === "plugins") {
    const dir = join(dirname(dirname(pluginDir)), "plugin_data", PLUGIN_NAME);
    if (ensureDir(dir)) {
      cachedBase = dir;
      return cachedBase;
    }
  }

  // 官方目录不可写时最后兜底到系统临时目录，绝不写回安装目录
  const fb = join(tmpdir(), PLUGIN_NAME);
  mkdirSync(fb, { recursive: true });
  cachedBase = fb;
  return cachedBase;
}

/** 运行时数据文件路径。envKey 优先，默认 <plugin_data>/<filename>。 */
export function dataFile(envKey, filename) {
  const raw = (process.env[envKey] || "").trim();
  const file = raw ? resolve(raw) : join(pluginDataDir(), filename);
  ensureDir(dirname(file));
  return file;
}

/** 运行时数据子目录（账号池 vault 等）。 */
export function dataDir(envKey, subdir) {
  const raw = (process.env[envKey] || "").trim();
  const dir = raw ? resolve(raw) : join(pluginDataDir(), subdir);
  ensureDir(dir);
  return dir;
}
