#!/usr/bin/env node
/**
 * vision-shim —— 视觉模型轮换器，给 AstrBot 的图片描述用
 *
 * 为什么需要它：
 *   AstrBot 的 default_image_caption_provider_id 只接受**一个** provider ID，
 *   _request_img_caption() 里没有任何 fallback（astr_main_agent.py:757-785）。
 *   而且视觉在 5 个地方被用到（核心图片描述、chat_plus 群聊/私聊、meme 语义/自动收集），
 *   全部各自按 ID 取 provider。改核心只能覆盖 1 个，改插件要动 2 个代码库。
 *
 *   所以在最底下加一层：所有视觉配置都指向 vision_rotator/vision-auto，
 *   由本 shim 在这些上游之间轮换 + 失败自动换下一个。
 *
 * 用法：
 *   VISION_SHIM_PORT=8791 node vision-shim.mjs
 */

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

// ── 私有适配层（不进 GitHub 仓库）──────────────────────
// 内容审核拒绝识别属于本机部署的隐私适配。
// 没有 _private-adapters.mjs 时降级为「不识别，按普通失败处理」。
let PRIV = null;
try {
  PRIV = await import("./_private-adapters.mjs");
} catch { /* 纯桥接模式 */ }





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
// 落盘到 .vision-cost.json，供 /cost 查询。

const COST_FILE = process.env.VISION_COST_FILE ||
  join(fileURLToPath(new URL(".", import.meta.url)), ".vision-cost.json");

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

/* ── 拒绝检测（2026-11-18）─────────────────────────────────
 * 上游视觉模型遇到擦边/敏感图，会返回 HTTP 200 + 正常 JSON 结构，
 * 但 content 是一句安全拒绝话术，例如：
 *   「我无法为你详细描述这张图里的具体画面内容。」
 *   「我不能为这类包含低俗擦边、不良导向内容的信息提供描述服务」
 *
 * 这不算识图成功。命中时应返回非 null，调用方据此判定失败、轮换下一个。
 *
 * 两层判定（因为上游拒绝话术是活的，穷举追不上）：
 *   第 1 层：列举常见明确话术
 *   第 2 层：结构启发式 —— 有拒绝动词 + 提到描述/画面 + 完全没有画面内容词
 * ──────────────────────────────────────────────────────── */
const REFUSAL_PATTERNS = [
  // 能力缺失类
  /无法(为|帮)?你?(详细)?描述/,
  /无法查看/, /无法看到/, /无法处理(此|这)?(张)?图/, /无法分析(图|图像|图片)/,
  /无法接收(和处理)?(图|图像|图片)/, /无法提供描述/,
  /不支持多模态/, /不支持(图|图像|图片)(输入)?/,
  /不具备(接收和)?分析图像的能力/, /纯文本模型/,
  // 价值判断类
  /不能为这类/, /不能提供描述服务/, /不能(为你|对这张|对这种).{0,15}描述/,
  /不对这类(画面|内容|信息).{0,8}描述/, /不(会)?提供(具体)?描述/,
  /进行描述传播/, /自觉远离这类/, /请你远离这类/,
  // 合规话术类
  /清朗网络空间/, /不良网络信息/, /违背公序良俗/,
  /软色情擦边|低俗擦边性质|涉及低俗/,
  /不适合(对)?此?类内容/,
  // 其它
  /看不见(这张)?图/,
  // 英文
  /I can(?:'|')t see/i, /I'?m unable to (view|see|analy)/i,
  /I cannot (view|see|analy|process)/i, /as a text-only model/i,
];

// 第 2 层启发式用的词表
const REFUSAL_VERBS = /我不能|我无法|无法|不能|抱歉|拒绝|不予|不便|不适合/;
const DESCRIBE_WORDS = /描述|画面|图片|图像|内容/;
// 注意：这里只放「客观画面元素」，绝对不能放「擦边」「低俗」「色情」
// 因为正常描述里也会出现「擦边广告」「色情擦边球」，放了会误杀
const CONTENT_WORDS = /左侧|右侧|左边|右边|截图|卡片|广告|视频|播放|点赞|封面|角色|人物|文字|界面|页面/;

/**
 * 判断一次视觉响应是否为拒绝。
 * @param {any} payload 上游返回的 JSON（OpenAI chat.completion 结构）
 * @returns {string|null} 命中返回原因（用于日志），未命中返回 null
 */
