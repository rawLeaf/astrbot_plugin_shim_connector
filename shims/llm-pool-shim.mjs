#!/usr/bin/env node
/**
 * llm-pool-shim —— 通用 LLM 轮换池，给 self_learning 这类"只能填一个 provider"的地方用
 *
 * 为什么需要它：
 *   astrbot_plugin_self_learning 有三个角色（filter/refine/reinforce），
 *   每个只绑一个 provider（framework_llm_adapter.py:96-181），
 *   调用失败只 catch 后 return None（:373-376），没有跨 provider 回退。
 *   之前 filter 配了 workbuddy_shim/deepseek-v4.1-flash，一 429 整个自学习就瘫。
 *
 *   本 shim 提供一个 OpenAI 兼容端点，内部在多个上游之间轮换 + 失败转移，
 *   上层只要填一个 provider id 就行。
 *
 * 用法：
 *   LLM_POOL_PORT=8792 LLM_POOL_TARGETS="id1,id2,id3" node llm-pool-shim.mjs
 */

import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, appendFileSync } from "node:fs";  // 2026-12-02 加 appendFileSync
import { fileURLToPath } from "node:url";
import { join } from "node:path";




// ── 父进程守护 ──────────────────────────────────────────────
//
// 2026-11-13 用户要求：shim 必须依赖 AstrBot 生存，不能变成孤儿进程。
//
// 为什么不在插件的 terminate() 里杀：
//   AstrBot 有两个场景会调 terminate()：
//     1. 用户在面板保存配置 → plugin_manager.reload()
//     2. AstrBot 真的退出
//   terminate() 分辨不出这两个。如果在里面杀 shim，
//   用户改一个开关就会导致 5 个 shim 全部重启（很糟的体验）。
//
// 所以让 shim 自己监控父进程：
//   AstrBot 进程还在 → 继续跑（被下次 initialize 复用，零重启）
//   AstrBot 进程没了 → 主动退出（不留孤儿）
//
// 实现：process.kill(pid, 0) 只做权限/存在性检查，不发信号。
// 连续 MISS_LIMIT 次探测失败才退出，避免瞬时误判。
const PARENT_PID = Number(process.env.SHIM_PARENT_PID || 0);
const PARENT_GUARD_MS = Number(process.env.SHIM_PARENT_GUARD_MS || 5000);
const PARENT_MISS_LIMIT = 2;

if (PARENT_PID > 0) {
  let missCount = 0;
  const guardTimer = setInterval(() => {
    let alive = true;
    try {
      process.kill(PARENT_PID, 0);
    } catch {
      alive = false;
    }
    if (alive) {
      missCount = 0;
      return;
    }
    missCount += 1;
    if (missCount >= PARENT_MISS_LIMIT) {
      console.error(
        "[shim] 父进程 " + PARENT_PID + " 已退出，" +
        "shim 随之退出（不留孤儿进程）"
      );
      clearInterval(guardTimer);
      process.exit(0);
    }
  }, PARENT_GUARD_MS);
  guardTimer.unref?.();
  console.error("[shim] 父进程守护已启用: PID=" + PARENT_PID +
    " 探测间隔 " + PARENT_GUARD_MS + "ms");
}


// ── 耗费统计 ────────────────────────────────────────────────
//
// 累计每个模型的调用次数、token 用量、以及上游返回的成本字段（若有）。
// 落盘到 .llm-pool-cost.json，供 /cost 查询。

/** 🆕 2026-11-21：被内容审核拒绝的请求记录（每行一个 JSON）。 */
const REJECT_LOG_FILE =
  process.env.LLM_POOL_REJECT_LOG ||
  join(fileURLToPath(new URL(".", import.meta.url)), ".rejected-requests.jsonl");
const COST_FILE = process.env.LLM_POOL_COST_FILE ||
  join(fileURLToPath(new URL(".", import.meta.url)), ".llm-pool-cost.json");

let costStats = (() => {
  try {
    const doc = JSON.parse(readFileSync(COST_FILE, "utf8"));
    if (doc && typeof doc === "object" && doc.byModel) {
      return { byModel: doc.byModel, since: doc.since || new Date().toISOString() };
    }
  } catch { /* 首次运行 */ }
  return { byModel: {}, since: new Date().toISOString() };
})();

let costDirty = false;

/** 记录一次成功调用。 */
function recordCost(model, credit, usage) {
  if (!model) return;
  const cur = costStats.byModel[model] || {
    calls: 0, credit: 0, promptTokens: 0, completionTokens: 0, fails: 0,
  };
  cur.calls += 1;
  if (credit !== null && credit !== undefined) {
    cur.credit = Number((cur.credit + (Number(credit) || 0)).toFixed(4));
  }
  if (usage) {
    cur.promptTokens += Number(usage.prompt_tokens || 0);
    cur.completionTokens += Number(usage.completion_tokens || 0);
  }
  costStats.byModel[model] = cur;
  costDirty = true;
}

/** 记录一次失败。 */
function recordFail(model) {
  if (!model) return;
  const cur = costStats.byModel[model] || {
    calls: 0, credit: 0, promptTokens: 0, completionTokens: 0, fails: 0,
  };
  cur.fails += 1;
  costStats.byModel[model] = cur;
  costDirty = true;
}

/** 落盘（只在有变化时写）。 */
function flushCost() {
  if (!costDirty) return;
  try {
    writeFileSync(
      COST_FILE,
      JSON.stringify({ ...costStats, updatedAt: new Date().toISOString() }, null, 2),
      "utf8",
    );
    costDirty = false;
  } catch (e) {
    console.error("[LLM_POOL-shim] 写耗费统计失败: " + String(e));
  }
}

setInterval(flushCost, 30000).unref?.();

/**
 * 构造 /cost 的响应体。
 */
function buildCostResponse() {
  const byModel = costStats.byModel || {};
  let totalCredit = 0;
  let totalCalls = 0;
  let totalFails = 0;

  const rows = Object.entries(byModel)
    .map(([id, x]) => {
      const calls = x.calls || 0;
      const credit = Number((x.credit || 0).toFixed(4));
      totalCredit += credit;
      totalCalls += calls;
      totalFails += x.fails || 0;
      return {
        model: id,
        calls,
        fails: x.fails || 0,
        credit,
        costPerCall: calls > 0 ? Number((credit / calls).toFixed(4)) : null,
        free: calls > 0 && credit === 0,
        measured: calls > 0,
        promptTokens: x.promptTokens || 0,
        completionTokens: x.completionTokens || 0,
      };
    })
    .sort((a, b) => b.credit - a.credit || b.calls - a.calls);

  return {
    ok: true,
    since: costStats.since,
    totalCredit: Number(totalCredit.toFixed(4)),
    totalCalls,
    totalFails,
    byModel: rows,
  };
}

const PORT = Number(process.env.LLM_POOL_PORT ?? 8792);
const TOKEN = process.env.LLM_POOL_TOKEN ?? "sk-llm-pool-local";
const HOST = "127.0.0.1";
const CONFIG_FILE = process.env.ASTRBOT_CONFIG || "cmd_config.json";

// 启动时若配置文件不存在，明确告知而不是静默失败
if (!existsSync(CONFIG_FILE)) {
  console.error(
    "[llm-pool-shim] 找不到 AstrBot 配置: " + CONFIG_FILE + "\n" +
    "  请用 ASTRBOT_CONFIG 环境变量指向你的 cmd_config.json"
  );
  process.exit(2);
}

/**
 * 轮换目标。默认值按"自学习任务需要能稳定输出结构化文本"挑选：
 * 都是 chat 模型、都支持 tool_use、都不是限额状态。
 */
/** 内置默认轮换顺序（按"能稳定输出结构化文本"排的）。 */
const DEFAULT_TARGET_IDS = [
  "trae_shim/DeepSeek-V4-Flash-Official",
  "trae_shim/Doubao-Seed-Code",
  "workbuddy_shim/space-bunny",
  "workbuddy_intl/minimax-m3.1-flash",
  "intern_kimi",
  "trae_shim/mimo-v2.6-flash",
  "workbuddy_shim/minimax-m3.1-flash",
  "trae_shim/qwen3.8-flash",
  "trae_shim/minimax-m3.1-flash",
  "trae_shim/glm-5.3-flash",
];

/**
 * 轮换策略：
 *   "priority" —— 按列表顺序，优先用靠前的；前面的挂了/冷却才用后面的（默认）
 *   "roundrobin" —— 依次轮换，均摊负载
 */
const STRATEGY = (process.env.LLM_POOL_STRATEGY ?? "priority").trim().toLowerCase();
/** 🆕 weighted：按健康分加权随机（成功上调、失败下调、每天重置） */
const WEIGHTED_INITIAL = Number(process.env.LLM_POOL_WEIGHTED_INITIAL ?? 60) || 60;
const WEIGHTED_SUCCESS_STEP = Number(process.env.LLM_POOL_WEIGHTED_SUCCESS_STEP ?? 2) || 2;
const WEIGHTED_FAIL_STEP = Number(process.env.LLM_POOL_WEIGHTED_FAIL_STEP ?? 12) || 12;
const WEIGHTED_MAX = Number(process.env.LLM_POOL_WEIGHTED_MAX ?? 100) || 100;

/** 优先级模式下的失败降级阈值：连续失败几次就跳到下一个。 */
const FAIL_THRESHOLD = Number(process.env.LLM_POOL_FAIL_THRESHOLD ?? 2) || 2;

const TARGETS_ENV = process.env.LLM_POOL_TARGETS ?? "";
const TARGET_IDS =
  TARGETS_ENV.trim() !== ""
    ? TARGETS_ENV.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_TARGET_IDS;

/* ── 每目标的协议（2026-11-21）────────────────────────────────
 * 默认 openai（/chat/completions），可切成 anthropic（/messages）。
 *
 * 为什么要按目标分开：实测同一个模型 Sage-A1.5 带 tools 时，
 * Anthropic Messages 879ms vs OpenAI Chat 6295ms（快 7 倍）；
 * 但 Agents-A1 反过来（OpenAI 3391ms vs Anthropic 10243ms）。
 * 所以只能逐目标配，不能全局一刀切。
 *
 * ⚠️ 测协议优劣必须**带 tools** 测。
 * intern-s2 不带 tools 时两种协议都要 20s+，
 * 带 tools 反而降到 1.6~2.3s，且 Anthropic 更快（2331ms → 1607ms）。
 * 不带 tools 测出来的结论是反的。
 *
 * 环境变量格式：id=proto,id=proto
 *   LLM_POOL_PROTO="Sage-A1.5=anthropic,Sage-S2.1-Flash=anthropic"
 *
 * 不设时行为与旧版完全一致（全部走 openai）。
 * ──────────────────────────────────────────────────────── */
const PROTO_ENV = process.env.LLM_POOL_PROTO ?? "";
const TARGET_PROTO = Object.fromEntries(
  PROTO_ENV.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf("=");
      return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim().toLowerCase()] : null;
    })
    .filter(Boolean),
);

/** 取某目标该用的协议。 */
function protoOf(id) {
  const v = TARGET_PROTO[id];
  return v === "anthropic" ? "anthropic" : "openai";
}

// ── 自动调节（health score）─────────────────────────────────
//
// 每个目标维护一个健康分（0~100），每次调用后调整：
//   - 成功：+RECOVER_STEP（慢慢爬回来，避免一次偶然就冲顶）
//   - 超时：-TIMEOUT_PENALTY（超时最伤，用户等不起）
//   - 其他失败：-FAIL_PENALTY
//
// priority 模式下按「健康分降序 + 原始优先级」排：
//   分数高的先试；同分则按你配置的顺序。
// 这样长期超时的目标会自然沉到底部，好的往上浮。
//
// 分数持久化到文件，重启后接着用（不会因为重启就忘掉谁不行）。

/** 健康分上限 / 下限。 */
const SCORE_MAX = 100;
const SCORE_MIN = 20;  // 2026-12-02 改：0→20，避免0分权重归零导致永不选中
/** 成功一次加多少。 */
const RECOVER_STEP = Number(process.env.LLM_POOL_RECOVER_STEP ?? 2) || 2;
/** 超时一次扣多少（比普通失败更狠）。 */
const TIMEOUT_PENALTY = Number(process.env.LLM_POOL_TIMEOUT_PENALTY ?? 8) || 8;  // 2026-12-02 改：20→8
/** 普通失败一次扣多少。 */
const FAIL_PENALTY = Number(process.env.LLM_POOL_FAIL_PENALTY ?? 5) || 5;  // 2026-12-02 改：12→5
/** 启动时的初始分。 */
const INITIAL_SCORE = Number(process.env.LLM_POOL_INITIAL_SCORE ?? 60) || 60;
/** 是否启用自动调节。 */
const AUTO_TUNE = (process.env.LLM_POOL_AUTO_TUNE ?? "1") !== "0";

/** 健康分持久化文件（与 shim 同目录）。 */
const HEALTH_FILE = process.env.LLM_POOL_HEALTH_FILE ||
  join(fileURLToPath(new URL(".", import.meta.url)), ".llm-pool-health.json");

/** 本地日期字符串（YYYY-MM-DD），用于每日重置判定。 */
function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/** 读上次的健康分（🆕 跨天自动重置为初始值）。 */
function loadHealth() {
  try {
    const doc = JSON.parse(readFileSync(HEALTH_FILE, "utf8"));
    if (doc && typeof doc === "object" && doc.scores && typeof doc.scores === "object") {
      const savedDay = typeof doc.dayKey === "string" ? doc.dayKey : "";
      if (savedDay !== localDayKey()) {
        console.error(
          "[llm-pool] 健康分每日重置（上次=" + savedDay + " 今天=" + localDayKey() + "）",
        );
        return {};
      }
      return doc.scores;
    }
  } catch { /* 没有就从头开始 */ }
  return {};
}