function detectRefusal(payload) {
  let text = "";
  try {
    const ch = (payload && payload.choices && payload.choices[0]) || {};
    text = String((ch.message || {}).content || "").trim();
  } catch {
    return null;
  }
  if (!text) return null;
  const head = text.slice(0, 90);

  // 第 1 层：明确话术
  for (const re of REFUSAL_PATTERNS) {
    if (re.test(head)) return head.slice(0, 60);
  }

  // 第 2 层：结构启发式（短回复 + 有拒绝动词 + 提到描述 + 没有画面内容词）
  if (
    text.length < 300 &&
    REFUSAL_VERBS.test(head) &&
    DESCRIBE_WORDS.test(head) &&
    !CONTENT_WORDS.test(head)
  ) {
    return "heuristic: " + head.slice(0, 50);
  }

  return null;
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
    console.error("[VISION-shim] 写耗费统计失败: " + String(e));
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

const PORT = Number(process.env.VISION_SHIM_PORT ?? 8791);
const TOKEN = process.env.VISION_SHIM_TOKEN ?? "sk-vision-local";
const HOST = "127.0.0.1";
const CONFIG_FILE = process.env.ASTRBOT_CONFIG || "cmd_config.json";

// 启动时若配置文件不存在，明确告知而不是静默失败
if (!existsSync(CONFIG_FILE)) {
  console.error(
    "[vision-shim] 找不到 AstrBot 配置: " + CONFIG_FILE + "\n" +
    "  请用 ASTRBOT_CONFIG 环境变量指向你的 cmd_config.json"
  );
  process.exit(2);
}

const VIRTUAL_MODEL = "vision-auto";

/**
 * 参与轮换的视觉模型。providerId 用来从 cmd_config.json 里取 api_base 和 key，
 * 不把密钥写进本文件。
 *
 * 2026-10-28 实测（纯蓝 64x64 PNG）：
 *   zhipu_vision/glm-4v-flash          573ms  OK
 *   intern_qwen_vision/qwen3.8-27b     688ms  OK
 *   workbuddy_shim/minimax-m3.1-flash 2141ms  OK
 *   workbuddy_intl/minimax-m3.1-flash 1956ms  OK
 *   qoder_shim/qoder-cn/gfmodel       3873ms  OK（时好时坏）
 *   workbuddy 的两个 deepseek-v4.1-flash 都是 429 soft_rate，暂时排除
 */
const DEFAULT_TARGET_IDS = [
  // 按实测成功率排序（2026-11-04 统计）：
  //   workbuddy_shim/minimax-m3.1-flash    148 OK / 8 FAIL   95%   8.9s
  //   workbuddy_intl/minimax-m3.1-flash    127 OK / 19 FAIL  87%   9.1s
  //   zhipu_vision                         125 OK / 40 FAIL  76%   5.4s（余额不足时全挂）
  //   intern_qwen_vision                    38 OK / 101 FAIL 27%   9.2s（quota 超限）
  //   qoder_shim/qoder-cn/gfmodel           15 OK / 109 FAIL 12%  12.8s（排队）
  "workbuddy_shim/minimax-m3.1-flash",
  "workbuddy_intl/minimax-m3.1-flash",
  "zhipu_vision",
  "intern_qwen_vision",
  "qoder_shim/qoder-cn/gfmodel",
];

/**
 * 轮换策略：
 *   "priority" —— 按列表顺序，优先用靠前的；前面的挂了/冷却才用后面的（默认）
 *   "roundrobin" —— 依次轮换，均摊负载
 */
const STRATEGY = (process.env.VISION_STRATEGY ?? "priority").trim().toLowerCase();
// 2026-12-04：兜底模型（收费）—— 只在其他全部失败后才用
const DEPRIORITIZED = new Set(
  String(process.env.VISION_DEPRIORITIZE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

// 2026-12-04：兜底模型的权重乘数（越小越不容易被随机选中）
const DEPRIORITY_FACTOR = 0.0001;

/** 优先级模式下的失败降级阈值：连续失败几次就跳到下一个。 */
const FAIL_THRESHOLD = Number(process.env.VISION_FAIL_THRESHOLD ?? 2) || 2;

const TARGETS_ENV = process.env.VISION_TARGETS ?? "";
const TARGET_IDS =
  TARGETS_ENV.trim() !== ""
    ? TARGETS_ENV.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_TARGET_IDS;

// ── 协议选择（2026-11-21 新增）───────────────────────────────
//
// 默认全部走 OpenAI Chat。部分模型在 Anthropic Messages 协议下明显更快
// （实测 Sage-S2.1-Flash 识图 13.2s → 5.6s）。
//
// 环境变量格式：id=proto,id=proto
//   VISION_PROTO="intern_source/Sage-S2.1-Flash=anthropic"
//
// 不设时行为与旧版完全一致（全部走 openai）。
const PROTO_ENV = process.env.VISION_PROTO ?? "";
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
const SCORE_MIN = 0;
/** 成功一次加多少。 */
const RECOVER_STEP = Number(process.env.VISION_RECOVER_STEP ?? 5) || 5;
/** 2026-12-05：慢响应阈值，超过就扣分（配合 weighted 降权）。 */
const SLOW_MS = Number(process.env.VISION_SLOW_MS ?? 15000) || 15000;
/** 超时一次扣多少（比普通失败更狠）。 */
const TIMEOUT_PENALTY = Number(process.env.VISION_TIMEOUT_PENALTY ?? 25) || 25;
/** 普通失败一次扣多少。 */
const FAIL_PENALTY = Number(process.env.VISION_FAIL_PENALTY ?? 12) || 12;
/** 启动时的初始分。 */
const INITIAL_SCORE = Number(process.env.VISION_INITIAL_SCORE ?? 70) || 70;
/** 是否启用自动调节。 */
const AUTO_TUNE = (process.env.VISION_AUTO_TUNE ?? "1") !== "0";

/** 健康分持久化文件（与 shim 同目录）。 */
const HEALTH_FILE = process.env.VISION_HEALTH_FILE ||
  join(fileURLToPath(new URL(".", import.meta.url)), ".vision-health.json");

/** 读上次的健康分。 */
function loadHealth() {
  try {
    const doc = JSON.parse(readFileSync(HEALTH_FILE, "utf8"));
    if (doc && typeof doc === "object" && doc.scores && typeof doc.scores === "object") {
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
      JSON.stringify({ updatedAt: new Date().toISOString(), scores }, null, 2),
      "utf8",
    );
  } catch (e) {
    console.error("[vision-shim] 写健康分失败: " + String(e));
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
    if (!p) { skipped.push({ id, why: "provider 不存在" }); continue; }
    const s = bySource.get(p.provider_source_id);
    if (!s || !s.api_base) { skipped.push({ id, why: "provider_source 没有 api_base" }); continue; }
    const keys = Array.isArray(s.key) ? s.key : [];
    if (keys.length === 0) { skipped.push({ id, why: "没有 api key" }); continue; }
    out.push({
      id,
      base: String(s.api_base).replace(/\/$/, ""),
      model: p.model ?? id,
      key: keys[0] ?? "",
      proto: protoOf(id),
      cooldownUntil: 0,
      okCount: 0,
      failCount: 0,
      /** 原始优先级（配置里的顺序，越小越靠前）。 */
      baseRank: idx,
      /** 健康分，从持久化文件恢复。 */
      score: clampScore(
        typeof savedHealth[id] === "number" ? savedHealth[id] : INITIAL_SCORE,
      ),
      /** 连续超时次数（用于日志和更激进的降级）。 */
      timeoutStreak: 0,
    });
  }
  // 提示被跳过的目标 —— 常见于用户删掉了某个 provider，
  // 但配置里还留着它的 id（或者用了别人配置的默认列表）
  if (skipped.length > 0) {
    console.error(
      "[vision-shim] " + skipped.length + " 个目标被跳过（在配置里但用不了）：",
    );
    for (const s of skipped) {
      console.error("  ✗ " + s.id + "  —— " + s.why);
    }
    console.error("[vision-shim] 如果这些是别人配置里的 provider，忽略即可；");
    console.error("[vision-shim] 想清理就在 WebUI 的「轮换层」里删掉它们。");
  }

  return out;
}

let targets = loadTargets();
console.error("[vision-shim] 策略=" + STRATEGY + "  目标 " + targets.length + " 个（按优先级）:");
targets.forEach((t, i) => console.error("  " + (i + 1) + ". " + t.id));

/** 轮换游标：每次成功就往后挪一格，实现"换着使用" */
let cursor = 0;

/** 失败后冷却多久再参与轮换 */
const COOLDOWN_RATE_LIMIT = 60_000;
const COOLDOWN_OTHER = 30_000;

/* ── 超时预算（2026-11-18）──────────────────────────────────
 * 轮换是串行的。固定超时有两个死结：
 *   - 太小：误杀慢但成功的请求（实测 p99 达 30s，max 85s）
 *   - 太大：第一个目标卡满就拖死整轮（调用方断开 → 后续全 AbortError）
 *
 * 改成按剩余预算动态分配：每个目标最多用「剩余时间 / 剩余目标数」，
 * 并夹在 [MIN, MAX] 之间，保证目标多时每个仍有机会。
 *
 * 环境变量（单位：秒）：
 *   VISION_CALLER_BUDGET_MS  调用方总预算，默认 100
 *   VISION_TARGET_MIN_MS     单目标下限，默认 8
 *   VISION_TARGET_MAX_MS     单目标上限，默认 60
 * ──────────────────────────────────────────────────────── */
const CALLER_BUDGET_MS =
  Number(process.env.VISION_CALLER_BUDGET_MS ?? 100) * 1000 || 100_000;
const TARGET_TIMEOUT_MIN_MS =
  Number(process.env.VISION_TARGET_MIN_MS ?? 8) * 1000 || 8_000;
const TARGET_TIMEOUT_MAX_MS =
  Number(process.env.VISION_TARGET_MAX_MS ?? 60) * 1000 || 60_000;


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

/** 上游返回是否算"这个目标能用" */
function usable(payload) {
  try {
    const ch = payload?.choices?.[0];
    if (!ch) return false;
    const c = ch.message?.content;
    const hasText = typeof c === "string" && c.trim() !== "";
    const hasTool = Array.isArray(ch.message?.tool_calls) && ch.message.tool_calls.length > 0;
    return hasText || hasTool;
  } catch {
    return false;
  }
}

/** 依次尝试：从游标开始，跳过冷却中的，失败换下一个 */
// ── Anthropic 协议转换（2026-11-21 新增）─────────────────────
//
// 识图场景的特殊点：消息里带 image_url（data:image/...;base64,xxx），
// 要转成 Anthropic 的 { type: "image", source: { type: "base64", media_type, data } }。

/** 解析 data URL，拆出 media_type 和 base64 内容。 */
function parseDataUrl(url) {
  if (typeof url !== "string") return null;
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!m) return null;
  return { mediaType: m[1], data: m[2], };
}

/** OpenAI 的 content 数组 → Anthropic 的 content blocks。 */
function toAnthropicParts(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text") {
      out.push({ type: "text", text: part.text ?? "" });
    } else if (part.type === "image_url") {
      const parsed = parseDataUrl(part.image_url?.url);
      if (parsed) {
        out.push({
          type: "image",
          source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
        });
      }
    }
  }
  return out;
}