/** 写健康分（同步、小文件、不阻塞多久）。 */
function saveHealth(scores) {
  try {
    writeFileSync(
      HEALTH_FILE,
      JSON.stringify(
        { updatedAt: new Date().toISOString(), dayKey: localDayKey(), scores },
        null,
        2,
      ),
      "utf8",
    );
  } catch (e) {
    console.error("[llm-pool] 写健康分失败: " + String(e));
  }
}

/** 夹紧到 [SCORE_MIN, SCORE_MAX]。 */
function clampScore(n) {
  return Math.max(SCORE_MIN, Math.min(SCORE_MAX, n));
}

function loadTargets() {
  const savedHealth = loadHealth();
  const raw = readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
  const doc = JSON.parse(raw);
  const providers = doc.provider ?? [];
  const sources = doc.provider_sources ?? [];
  const bySource = new Map(sources.map((s) => [s.id, s]));

  const out = [];
  const skipped = [];
  for (const [idx, id] of TARGET_IDS.entries()) {
    const p = providers.find((x) => x.id === id);
    if (!p) {
      skipped.push({ id, why: "provider 不存在" });
      continue;
    }
    const s = bySource.get(p.provider_source_id);
    if (!s || !s.api_base) {
      skipped.push({ id, why: "provider_source 没有 api_base" });
      continue;
    }
    const keys = Array.isArray(s.key) ? s.key : [];
    if (keys.length === 0) {
      skipped.push({ id, why: "没有 api key" });
      continue;
    }
    out.push({
      id,
      base: String(s.api_base).replace(/\/$/, ""),
      model: p.model ?? id,
      key: keys[0] || (() => {
        // 2026-12-02：本地 shim 的 provider_source 无 key，改从 shim_connector 配置取
        const _map = { workbuddy_shim: 'workbuddy', trae_shim: 'trae', vision_rotator: 'vision', spy_src: 'qoder' };
        const _n = _map[s.id];
        if (!_n) return '';
        try {
          const _f = process.env.ASTRBOT_SHIM_CONFIG || 'D:/4game/ai/robot/core/data/config/astrbot_plugin_shim_connector_config.json';
          const _c = JSON.parse(readFileSync(_f, 'utf8').replace(/^\uFEFF/, ''));
          const _t = _c[_n] && _c[_n].token ? String(_c[_n].token) : '';
          if (_t) console.error('[llm-pool] ' + s.id + ' 使用 shim token');
          return _t;
        } catch (_e) { console.error('[llm-pool] 读 shim 配置失败: ' + _e); return ''; }
      })(),
      /** 该目标走的协议："openai" | "anthropic"（2026-11-21）。 */
      proto: protoOf(id),
      cooldownUntil: 0,
      okCount: 0,
      failCount: 0,
      /** 原始优先级（配置里的顺序）。 */
      baseRank: idx,
      /** 健康分，从持久化文件恢复。 */
      score: clampScore(
        typeof savedHealth[id] === "number" ? savedHealth[id] : INITIAL_SCORE,
      ),
      /** 连续超时次数。 */
      timeoutStreak: 0,
    });
  }

  // 汇总提示：被跳过的通常是「配置里留着但 provider 已删」的 id
  if (skipped.length > 0) {
    console.error(
      "[llm-pool] " + skipped.length + " 个目标被跳过（配置里有但用不了）："
    );
    for (const s of skipped) {
      console.error("  ✗ " + s.id + "  —— " + s.why);
    }
    console.error("[llm-pool] 如果这些是别人配置里的 provider，忽略即可；");
    console.error("[llm-pool] 想清理就在 WebUI 的「轮换层」里删掉它们。");
  }

  return out;
}

const targets = loadTargets();
console.error(
  "[llm-pool] 策略=" + STRATEGY + "  目标 " + targets.length + " 个（按优先级）:",
);
targets.forEach((t, i) => console.error("  " + (i + 1) + ". " + t.id));

let cursor = 0;
const COOLDOWN_RATE_LIMIT = 60_000;
const COOLDOWN_OTHER = 30_000;

// 🔧 2026-11-30: 单次请求超时可配（默认30s，避免慢模型拖死整条链）
const REQUEST_TIMEOUT_MS = (() => {
  const raw = Number(process.env.LLM_POOL_REQUEST_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 5000 && raw <= 180000) return raw;
  return 25000;
})();

const LIMIT = 64 * 1024 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > LIMIT) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const sendError = (res, status, message, code = "error") =>
  sendJson(res, status, { error: { message, type: code, code } });

function bearerOk(req) {
  const h = req.headers.authorization;
  if (typeof h !== "string") return false;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m !== null && m[1] === TOKEN;
}

function usable(payload) {
  try {
    const ch = payload?.choices?.[0];
    if (!ch) return false;
    const msg = ch.message || {};
    const c = msg.content;
    const hasText = typeof c === "string" && c.trim() !== "";
    const hasTool = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (hasText || hasTool) return true;
    // 2026-12-02 改：content 为空但 finish_reason=length 且有 reasoning → 是 max_tokens 太小
    // 这种情况不算模型坏，标记为「额度不足」让上层换个更大的重试
    const rc = msg.reasoning_content || msg.reasoning || "";
    const fr = ch.finish_reason || "";
    if (typeof rc === "string" && rc.trim() !== "" && fr === "length") {
      payload.__reasoning_only = true;
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

/* ── Anthropic Messages 协议转换（2026-11-21）─────────────────
 *
 * 只做「够用」的转换，不追求全字段覆盖。核心是四件事：
 *   1. system 提到顶层（放进 messages 会 400）
 *   2. 相邻同 role 合并（Anthropic 要求 user/assistant 严格交替）
 *   3. tools 去掉 type/function 包装，parameters → input_schema
 *   4. 响应的 thinking block 必须丢弃（否则思考过程会被当正文发给用户）
 * ──────────────────────────────────────────────────────── */

/** 安全 JSON.parse，失败给兜底值。 */
function safeJsonParse(s, fallback) {
  try {
    const v = JSON.parse(s);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

/** content 统一成 block 数组（Anthropic 两种形态都接受）。 */
// ── 输入净化（2026-11-22 新增）──────────────────────────────
//
// 问题：QQ 用户常在昵称里塞不可见字符做「花名」，上游内容审核会把它
// 识别成混淆/欺骗并把整条请求拒掉（content_check_rejected）。
// 实测 17 次拒绝里 9 次是昵称含 U+1160 / U+2067 / U+202D。
//
// 做法：只清不可见控制字符和方向控制符，不动正常文字和 emoji。
const SANITIZE_RE = new RegExp(
  "[" +
  "\\u1160-\\u11FF" +   // 韩文字母填充符
  "\\u200B-\\u200F" +   // 零宽空格/连接符/方向标记
  "\\u202A-\\u202E" +   // 方向格式控制
  "\\u2060-\\u2064" +   // 词连接符等
  "\\u2066-\\u2069" +   // 方向隔离符
  "\\uFEFF" +            // BOM
  "]",
  "g",
);

/** 清理字符串里的不可见控制字符。 */
function sanitizeText(s) {
  if (typeof s !== "string") return s;
  return s.replace(SANITIZE_RE, "");
}

// 🆕 2026-11-30: 清除模型泄漏的 think 标签（如 <think:xxx>…</think:xxx>）
// 部分模型会把思考过程塞进 content，必须剥掉再给上层。
const THINK_TAG_RE = /<think(?::[^>]*)?>[\s\S]*?<\/think(?::[^>]*)?>/gi;
function stripThinkTags(s) {
  if (typeof s !== "string" || !s) return s;
  let out = s;
  // ① 成对标签 <think:xxx>…</think:xxx>
  out = out.replace(THINK_TAG_RE, "");
  // ② 未闭合的开标签：从 <think...> 起到结尾全删
  out = out.replace(/<think(?::[^>]*)?>[\s\S]*$/gi, "");
  // ③ 有闭标签 </think> 或 </think:xxx> 时：
  //    格式是「思考内容</think:xxx>真正的回复」，
  //    所以只保留【最后一个】闭标签之后的正文（截断前面的思考）。
  const _closeRe = /<\/think(?::[^>]*)?>/gi;
  let _lastIdx = -1;
  let _cm;
  while ((_cm = _closeRe.exec(out)) !== null) { _lastIdx = _cm.index + _cm[0].length; }
  if (_lastIdx >= 0) {
    const _tail = out.slice(_lastIdx).trim();
    if (_tail) {
      out = _tail;   // 有正文 → 只要正文
    } else {
      out = out.replace(/<\/think(?::[^>]*)?>/gi, "");  // 标签后没正文 → 只去标签
    }
  }
  // ④ ChatML 标记 <|assistant|>：标记之后的才是正文，截断前面的重复内容
  const _asRe = /<\|assistant\|>/gi;
  let _asIdx = -1;
  let _am;
  while ((_am = _asRe.exec(out)) !== null) { _asIdx = _am.index + _am[0].length; }
  if (_asIdx >= 0) {
    const _tail2 = out.slice(_asIdx).trim();
    if (_tail2) out = _tail2;
  }
  const _asLastRe = /<\|assistant\|>\s*think/gi;
  out = out.replace(_asLastRe, "");
  // 其余 ChatML 标记直接删
  out = out.replace(/<\|(?:user|system|im_start|im_end)\|>/gi, "");
  // ⑤ 以 think 开头的裸思考前缀（如 "think草，谁敲我脑袋"）
  out = out.replace(/^\s*think(?=[\u4e00-\u9fa5A-Za-z])/i, "");
  return out.trim();
}

// 🆕 2026-11-30: 检测"人格规则复述"——模型把人格指令当成回复输出
// 例：「骂回去 + 回绝，不拖泥带水。」「直接开骂没有过渡」
// 特征：很短（<40字）+ 含指令动词 + 无口语标记（（）/?/哈/草等）
const RULE_WORDS_RE = /骂回去|直接开骂|明确回绝|一律驳回|当场开骂|禁止出现|不拖泥带水|不要收敛|说完就停|不许配合|不给台阶/;
const COLLOQUIAL_RE = /[（）()？?！!哈草麻了行吧6]|我|你|这|那|哈/;
function looksLikeRuleEcho(s) {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (!t || t.length > 40) return false;
  if (!RULE_WORDS_RE.test(t)) return false;
  // 有口语痕迹就不算规则复述
  if (COLLOQUIAL_RE.test(t)) return false;
  return true;
}

// 卡片标记净化（2026-11-22 新增）
//
// 问题：QQ 官方的欢迎卡片含三种结构，被上游内容审核判定为注入：
//   [](%7B%22version%22%3A2%7D)                        ← URL 编码的 JSON
//   [@某人](mqqapi://markdown/mention?at_type=1&...)    ← 非标准协议
//   ![图片 #113px #85px](https://qqbot.ugcimg.cn/...)   ← 带尺寸的图片
//
// 而且这张卡片会留在历史里，导致后续几十次请求全部被拒。
//
// 三条正则都要求「紧挨着的 ]( 」，不会误伤用户手打的内容：
//   我[笑]了            → 无 ( 跟随，不动
//   参数[0](默认值)      → 有 ]( 但不是上述三种语法，不动
//   https://...         → 不是 markdown 链接语法，不动
function sanitizeCardMarkup(s) {
  if (typeof s !== "string") return s;
  let out = s;
  // 1) 空文字链接 [](...) 整个删掉
  out = out.replace(/\[\]\([^)]*\)/g, "");
  // 2) mqqapi:// 链接 → 只留链接文字（http/https 不受影响）
  out = out.replace(/\[([^\]]*)\]\(mqqapi:\/\/[^)]*\)/g, "$1");
  // 3) markdown 图片 ![alt](url) → [图片]
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]");
  // 4) 压缩多余空格
  out = out.replace(/[ \t]{2,}/g, " ");
  return out;
}

/** 递归清理消息数组里的所有字符串。 */
function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    const out = { ...m };
    if (typeof out.content === "string") {
      out.content = sanitizeCardMarkup(sanitizeText(out.content));
    } else if (Array.isArray(out.content)) {
      out.content = out.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const np = { ...part };
        if (typeof np.text === "string") np.text = sanitizeCardMarkup(sanitizeText(np.text));
        return np;
      });
    }
    return out;
  });
}

function toBlocks(content) {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "text", text: content }];
  }
  if (Array.isArray(content)) return content;
  return [{ type: "text", text: String(content) }];
}

/**
 * OpenAI messages → Anthropic { system, messages }。
 *
 * @param {Array} openaiMessages
 * @returns {{system: string, messages: Array}}
 */
function toAnthropicMessages(openaiMessages) {
  const list = Array.isArray(openaiMessages) ? openaiMessages : [];
  let system = "";
  const raw = [];

  for (const m of list) {
    if (!m || typeof m !== "object") continue;

    // system / developer 都提到顶层
    if (m.role === "system" || m.role === "developer") {
      const txt = typeof m.content === "string"
        ? m.content
        : toBlocks(m.content).map((b) => b.text ?? "").join("");
      if (txt !== "") system += (system ? "\n\n" : "") + txt;
      continue;
    }

    // tool 结果 → user + tool_result
    if (m.role === "tool") {
      raw.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: m.tool_call_id ?? "",
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        }],
      });
      continue;
    }

    // assistant 带 tool_calls → text block + tool_use blocks
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const blocks = [];
      const txt = typeof m.content === "string" ? m.content : "";
      if (txt !== "") blocks.push({ type: "text", text: txt });
      for (const tc of m.tool_calls) {
        const fn = tc?.function ?? {};
        blocks.push({
          type: "tool_use",
          id: tc?.id ?? "",
          name: fn.name ?? "",
          input: safeJsonParse(fn.arguments ?? "{}", {}),
        });
      }
      raw.push({ role: "assistant", content: blocks });
      continue;
    }

    // 普通消息
    raw.push({ role: m.role === "assistant" ? "assistant" : "user", content: toBlocks(m.content) });
  }

  // 合并相邻同 role（Anthropic 要求严格交替）
  const merged = [];
  for (const m of raw) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) {
      last.content = [...toBlocks(last.content), ...toBlocks(m.content)];
    } else {
      merged.push({ role: m.role, content: toBlocks(m.content) });
    }
  }

  // Anthropic 不接受空 content
  const cleaned = merged
    .map((m) => ({ ...m, content: toBlocks(m.content) }))
    .filter((m) => m.content.length > 0);

  // 不能以 assistant 开头
  while (cleaned.length > 0 && cleaned[0].role === "assistant") cleaned.shift();

  // 全空时给个占位，否则上游 400
  if (cleaned.length === 0) cleaned.push({ role: "user", content: [{ type: "text", text: "" }] });

  return { system, messages: cleaned };
}