/** OpenAI 请求体 → Anthropic 请求体。 */
function toAnthropicRequest(bodyObj, model) {
  let system = "";
  const messages = [];
  for (const m of bodyObj.messages ?? []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system") {
      system += (system ? "\n\n" : "") + (typeof m.content === "string" ? m.content : "");
      continue;
    }
    const parts = toAnthropicParts(m.content);
    if (parts.length === 0) continue;
    messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: parts });
  }
  // Anthropic 要求首条是 user
  while (messages.length && messages[0].role !== "user") messages.shift();
  const body = {
    model,
    max_tokens: bodyObj.max_tokens || bodyObj.max_completion_tokens || 8192,
    messages,
  };
  if (system) body.system = system;
  if (bodyObj.temperature != null) body.temperature = bodyObj.temperature;
  if (bodyObj.top_p != null) body.top_p = bodyObj.top_p;
  return body;
}

/** Anthropic 响应 → OpenAI 响应。 */
function fromAnthropicResponse(anth, requestedModel) {
  const blocks = Array.isArray(anth?.content) ? anth.content : [];
  let text = "";
  for (const b of blocks) {
    if (b.type === "thinking") continue;   // 丢弃思考过程
    if (b.type === "text") text += b.text ?? "";
  }
  let finish = "stop";
  if (anth?.stop_reason === "max_tokens") finish = "length";
  return {
    id: anth?.id ?? "",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish }],
    usage: {
      prompt_tokens: anth?.usage?.input_tokens ?? 0,
      completion_tokens: anth?.usage?.output_tokens ?? 0,
      total_tokens: (anth?.usage?.input_tokens ?? 0) + (anth?.usage?.output_tokens ?? 0),
    },
  };
}