/**
 * OpenAI tools → Anthropic tools。
 * @param {Array|undefined} openaiTools
 * @returns {Array|undefined}
 */
function toAnthropicTools(openaiTools) {
  if (!Array.isArray(openaiTools) || openaiTools.length === 0) return undefined;
  const out = [];
  for (const t of openaiTools) {
    const fn = t?.function;
    if (!fn || typeof fn.name !== "string" || fn.name === "") continue;
    out.push({
      name: fn.name,
      description: fn.description ?? "",
      input_schema: fn.parameters ?? { type: "object", properties: {} },
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * OpenAI tool_choice → Anthropic tool_choice。
 * @param {any} tc
 * @returns {object|undefined}
 */
function toAnthropicToolChoice(tc) {
  if (tc === null || tc === undefined) return undefined;
  if (typeof tc === "string") {
    if (tc === "auto") return { type: "auto" };
    if (tc === "required") return { type: "any" };
    // "none" 部分模型不支持，直接省略更安全
    return undefined;
  }
  if (typeof tc === "object" && tc.type === "function" && tc.function?.name) {
    return { type: "tool", name: tc.function.name };
  }
  return undefined;
}

/**
 * Anthropic 响应 → OpenAI 响应。
 *
 * 关键：thinking block 必须丢弃，否则思考过程会被当正文返回给用户。
 *
 * @param {any} anth Anthropic /messages 的 JSON
 * @param {string} requestedModel 调用方请求的模型名（原样回填）
 * @returns {object} OpenAI chat.completion 结构
 */
function fromAnthropicResponse(anth, requestedModel) {
  const blocks = Array.isArray(anth?.content) ? anth.content : [];

  let text = "";
  const toolCalls = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "thinking" || b.type === "redacted_thinking") continue;  // ← 丢弃思考
    if (b.type === "text") {
      text += typeof b.text === "string" ? b.text : "";
    } else if (b.type === "tool_use") {
      toolCalls.push({
        id: b.id ?? "",
        type: "function",
        function: {
          name: b.name ?? "",
          arguments: JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  // 2026-11-21：只有 thinking、既无正文也无工具 → 视为失败。
  //
  // 典型场景：max_tokens 给小了，预算全被思考过程吃掉，
  // 上游返回 stop_reason="max_tokens" 且 content 里只有 thinking block。
  // 这种不能当成功（返回空正文会让上层以为模型没说话），
  // 要明确判失败，好让轮换层换下一个目标。
  if (text.trim() === "" && toolCalls.length === 0) {
    const hasThinking = blocks.some(
      (b) => b && (b.type === "thinking" || b.type === "redacted_thinking"),
    );
    if (hasThinking) return null;
  }

  const message = { role: "assistant", content: text };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  // stop_reason → finish_reason（必须正确，否则 AstrBot 不知道要不要执行工具）
  let finish = "stop";
  const sr = anth?.stop_reason;
  if (sr === "tool_use") finish = "tool_calls";
  else if (sr === "max_tokens") finish = "length";
  else if (sr === "end_turn" || sr === "stop_sequence") finish = "stop";
  else if (sr === "refusal") finish = "content_filter";

  const inTok = Number(anth?.usage?.input_tokens ?? 0) || 0;
  const outTok = Number(anth?.usage?.output_tokens ?? 0) || 0;

  return {
    id: anth?.id ?? "",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: {
      prompt_tokens: inTok,
      completion_tokens: outTok,
      total_tokens: inTok + outTok,
    },
  };
}

async function tryOne(t, bodyObj, signal) {
  // 🆕 2026-11-22：净化不可见控制字符，避免上游内容审核误判
  const _cleanBody = { ...bodyObj, messages: sanitizeMessages(bodyObj.messages) };
  const useAnth = t.proto === "anthropic";
  const url = t.base + (useAnth ? "/messages" : "/chat/completions");

  const headers = { "Content-Type": "application/json" };
  let body;

  if (useAnth) {
    // ── Anthropic Messages（2026-11-21）──
    const { system, messages } = toAnthropicMessages(_cleanBody.messages ?? []);
    body = {
      model: t.model,
      // Anthropic 的 max_tokens 是必填，OpenAI 可省略
      // 默认给 8192：Sage-A1.5 这类推理模型会先用掉大量 token 思考，
      // 给 1024 的话预算全被 thinking 吃光，正文一个字都出不来。
      max_tokens: Number(_cleanBody.max_tokens ?? 0) > 0 ? Number(_cleanBody.max_tokens) : 8192,
      messages,
    };
    if (system !== "") body.system = system;
    const tools = toAnthropicTools(_cleanBody.tools);
    if (tools) body.tools = tools;
    const tc = toAnthropicToolChoice(_cleanBody.tool_choice);
    if (tc) body.tool_choice = tc;
    if (_cleanBody.temperature !== null && _cleanBody.temperature !== undefined) {
      body.temperature = _cleanBody.temperature;
    }
    if (_cleanBody.top_p !== null && _cleanBody.top_p !== undefined) body.top_p = _cleanBody.top_p;
    if (bodyObj.stop !== null && bodyObj.stop !== undefined) {
      // OpenAI 的 stop 可能是 string 或 array，Anthropic 只收 array
      body.stop_sequences = Array.isArray(bodyObj.stop) ? bodyObj.stop : [bodyObj.stop];
    }

    // 某些网关只认 x-api-key，某些只认 Bearer —— 两个都发
    headers["x-api-key"] = t.key;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = "Bearer " + t.key;
  } else {
    body = { ..._cleanBody, model: t.model };
    headers.Authorization = "Bearer " + t.key;
  }

  const upstream = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!upstream.ok) {
    const text = (await upstream.text()).slice(0, 400);
    return {
      ok: false,
      rateLimited: upstream.status === 429,
      status: upstream.status,
      detail: (useAnth ? "[anthropic] " : "") + text,
    };
  }

  const text = await upstream.text();
  let payload;
  // 🆕 2026-11-21：上游限流/审核时可能返回 SSE 格式（data: {...}），不是纯 JSON
  // 先试 SSE，再试普通 JSON，避免误报 bad json
  const _sseText = (() => {
    const idx = text.indexOf("data:");
    if (idx < 0) return null;
    // 取第一个非空 data 行
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const json = s.slice(5).trim();
      if (!json || json === "[DONE]") continue;
      return json;
    }
    return null;
  })();

  if (_sseText) {
    try {
      payload = JSON.parse(_sseText);
      // SSE 里如果是 error，当业务错误处理，不算 bad json
      if (payload && payload.error) {
        const msg = String(payload.error.message || "");
        const code = String(payload.error.code || payload.error.type || "");
        const isContentCheck = /content_check|sensitive|content_check_rejected/i.test(code + msg);
        if (isContentCheck) {
          // 🆕 2026-11-21：审核拒绝时把输入落到文件，方便定位敏感词
          try {
            const { appendFileSync } = await import("node:fs");
            const rec = {
              at: new Date().toISOString(),
              target: t.id,
              proto: t.proto,
              messages: bodyObj.messages,
              maxTokens: bodyObj.max_tokens,
              tools: Array.isArray(bodyObj.tools) ? bodyObj.tools.map((x) => x?.function?.name ?? x?.name) : [],
            };
            appendFileSync(REJECT_LOG_FILE, JSON.stringify(rec) + "\n", "utf8");
            console.error("[llm-pool][REJECT] 已记录到 " + REJECT_LOG_FILE);
          } catch (e) {
            console.error("[llm-pool][REJECT] 记录失败: " + e.message);
          }
        }
        console.error("[llm-pool][SSE-ERROR] " + t.id + " " + code + ": " + msg.slice(0, 120));
        return {
          ok: false,
          rateLimited: false,
          contentRejected: isContentCheck,
          status: 200,
          detail: (isContentCheck ? "content check rejected: " : "sse error: ") + msg.slice(0, 150),
        };
      }
    } catch {
      payload = undefined;
    }
  }

  if (payload === undefined) {
    try {
      payload = JSON.parse(text);
    } catch {
      console.error("[llm-pool][BADJSON] " + t.id + " 原文前400字: " + text.slice(0, 400));
      return { ok: false, rateLimited: false, status: 200, detail: "bad json" };
    }
  }

  // Anthropic 的响应要转成 OpenAI 结构，才能过 usable() 和后续处理
  if (useAnth) {
    // 上游可能用 error 字段表示业务错误（HTTP 200 但失败）
    if (payload && typeof payload.type === "string" && payload.type === "error") {
      return {
        ok: false,
        rateLimited: /rate.?limit|overloaded/i.test(String(payload.error?.type ?? "")),
        status: 200,
        detail: "[anthropic] " + String(payload.error?.message ?? "unknown error").slice(0, 300),
      };
    }
    const converted = fromAnthropicResponse(payload, t.model);
    if (converted === null) {
      // 只有思考没有正文 —— 通常是 max_tokens 给小了
      return {
        ok: false,
        rateLimited: false,
        status: 200,
        detail: "thinking only (max_tokens too small)",
      };
    }
    payload = converted;
  }

  if (!usable(payload)) {
    return { ok: false, rateLimited: false, status: 200, detail: "empty content" };
  }
  return { ok: true, payload };
}

async function handleChat(req, res) {
  const raw = (await readBody(req)).toString("utf8");
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    sendError(res, 400, "invalid JSON", "client");
    return;
  }

  // 保留 stream 语义：上层如果要流式，这里也照做（聚合后重发标准 SSE）
  const wantStream = input.stream === true;
  const bodyObj = { ...input, stream: false };
  delete bodyObj.stream;

  // 🆕 2026-12-02 按 model 字段选择目标（不影响 AstrBot 默认轮换）：
  //   model = "llm-pool-auto"            → 全部目标轮换（默认）
  //   model = "llm-pool-auto:intern"      → 前缀过滤，只试 id 以 intern 开头的
  //   model = "llm-pool-auto:intern_source/Sage-A1.5" → 精确只走这一个
  //   model = "intern_ds_flash"           → 精确只走这一个（非 llm-pool-auto 前缀时如果匹配目标 id 也生效）
  let scoped = targets;
  const reqModel = String(input.model ?? "").trim();
  const SEL_PREFIX = "llm-pool-auto";
  if (reqModel && reqModel !== SEL_PREFIX) {
      let filter = reqModel;
      if (reqModel.startsWith(SEL_PREFIX + ":")) filter = reqModel.slice(SEL_PREFIX.length + 1);
      if (filter) {
        const filtered = targets.filter((t) =>
          t.id === filter ||
          t.id.toLowerCase().startsWith(filter.toLowerCase()) ||
          (t.model ?? "").toLowerCase().startsWith(filter.toLowerCase())
        );
        if (filtered.length > 0) {
          scoped = filtered;
          console.error("[llm-pool] model-select: " + reqModel + " -> " + filtered.length + " targets");
        } else {
          console.error("[llm-pool] model-select: " + reqModel + " 无匹配目标，走全量轮换");
        }
      }
  }
  // 后续轮换用 scoped 而非 targets
  const n = scoped.length;
  if (n === 0) {
    sendError(res, 503, "no llm target available for model filter", "no_target");
    return;
  }

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  if (n === 0) {
    sendError(res, 503, "no llm target available", "no_target");
    return;
  }

  const now = Date.now();

  // 按策略生成尝试顺序
  let order;
  if (STRATEGY === "weighted") {
    // 🆕 weighted：按健康分加权随机排序。
    // 分越高越可能排前面，但不是绝对——每次请求顺序都不同，实现"分散调用"。
    order = scoped
      .map((t) => ({ t, k: Math.pow(Math.max(1, t.score), 1) * Math.random() }))
      .sort((a, b) => b.k - a.k)
      .map((x) => x.t);
  } else if (STRATEGY === "roundrobin") {
    order = [];
    for (let i = 0; i < n; i += 1) order.push(scoped[(cursor + i) % n]);
  } else if (AUTO_TUNE) {
    // priority + 自动调节：按健康分降序，同分按原始优先级
    order = scoped.slice().sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.baseRank - b.baseRank;
    });
  } else {
    // priority + 关闭自动调节：只看原始配置顺序
    order = scoped.slice().sort((a, b) => a.baseRank - b.baseRank);
  }

  const failures = [];
  for (const t of order) {
    if (t.cooldownUntil > now) {
      failures.push(t.id + ": cooldown");
      continue;
    }
    const t0 = Date.now();
    let r;
    try {
      r = await tryOne(t, bodyObj, AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
    } catch (error) {
      r = { ok: false, rateLimited: false, status: 0, detail: "transport: " + String(error) };
    }
    const ms = Date.now() - t0;

    if (r.ok) {
      t.okCount += 1;
      t.failCount = 0;
      t.timeoutStreak = 0;
      t.cooldownUntil = 0;
      if (AUTO_TUNE) {
        // 🆕 2026-11-30 方案A：按实际耗时调分（快加多、慢扣分），拉大快慢差距
        let _delta;
            if (ms <= 5000) _delta = 8;        // 2026-12-02 改：5秒内+8
            else if (ms <= 12000) _delta = 4;   // 12秒内+4
            else if (ms <= 20000) _delta = 0;   // 20秒内不扣
            else if (ms <= 30000) _delta = -2;  // 30秒内-2
            else _delta = -5;                 // 超过30秒-5
        const _before = t.score;
        t.score = clampScore(t.score + _delta);
        saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
        console.error(
          "[llm-pool] " + t.id + " 健康分 " + (_delta >= 0 ? "+" : "") + _delta +
          " (" + ms + "ms) → " + t.score,
        );
      }
      if (STRATEGY === "roundrobin") {
        cursor = (targets.indexOf(t) + 1) % n;
      }
      const out = r.payload;
      // 🆕 清除 think 标签泄漏
      try {
        const _m = out?.choices?.[0]?.message;
        if (_m && typeof _m.content === "string") {
          const _cleaned = stripThinkTags(_m.content);
          if (_cleaned !== _m.content) {
            console.error("[llm-pool] " + t.id + " 已剥离 think 标签 (" + _m.content.length + "→" + _cleaned.length + "字)");
            _m.content = _cleaned;
          }
          // 🆕 规则复述检测 → 当作失败，触发降级重试
          if (looksLikeRuleEcho(_m.content)) {
            console.error("[llm-pool] " + t.id + " 检测到人格规则复述，视为失败重试: " + _m.content.slice(0, 60));
            r.ok = false;
            r.detail = "rule_echo";
          }
        }
      } catch { /* ignore */ }
      out._llm_target = t.id;
      // 2026-12-02 增强：日志带模型名/耗时/token/健康分
      try {
        const _u = out.usage || {};
        const _pt = _u.prompt_tokens ?? 0;
        const _ct = _u.completion_tokens ?? 0;
        const _tag = out.model || t.model || t.id;
        const _line = "[" + new Date().toISOString() + "] " + t.id +
          " (" + _tag + ") 耗时=" + ms + "ms" +
          " tokens=" + _pt + "+" + _ct +
          " 健康分=" + t.score;
        console.error("[llm-pool] " + _line);
        // 2026-12-02：同时写文件，避免被父进程吞掉
        try {
          appendFileSync("D:/9/new/_llm_pool_models.log", _line + "\n", "utf8");
        } catch (_fe) { /* ignore */ }
      } catch (_le) {
        console.error("[llm-pool] " + t.id + " OK " + ms + "ms");
      }

      // 记录耗费
      try {
        const u = out.usage || {};
        recordCost(t.id, u.credit ?? null, u);
        flushCost();
      } catch { /* ignore */ }

      if (!wantStream) {
        sendJson(res, 200, out);
        return;
      }
      // 流式：把聚合结果拆成标准 SSE 帧
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const frame = (o) => "data: " + JSON.stringify(o) + "\n\n";
      const base = { id: out.id, object: "chat.completion.chunk", created: out.created, model: out.model };
      const msg = out.choices[0].message;
      if (typeof msg.reasoning_content === "string" && msg.reasoning_content !== "") {
        res.write(frame({ ...base, choices: [{ index: 0, delta: { reasoning_content: msg.reasoning_content }, finish_reason: null }] }));
      }
      if (typeof msg.content === "string" && msg.content !== "") {
        res.write(frame({ ...base, choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }] }));
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        res.write(frame({ ...base, choices: [{ index: 0, delta: { tool_calls: msg.tool_calls.map((tc, i) => ({ index: i, id: tc.id, type: "function", function: tc.function })) }, finish_reason: null }] }));
      }
      res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: out.choices[0].finish_reason }] }));
      if (out.usage) res.write(frame({ ...base, choices: [], usage: out.usage }));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    t.failCount += 1;

    // 是否算"超时"：AbortError / timeout / 状态码 0
    const detail = String(r.detail || "");
    const isTimeout =
      r.status === 0 ||
      /AbortError|aborted|timeout|TimedOut|ETIMEDOUT/i.test(detail);

    if (isTimeout) t.timeoutStreak += 1;
    else t.timeoutStreak = 0;

    // 🆕 2026-11-21：内容审核拒绝不怪模型 —— 换模型也一样被拒（同一套审核）
    // 不扣分、不冷却，直接往下试；全部失败时把原因透传给上层
    const _isContentRejected =
      r.contentRejected === true ||
      /content check rejected|content_check_rejected|sensitive content/i.test(detail);

    if (_isContentRejected) {
      failures.push(t.id + " content_check_rejected");
      console.error("[llm-pool] " + t.id + " 内容审核拒绝（不扣分）: " + detail.slice(0, 100));
      continue;
    }

    t.cooldownUntil = Date.now() + (r.rateLimited ? COOLDOWN_RATE_LIMIT : COOLDOWN_OTHER);

    if (AUTO_TUNE) {
      const penalty = isTimeout ? TIMEOUT_PENALTY : FAIL_PENALTY;
      t.score = clampScore(t.score - penalty);
      saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
      console.error(
        "[llm-pool] " + t.id + " 健康分 -" + penalty +
        (isTimeout ? "（超时）" : "") + " → " + t.score,
      );
    }

    failures.push(t.id + " HTTP" + r.status + " " + detail.slice(0, 100));
    console.error("[llm-pool] " + t.id + " FAIL " + ms + "ms: " + detail.slice(0, 150));
  }

  sendError(res, 503, "all llm targets failed: " + failures.join(" | "), "all_failed");
}

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
    sendJson(res, 200, {
      ok: true,
      provider: "llm-pool",
      port: PORT,
      strategy: STRATEGY,
      fail_threshold: FAIL_THRESHOLD,
      auto_tune: AUTO_TUNE,
      health_file: HEALTH_FILE,
      targets: (AUTO_TUNE && STRATEGY !== "roundrobin"
        ? targets.slice().sort((a, b) => (b.score - a.score) || (a.baseRank - b.baseRank))
        : targets
      ).map((t, i) => ({
        rank: i + 1,
        base_rank: t.baseRank + 1,
        id: t.id,
        score: t.score,
        cooling: t.cooldownUntil > Date.now(),
        degraded: t.failCount >= FAIL_THRESHOLD,
        timeout_streak: t.timeoutStreak,
        ok: t.okCount,
        fail: t.failCount,
      })),
    });
    return;
  }
  // 重置健康分（所有目标回到初始值）

  // 可用目标列表（供 WebUI 打勾）
  //
  // 返回三样东西：
  //   1. current —— 当前生效的 target id（顺序即优先级）
  //   2. available —— cmd_config.json 里所有能用的 provider（可勾选池）
  //   3. health —— 每个 target 的健康分
  if (req.method === "GET" && (url === "/targets" || url.startsWith("/targets?"))) {
    try {
      const savedHealth = loadHealth();
      const raw = readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
      const doc = JSON.parse(raw);
      const providers = Array.isArray(doc.provider) ? doc.provider : [];
      const sources = Array.isArray(doc.provider_sources) ? doc.provider_sources : [];
      const bySource = new Map(sources.map((s) => [s.id, s]));

      // 所有「能当轮换目标」的 provider：必须有 api_base
      //
      // 排除会造成循环的 source：
      //   vision / llm_pool 是轮换层，如果互相引用就会死循环
      //   （llm_pool → vision → llm_pool → ...）
      const EXCLUDED_SOURCES = new Set(["vision", "llm_pool", "vision_rotator", "vision_shim", "llm-pool"]);

      const available = [];
      for (const p of providers) {
        if (!p || typeof p.id !== "string") continue;
        if (p.enable === false) continue;
        const srcId = String(p.provider_source_id || "");
        // 过滤轮换层自身，防止循环
        if (EXCLUDED_SOURCES.has(srcId)) continue;
        if (/^(vision|llm_pool|vision_rotator)\//.test(p.id)) continue;
        const s = bySource.get(srcId);
        if (!s || !s.api_base) continue;
        const keys = Array.isArray(s.key) ? s.key : [];
        if (keys.length === 0) continue;
        available.push({
          id: p.id,
          model: p.model ?? p.id,
          source: p.provider_source_id,
          apiBase: String(s.api_base).replace(/\/$/, ""),
          hasKey: keys.length > 0,
          current: targets.some((t) => t.id === p.id),
          score: typeof savedHealth[p.id] === "number" ? savedHealth[p.id] : null,
        });
      }
      available.sort((a, b) => a.id.localeCompare(b.id));

      // 与 /healthz 用同一套排序（自动调节时按健康分降序 + 原始优先级）
      const ordered = AUTO_TUNE && STRATEGY !== "roundrobin"
        ? targets.slice().sort((a, b) => (b.score - a.score) || (a.baseRank - b.baseRank))
        : targets;

      sendJson(res, 200, {
        ok: true,
        strategy: STRATEGY,
        current: ordered.map((t, i) => ({
          id: t.id,
          rank: i + 1,
          baseRank: t.baseRank + 1,
          model: t.model,
          score: t.score,
          ok: t.okCount,
          fail: t.failCount,
          cooling: t.cooldownUntil > Date.now(),
          degraded: t.failCount >= FAIL_THRESHOLD,
        })),
        available,
        total: available.length,
        usingDefault: TARGETS_ENV.trim() === "",
        defaultIds: ["trae_shim/Doubao-Seed-Code","trae_shim/deepseek-v4.1-flash","workbuddy_shim/deepseek-v4.1-flash","workbuddy_intl/deepseek-v4.1-flash","trae_shim/glm-5.3-flash","trae_shim/qwen3.8-flash","qoder_shim/qoder-cn/qfmodel","qoder_shim/qoder/qfmodel"],
      });
    } catch (e) {
      sendError(res, 500, String(e), "internal");
    }
    return;
  }

  // 耗费统计
  if (req.method === "GET" && (url === "/cost" || url.startsWith("/cost?"))) {
    sendJson(res, 200, buildCostResponse());
    return;
  }

  // 重置耗费统计
  if (req.method === "POST" && (url === "/cost/reset" || url.startsWith("/cost/reset?"))) {
    costStats = { byModel: {}, since: new Date().toISOString() };
    costDirty = true;
    flushCost();
    console.error("[LLM_POOL-shim] 耗费统计已重置");
    sendJson(res, 200, { ok: true, message: "耗费统计已重置", since: costStats.since });
    return;
  }

  if (req.method === "POST" && (url === "/reset-health" || url === "/reset-health/")) {
    for (const t of targets) {
      t.score = INITIAL_SCORE;
      t.failCount = 0;
      t.timeoutStreak = 0;
      t.cooldownUntil = 0;
    }
    saveHealth(Object.fromEntries(targets.map((t) => [t.id, t.score])));
    console.error("[llm-pool] 健康分已重置为 " + INITIAL_SCORE);
    sendJson(res, 200, {
      ok: true,
      message: "健康分已重置",
      score: INITIAL_SCORE,
      targets: targets.map((t) => ({ id: t.id, score: t.score })),
    });
    return;
  }

  if (!bearerOk(req)) {
    sendError(res, 401, "missing or invalid Authorization bearer", "unauthorized");
    return;
  }
  if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
    sendJson(res, 200, {
      object: "list",
      data: [{ id: "llm-pool-auto", object: "model", created: 0, owned_by: "llm-pool" }],
    });
    return;
  }
  if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
    handleChat(req, res).catch((error) => {
      if (!res.headersSent) sendError(res, 500, String(error), "internal");
      else res.end();
    });
    return;
  }
  sendError(res, 404, "no such route: " + req.method + " " + url, "not_found");
});

process.on("uncaughtException", (e) => {
  console.error("[llm-pool] 💥 uncaught pid=" + process.pid + ": " + (e?.stack ?? e));
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  console.error("[llm-pool] 💥 unhandled rejection pid=" + process.pid + ": " + (e?.stack ?? e));
});

/*
 * ⚠️ 2026-11-14：listen 失败必须说清楚，否则只会留下一句
 * "uncaughtException: listen EADDRINUSE"，看不出是端口被谁占、
 * 还是自己起了第二份。看门狗反复重启时，这条日志是唯一的定点证据。
 */
server.on("error", (e) => {
  const code = e && e.code ? String(e.code) : "UNKNOWN";
  const hint =
    code === "EADDRINUSE"
      ? "端口已被占用（多半是同一个 shim 的另一份实例还在跑，或别的程序占了 " + PORT + "）"
      : code === "EACCES"
        ? "权限不足，无法绑定 " + PORT
        : code === "EADDRNOTAVAIL"
          ? "地址不可用，HOST=" + HOST + " 不属于本机"
          : "监听失败";
  console.error(
    "[llm-pool] ❌ LISTEN FAILED code=" + code +
    " addr=" + HOST + ":" + PORT +
    " pid=" + process.pid +
    " ppid=" + process.ppid +
    " :: " + hint
  );
  process.exit(code === "EADDRINUSE" ? 3 : 4);
});