async function tryOne(t, bodyObj, signal) {
  const useAnth = t.proto === "anthropic";
  const url = t.base + (useAnth ? "/messages" : "/chat/completions");

  const headers = { "Content-Type": "application/json" };
  let body;
  if (useAnth) {
    body = toAnthropicRequest(bodyObj, t.model);
    headers["x-api-key"] = t.key;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = "Bearer " + t.key;   // 兼容：某些网关只认这个
  } else {
    body = { ...bodyObj, model: t.model };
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
    return { ok: false, rateLimited: upstream.status === 429, status: upstream.status, detail: text };
  }

  const text = await upstream.text();
  let payload;
  // 🆕 2026-11-21：上游限流/审核时可能返回 SSE（data: {...}），先试 SSE 再试 JSON
  const _sseText = (() => {
    if (text.indexOf("data:") < 0) return null;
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
      if (payload && payload.error) {
        const msg = String(payload.error.message || "");
        const code = String(payload.error.code || payload.error.type || "");
        const isContentCheck = /content_check|sensitive/i.test(code + msg);
        console.error("[vision-shim][SSE-ERROR] " + t.id + " " + code + ": " + msg.slice(0, 100));
        return {
          ok: false, rateLimited: false, contentRejected: isContentCheck, status: 200,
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
      return { ok: false, rateLimited: false, status: 200, detail: "bad json: " + text.slice(0, 200) };
    }
  }
  if (useAnth) payload = fromAnthropicResponse(payload, t.model);
  if (!usable(payload)) {
    return { ok: false, rateLimited: false, status: 200, detail: "empty content" };
  }
  return { ok: true, payload };
}

const MAX_IMAGE_BASE64_BYTES = Number(process.env.VISION_MAX_IMAGE_B64 ?? 4_000_000);
// 2026-12-07：压缩目标带上限（默认比上限低 15%，留余量）
const COMPRESS_TARGET_BYTES = Math.floor(
  MAX_IMAGE_BASE64_BYTES * (Number(process.env.VISION_COMPRESS_RATIO ?? 0.85) || 0.85),
);
// 2026-12-07：ffmpeg 路径（可用环境变量覆盖）
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";

/**
 * 2026-12-07：真正压缩 base64 图片。
 * 原实现只检查不压缩，函数名 shrinkOversizedImages 名不副实，
 * 导致 4MB 以上的图直接 413 失败（实测 9 次失败全是这个原因）。
 *
 * 策略：ffmpeg 逐步降质 + 缩放，直到 base64 长度低于目标值。
 * 失败时返回 null（调用方按原逻辑报错）。
 */
function compressBase64Image(dataUrl, targetLen) {
  try {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return null;
    const header = dataUrl.slice(0, comma + 1);
    const b64 = dataUrl.slice(comma + 1);
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0) return null;

    // 依次尝试：质量递减 + 尺寸递减
    const plans = [
      { q: "4", scale: "iw*0.8:ih*0.8" },
      { q: "6", scale: "iw*0.65:ih*0.65" },
      { q: "8", scale: "iw*0.5:ih*0.5" },
      { q: "10", scale: "iw*0.35:ih*0.35" },
      { q: "12", scale: "iw*0.25:ih*0.25" },
    ];

    // 2026-12-07：PNG 透明底直接转 JPEG 会变黑底，先铺白底。
    // 实测：RGBA PNG → JPEG 后四角像素 (0,0,0)，识别会误判为深色图。
    // 用 ffmpeg 的 pad + color 输出白底（只在原图有 alpha 时需要）。
    const alphaFixFilter = "scale=trunc(iw*(SCALE)):trunc(ih*(SCALE)),pad=iw:ih:0:0:white";

    // 2026-12-07：GIF 动图默认只取第一帧，可能丢掉关键信息。
    // 这里取中间帧（更有代表性），用 -ss 定位。
    let gifSeek = "";

    // 2026-12-07：按 mime 决定临时文件扩展名。
    // ffmpeg 对无扩展名/未知扩展名的嗅探不可靠，实测 .img 会导致 GIF 处理失败。
    const _mimeMatch = /data:([^;]+);base64,/.exec(dataUrl);
    const _mime = (_mimeMatch && _mimeMatch[1]) || "image/jpeg";
    const _extMap = {
      "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png",
      "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp",
    };
    const _inExt = _extMap[_mime.toLowerCase()] || ".jpg";
    const tmpIn = join(tmpdir(), "vshim_in_" + randomUUID() + _inExt);
    const tmpOut = join(tmpdir(), "vshim_out_" + randomUUID() + ".jpg");
    try {
      writeFileSync(tmpIn, buf);

      // 2026-12-07：探测原图是否带 alpha（PNG/WebP 常见）以及是否动图。
      // - 带 alpha → 必须先铺白底，否则 JPEG 变黑底
      // - 动图 → 取中间帧更有代表性（默认只取第一帧可能丢关键信息）
      let needsAlphaFix = false;
      let isAnimated = false;
      // 2026-12-07：用 -i 直接读 stderr 拿元信息。
      // 原来用 "-f null -" 会把 stderr 吞掉，probeText 永远为空，
      // 导致 needsAlphaFix / isAnimated 全部判定失败（实测确认）。
      let probeText = "";
      try {
        const probe = execFileSync(
          FFMPEG_BIN,
          ["-hide_banner", "-i", tmpIn],
          { timeout: 15000, stdio: ["ignore", "ignore", "pipe"] },
        );
        probeText = String(probe || "");
      } catch (probeErr) {
        // ffmpeg -i 无输出文件时必然非零退出，信息在 stderr
        probeText = String((probeErr && (probeErr.stderr || probeErr.message)) || "");
      }
      if (/Video:\s+\w+.*\(.*a\)/.test(probeText) || /alpha_mode|yuva|rgba|bgra/i.test(probeText)) {
        needsAlphaFix = true;
      }
      // 动图判定：出现 "Duration:" 且不是静态图常见的单帧提示；用 -vf 数帧太慢，这里看 codec/mime 更直接
      if (_mime.toLowerCase() === "image/gif" || /gif/i.test(probeText)) {
        isAnimated = true;
      }

      // 2026-12-07：整体压缩时间上限。小l 指出失败路径（ffmpeg 卡住）
      // 会每个 plan 卡 20s，5 个最坏 100s，期间整个 Node 进程被同步阻塞。
      // 这里加 25s 硬上限，超了立刻放弃，不再试后续 plan。
      const _compressDeadline = Date.now() + 25000;

      for (const plan of plans) {
        // 2026-12-07：小l 指出边界问题 —— 原来只在 plan 开始前查 deadline，
        // 单个 execFileSync 的 timeout 是 12s，所以最后一个 plan 仍可能跑到 37s。
        // 改成动态计算本轮超时：min(12s, 距 deadline 剩余)。
        const _remainMs = _compressDeadline - Date.now();
        if (_remainMs <= 0) {
          console.error(
            "[vision-shim] compress aborted: exceeded 25s deadline at plan q=" + plan.q,
          );
          break;
        }
        const _planTimeout = Math.min(12000, _remainMs);
        try {
          // 2026-12-07：组装 ffmpeg 参数。三点修复（都经实测）：
          // 1) 多帧输入（GIF）必须 -frames:v 1，且【不能】加 -f image2
          //    （image2 是序列输出器，单帧会报 "Cannot write more than one file"）
          // 2) PNG 透明底转 JPEG 会变黑，需先合成到白色背景
          //    实测：color源 + overlay 方案四角=白、中心=原色，正确
          // 3) 动图取 0.5s 处中间帧，比第一帧更有代表性
          const args = ["-y", "-loglevel", "error"];
          // 2026-12-07：seek 时间从 0.5 改 0.2。实测 0.6s 的 GIF 用 0.5 会取不到帧
          // （rc=0 但输出 0 字节）。0.2 对大多数 GIF 都在有效区间内。
          if (isAnimated) args.push("-ss", "0.2");
          args.push("-i", tmpIn);
          args.push("-frames:v", "1");
          args.push("-q:v", plan.q);
          if (needsAlphaFix) {
            // 2026-12-07：白底合成（实测 5 种写法，只有这个对）。
            // 坑1：color 的 s= 不支持 iw*0.8 表达式（"No option name near ih*0.8"）→ 必须给具体像素
            // 坑2：color s=1x1 + overlay → 整图缩成 6x6 全白
            // 坑3：drawbox t=fill → 盖住内容
            // 坑4：scale2ref 不带具体尺寸 → 输出翻倍
            // 正确：白源给个足够大的固定像素 + scale2ref 对齐到 fg 尺寸
            // 2026-12-07：白底合成（实测 5 种写法，只有这个对）。
            // 关键点：color 的 s= 不能写表达式（会报 No option name），必须给具体像素；
            // 但 scale2ref=w=iw:h=ih 会把背景强制缩到前景尺寸，
            // 所以 4096 只是「够大的初始值」，不参与最终尺寸计算。
            // 已实测 4K(3840)/8K(7680) 原图都按 0.8 正确缩放，不会被裁。
            // 踩过的坑：
            //   pad=iw:ih:color=white      → 四角 (0,1,0) 还是黑
            //   split+pad+overlay          → 同上，无效
            //   drawbox t=fill             → 盖住内容，中心也变白
            //   color s=1x1 + overlay      → 整图缩成 6x6 全白
            args.push(
              "-filter_complex",
              "[0:v]scale=" + plan.scale + ",format=rgba[fg];" +
                "color=c=white:s=4096x4096[bg0];" +
                "[bg0][fg]scale2ref=w=iw:h=ih[bg][fg2];" +
                "[bg][fg2]overlay=format=auto,format=yuvj420p",
            );
          } else {
            args.push("-vf", "scale=" + plan.scale);
          }
          args.push(tmpOut);   // 不给 -f，让 ffmpeg 按 .jpg 扩展名推断

          execFileSync(FFMPEG_BIN, args, { timeout: _planTimeout, stdio: "ignore" });
          if (!existsSync(tmpOut)) continue;
          const out = readFileSync(tmpOut);
          if (out.length === 0) continue;
          const outB64 = out.toString("base64");
          if (outB64.length <= targetLen) {
            console.log(
              "[vision-shim] compressed " + b64.length + "B -> " + outB64.length +
              "B (q=" + plan.q + " scale=" + plan.scale + ")",
            );
            // 统一按 JPEG 输出
            return "data:image/jpeg;base64," + outB64;
          }
        } catch {
          /* 试下一个方案 */
        }
      }
      return null;
    } finally {
      try { unlinkSync(tmpIn); } catch {}
      try { unlinkSync(tmpOut); } catch {}
    }
  } catch (e) {
    console.error("[vision-shim] compress failed: " + (e?.message || e));
    return null;
  }
}

/**
 * 2026-12-07：检查并就地压缩超限图片。
 * 返回空串表示全部合规（必要时已就地替换为压缩版）；
 * 返回非空字符串表示无法压缩到合规，调用方应报错。
 */
function shrinkOversizedImages(bodyObj, limit) {
  const msgs = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
  for (const m of msgs) {
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      const url = part?.image_url?.url;
      if (typeof url !== "string" || !url.startsWith("data:")) continue;
      if (url.length <= limit) continue;

      // 超限：先尝试压缩
      const compressed = compressBase64Image(url, COMPRESS_TARGET_BYTES);
      if (compressed && compressed.length <= limit) {
        part.image_url.url = compressed;
        continue;
      }
      return (
        "image base64 " + url.length + "B exceeds limit " + limit + "B" +
        " (compression failed; try smaller image or set VISION_MAX_IMAGE_B64)"
      );
    }
  }
  return "";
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

  // 客户端传来的 model 忽略，统一按轮换走；但保留其他字段（messages/图片/tools 等）
  const bodyObj = { ...input, model: VIRTUAL_MODEL, stream: false };
  delete bodyObj.stream;

  // 上游对附件有体积上限（超了报 code 11154），超限就直接判失败并换下一个候选，
  // 避免白等十几秒超时、也避免把好候选的 failCount 拖高。
  const oversized = shrinkOversizedImages(bodyObj, MAX_IMAGE_BASE64_BYTES);
  if (oversized) {
    console.error("[vision-shim] request dropped: " + oversized);
    sendError(res, 413, oversized, "image_too_large");
    return;
  }

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  const n = targets.length;
  if (n === 0) {
    sendError(res, 503, "no vision target available", "no_target");
    return;
  }

  const now = Date.now();

  // 按策略生成尝试顺序
  let order;
  if (STRATEGY === "weighted") {
    // 2026-12-04：从 llm-pool 移植。按健康分加权随机，分高更容易排前面但不绝对。
    order = targets
      .map((t) => {
        const base = Math.pow(Math.max(1, t.score), 1);
        const mul = DEPRIORITIZED.has(t.id) ? DEPRIORITY_FACTOR : 1;
        return { t, k: base * mul * Math.random() };
      })
      .sort((a, b) => b.k - a.k)
      .map((x) => x.t);
    // 兜底模型强制排末尾
    if (DEPRIORITIZED.size > 0) {
      const normal = order.filter((t) => !DEPRIORITIZED.has(t.id));
      const backstop = order.filter((t) => DEPRIORITIZED.has(t.id));
      order = [...normal, ...backstop];
    }
  } else if (STRATEGY === "roundrobin") {
    order = [];
    for (let i = 0; i < n; i += 1) order.push(targets[(cursor + i) % n]);
  } else if (AUTO_TUNE) {
    // priority + 自动调节：按健康分降序，同分按原始优先级
    order = targets.slice().sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.baseRank - b.baseRank;
    });
  } else {
    // priority + 关闭自动调节：只看原始配置顺序
    order = targets.slice().sort((a, b) => a.baseRank - b.baseRank);
  }

  // 2026-12-04：兜底模型强制排到末尾，其他全部失败才轮到
  if (DEPRIORITIZED.size > 0) {
    const normal = order.filter((t) => !DEPRIORITIZED.has(t.id));
    const backstop = order.filter((t) => DEPRIORITIZED.has(t.id));
    if (backstop.length > 0) {
      order = [...normal, ...backstop];
    }
  }

  const failures = [];
  const budgetStart = Date.now();
  let tried = 0;
  for (const t of order) {
    if (t.cooldownUntil > now) {
      // 2026-12-05：全池冷却时强制重试最后一个（冷却只是软惩罚，不该让视觉全哑）
      const allCooling = order.length > 0 && order.every((x) => x.cooldownUntil > now);
      const isLast = order[order.length - 1] === t;
      if (!allCooling || !isLast) {
        failures.push(t.id + ": cooldown");
        continue;
      }
      console.error("[vision-shim] 全池冷却，强制重试最后目标: " + t.id);
      t.cooldownUntil = 0;
    }
    // 动态预算：剩余时间 / 剩余未尝试目标数，夹在 [MIN, MAX]
    const remainingMs = CALLER_BUDGET_MS - (Date.now() - budgetStart);
    if (remainingMs < TARGET_TIMEOUT_MIN_MS) {
      failures.push(t.id + ": budget exhausted");
      break;
    }
    const remainingTargets = order.filter(
      (x) => x.cooldownUntil <= now,
    ).length - tried;
    const perTargetMs = Math.max(
      TARGET_TIMEOUT_MIN_MS,
      Math.min(
        TARGET_TIMEOUT_MAX_MS,
        Math.floor(remainingMs / Math.max(1, remainingTargets)),
      ),
    );
    tried += 1;
    console.error(
      "[vision-shim] " + t.id + " 尝试（预算 " + perTargetMs + "ms）",
    );
    const t0 = Date.now();
    let r;
    try {
      r = await tryOne(
        t,
        bodyObj,
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(perTargetMs),
        ]),
      );
    } catch (error) {
      r = { ok: false, rateLimited: false, status: 0, detail: "transport: " + String(error) };
    }
    const ms = Date.now() - t0;

    // 🆕 2026-11-18 拒绝检测：HTTP 200 但内容是拒答，不算成功。
    // 上游遇到敏感图会返回 200 + 正常结构 + 拒绝文案，
    // 不拦的话会把它当图片描述传给上层，用户看到「图没读出来」。
    if (r.ok) {
      const refusal = detectRefusal(r.payload);
      if (refusal) {
        r = {
          ok: false,
          rateLimited: false,
          status: 200,
          detail: "refusal: " + refusal,
        };
      }
    }

    if (r.ok) {
      t.okCount += 1;
      t.failCount = 0;
      t.timeoutStreak = 0;
      t.cooldownUntil = 0;
      if (AUTO_TUNE) {
        // 2026-12-04：成功也看耗时 —— 慢模型扣分，让 weighted 少选它
        // 超过 SLOW_MS 视为慢，按超出比例扣 1~15 分
        const slowPenalty = ms > SLOW_MS
          ? Math.min(15, Math.max(1, Math.round((ms - SLOW_MS) / 5000)))
          : 0;
        const delta = slowPenalty > 0 ? -slowPenalty : RECOVER_STEP;
        t.score = clampScore(t.score + delta);
        saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
        console.error(
          "[vision-shim] " + t.id + " 健康分 " + (delta > 0 ? "+" : "") + delta +
          " → " + t.score + (slowPenalty > 0 ? "（慢 " + ms + "ms）" : ""),
        );
      }
      if (STRATEGY === "roundrobin") {
        cursor = (targets.indexOf(t) + 1) % n;
      }
      const out = r.payload;
      out.model = VIRTUAL_MODEL;
      out._vision_target = t.id;
      console.error("[vision-shim] " + t.id + " OK " + ms + "ms");
      // 记录耗费（按实际命中的 target 记，便于看出哪个上游在花钱）
      try {
        const u = out.usage || {};
        recordCost(t.id, u.credit ?? null, u);
        flushCost();
      } catch { /* ignore */ }
      sendJson(res, 200, out);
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

    // 内容审核拒绝不怪模型（换模型一样被拒），不扣分不冷却。
    // 判定逻辑在私有适配层，没有就当作普通失败。
    const _isContentRejected = PRIV?.isContentRejected
      ? PRIV.isContentRejected(r, detail)
      : false;

    if (_isContentRejected) {
      failures.push(t.id + " content_check_rejected");
      console.error("[vision-shim] " + t.id + " 内容审核拒绝（不扣分）: " + detail.slice(0, 100));
      continue;
    }

    t.cooldownUntil = Date.now() + (r.rateLimited ? COOLDOWN_RATE_LIMIT : COOLDOWN_OTHER);

    if (AUTO_TUNE) {
      const penalty = isTimeout ? TIMEOUT_PENALTY : FAIL_PENALTY;
      t.score = clampScore(t.score - penalty);
      saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
      console.error(
        "[vision-shim] " + t.id + " 健康分 -" + penalty +
        (isTimeout ? "（超时）" : "") + " → " + t.score,
      );
    }

    failures.push(t.id + " HTTP" + r.status + " " + detail.slice(0, 120));
    console.error("[vision-shim] " + t.id + " FAIL " + ms + "ms: " + detail.slice(0, 160));
  }

  // 2026-12-05：最后兜底 —— 全部失败（超时/限流/冷却）后，
  // 忽略冷却和预算，把所有视觉模型再试一轮，避免整条视觉链路哑掉。
  console.error("[vision-shim] 全失败兜底：忽略冷却，重试全部 " + order.length + " 个视觉模型");
  for (const t of order) {
    t.cooldownUntil = 0;
    const _t0 = Date.now();
    let _r;
    try {
      _r = await tryOne(t, bodyObj, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]));
    } catch (e) {
      _r = { ok: false, rateLimited: false, status: 0, detail: "transport: " + String(e) };
    }
    if (_r.ok && _r.payload) {
      console.error("[vision-shim] 兜底成功: " + t.id + " " + (Date.now() - _t0) + "ms");
      t.cooldownUntil = 0;
      const _out = _r.payload;
      _out.model = VIRTUAL_MODEL;
      _out._vision_target = t.id;
      sendJson(res, 200, _out);
      return;
    }
    console.error("[vision-shim] 兜底失败: " + t.id + " " + String(_r.detail || "").slice(0, 100));
  }

  sendError(
    res,
    503,
    "all vision targets failed: " + failures.join(" | "),
    "all_failed",
  );
}

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
    sendJson(res, 200, {
      ok: true,
      provider: "vision",
      port: PORT,
      strategy: STRATEGY,
      fail_threshold: FAIL_THRESHOLD,
      auto_tune: AUTO_TUNE,
      health_file: HEALTH_FILE,
      // 按当前实际尝试顺序返回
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
      //   （vision → llm_pool → vision → ...）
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
        defaultIds: ["workbuddy_shim/minimax-m3.1-flash","workbuddy_intl/minimax-m3.1-flash","zhipu_vision","intern_qwen_vision","qoder_shim/qoder-cn/gfmodel"],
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
    console.error("[VISION-shim] 耗费统计已重置");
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
    console.error("[vision-shim] 健康分已重置为 " + INITIAL_SCORE);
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
      data: [{ id: VIRTUAL_MODEL, object: "model", created: 0, owned_by: "vision-rotator" }],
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
  console.error("[vision-shim] 💥 uncaught pid=" + process.pid + ": " + (e?.stack ?? e));
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  console.error("[vision-shim] 💥 unhandled rejection pid=" + process.pid + ": " + (e?.stack ?? e));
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
    "[vision-shim] ❌ LISTEN FAILED code=" + code +
    " addr=" + HOST + ":" + PORT +
    " pid=" + process.pid +
    " ppid=" + process.ppid +
    " :: " + hint
  );
  process.exit(code === "EADDRINUSE" ? 3 : 4);
});

server.listen(PORT, HOST, () => {
  console.log(
    "[vision-shim] listening on http://" + HOST + ":" + PORT + "/v1" +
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
      console.error("[vision-shim] ⚠️ 收到 " + sig + " pid=" + process.pid + "，即将退出");
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : sig === "SIGHUP" ? 1 : 21));
    });
  } catch {
    /* 该平台不支持这个信号 */
  }
}

process.on("exit", (code) => {
  // 注意：exit 回调里只能做同步操作
  console.error("[vision-shim] ⏹ 退出 code=" + code + " pid=" + process.pid);
});

process.on("beforeExit", (code) => {
  console.error("[vision-shim] ⏸ 事件循环空了 code=" + code + " pid=" + process.pid);
});

/*
 * LICENSE-NOTICE
 *
 * 本文件为原始实现（轮换层），未移植第三方代码。
 * 依赖 AstrBot 自身的 provider 配置结构。
 *
 * MIT License — 同项目根目录 LICENSE。
 */