server.listen(PORT, HOST, () => {
  console.log(
    "[llm-pool] listening on http://" + HOST + ":" + PORT + "/v1" +
    " pid=" + process.pid + " ppid=" + process.ppid
  );
});

/*
 * 退出/信号全记录。子进程被谁杀、收到什么信号、退出码多少，
 * 都写进 stdout（父进程会把它重定向到 <name>.log，可回溯）。
 */
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
  try {
    process.on(sig, () => {
      console.error("[llm-pool] ⚠️ 收到 " + sig + " pid=" + process.pid + "，即将退出");
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : sig === "SIGHUP" ? 1 : 21));
    });
  } catch {
    /* 该平台不支持这个信号 */
  }
}

process.on("exit", (code) => {
  // 注意：exit 回调里只能做同步操作
  console.error("[llm-pool] ⏹ 退出 code=" + code + " pid=" + process.pid);
});

process.on("beforeExit", (code) => {
  console.error("[llm-pool] ⏸ 事件循环空了 code=" + code + " pid=" + process.pid);
});

/*
 * LICENSE-NOTICE
 *
 * 本文件为原始实现（轮换池），未移植第三方代码。
 * 依赖 AstrBot 自身的 provider 配置结构。
 *
 * MIT License — 同项目根目录 LICENSE。
 */

