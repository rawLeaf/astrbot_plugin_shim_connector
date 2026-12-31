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
import { dataFile } from "./_runtime-data.mjs";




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
const REJECT_LOG_FILE = dataFile("LLM_POOL_REJECT_LOG", "rejected-requests.jsonl");
const COST_FILE = dataFile("LLM_POOL_COST_FILE", "llm-pool-cost.json");
const REQUEST_LOG_FILE = dataFile("LLM_POOL_REQUEST_LOG", "llm_pool_requests.log");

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

// 2026-12-04：兜底模型名单 —— 收费模型（如 sf/step-5）少用，只在其他全部失败时才用
// 环境变量 LLM_POOL_DEPRIORITIZE 逗号分隔，如 "sf/step-5"
const DEPRIORITIZED = new Set(
  String(process.env.LLM_POOL_DEPRIORITIZE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const DEPRIORITY_FACTOR = 0.0001;  // 权重乘数，越小越不容易被随机选中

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
const HEALTH_FILE = dataFile("LLM_POOL_HEALTH_FILE", "llm-pool-health.json");

/** 2026-12-03：额度耗尽黑名单（持久化，跨天也不自动恢复，需手动清）。
 *  格式：{ "target_id": "2026-12-03", ... }
 *  只记录「每日额度耗尽」这种不可恢复的失败；普通超时/500 不进这里。
 */
const BLACKLIST_FILE = dataFile("LLM_POOL_BLACKLIST_FILE", "llm-pool-blacklist.json");

/** 读黑名单（id → 加入日期）。 */
function loadBlacklist() {
  try {
    const doc = JSON.parse(readFileSync(BLACKLIST_FILE, "utf8"));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return {};
    // 2026-12-03：按日期自动过期 —— 记录的是加入日期，跨天就失效
    // 理由：OpenRouter 免费额度按天重置，昨天用完今天应该自动恢复
    const today = localDayKey();
    const fresh = {};
    let expired = 0;
    for (const [id, day] of Object.entries(doc)) {
      if (typeof day === "string" && day === today) {
        fresh[id] = day;
      } else {
        expired += 1;
      }
    }
    if (expired > 0) {
      console.error("[llm-pool] 黑名单自动过期 " + expired + " 项（跨天重置）");
      try { writeFileSync(BLACKLIST_FILE, JSON.stringify(fresh, null, 2), "utf8"); } catch { /* ignore */ }
    }
    return fresh;
  } catch { /* 没有就空 */ }
  return {};
}

/** 写黑名单。 */
function saveBlacklist(map) {
  try {
    writeFileSync(BLACKLIST_FILE, JSON.stringify(map, null, 2), "utf8");
  } catch (e) {
    console.error("[llm-pool] 写黑名单失败: " + String(e));
  }
}

/* ── 2026-12-04 额度重置后抢跑（rush）─────────────────────────
 * 背景：howtofix 这类共享池 $300/天，所有非 VIP 用户抢。
 *       重置后不抢就没得用。
 * 做法：记录「哪些目标曾经额度耗尽过」（写 .llm-pool-ever-exhausted.json）。
 *       今天它们不在黑名单（= 额度过期恢复）→ 给 rush_score 抢跑。
 *       抢光后再被拉黑，自然退出。
 * ──────────────────────────────────────────────────────── */

const EVER_EXHAUSTED_FILE = dataFile("LLM_POOL_EVER_FILE", "llm-pool-ever-exhausted.json");

/** 读「曾额度耗尽」名单。 */
function loadEverExhausted() {
  try {
    const doc = JSON.parse(readFileSync(EVER_EXHAUSTED_FILE, "utf8"));
    if (doc && typeof doc === "object" && !Array.isArray(doc)) return doc;
  } catch { /* 没有就空 */ }
  return {};
}

/** 记录某目标额度耗尽（永久记录，不随日期清）。 */
function markEverExhausted(id) {
  try {
    const m = loadEverExhausted();
    const today = localDayKey();
    // 2026-12-05：每天更新日期，而不是只记第一次
    if (m[id] !== today) {
      m[id] = today;
      writeFileSync(EVER_EXHAUSTED_FILE, JSON.stringify(m, null, 2), "utf8");
    }
  } catch (e) {
    console.error("[llm-pool] 写 ever-exhausted 失败: " + String(e));
  }
}

/** 默认 shim_connector 配置文件路径（从 ASTRBOT_CONFIG 推导，不写死本机路径）。 */
function defaultShimConfigFile() {
  const ac = process.env.ASTRBOT_CONFIG || "";
  if (!ac) return "";
  // ASTRBOT_CONFIG = <data>/cmd_config.json；插件配置在 <data>/config/<插件名>_config.json
  return join(ac, "..", "config", "astrbot_plugin_shim_connector_config.json");
}

/** 抢跑配置（从 shim_connector 配置读）。 */
function loadRushConfig() {
  try {
    const f = process.env.ASTRBOT_SHIM_CONFIG || defaultShimConfigFile();
    if (!f) return { ids: [], score: 100, windowMin: 180 };
    const c = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    const lp = c.llm_pool || {};
    return {
      ids: Array.isArray(lp.rush_after_reset) ? lp.rush_after_reset.map(String) : [],
      score: Number(lp.rush_score ?? 100),
      windowMin: Number(lp.rush_window_min ?? 180),
    };
  } catch {
    return { ids: [], score: 100, windowMin: 180 };
  }
}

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

function loadTargets(idList = TARGET_IDS) {
  const savedHealth = loadHealth();
  const raw = readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
  const doc = JSON.parse(raw);
  const providers = doc.provider ?? [];
  const sources = doc.provider_sources ?? [];
  const bySource = new Map(sources.map((s) => [s.id, s]));

  // 2026-12-03：加载额度耗尽黑名单，命中则完全不进目标列表
  const _blacklist = loadBlacklist();
  const out = [];
  const skipped = [];

  // 2026-12-04：抢跑判定 —— 曾额度耗尽过的目标，今天恢复了就优先用
  const _rushCfg = loadRushConfig();
  const _everExhausted = loadEverExhausted();
  const _rushSet = new Set(
    _rushCfg.ids.length > 0
      ? _rushCfg.ids.filter((x) => _everExhausted[x])
      : Object.keys(_everExhausted)
  );
  if (_rushSet.size > 0) {
    console.error("[llm-pool] 抢跑模式: " + [..._rushSet].join(", ") + " 将优先调用（score=" + _rushCfg.score + "）");
  }

  for (const [idx, id] of idList.entries()) {
    // 2026-12-03：黑名单内的目标直接跳过，不进候选
    if (_blacklist[id]) {
      skipped.push({ id, why: "额度耗尽黑名单（" + _blacklist[id] + "）" });
      continue;
    }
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
      // 2026-12-05：支持多 key 轮询 —— 一个 key 没配额自动换下一个
      key: keys[0] || (() => {
        // 2026-12-02：本地 shim 的 provider_source 无 key，改从 shim_connector 配置取
        const _map = { workbuddy_shim: 'workbuddy', trae_shim: 'trae', vision_rotator: 'vision', spy_src: 'qoder' };
        const _n = _map[s.id];
        if (!_n) return '';
        try {
          const _f = process.env.ASTRBOT_SHIM_CONFIG || defaultShimConfigFile();
          if (!_f) return '';
          const _c = JSON.parse(readFileSync(_f, 'utf8').replace(/^\uFEFF/, ''));
          const _t = _c[_n] && _c[_n].token ? String(_c[_n].token) : '';
          if (_t) console.error('[llm-pool] ' + s.id + ' 使用 shim token');
          return _t;
        } catch (_e) { console.error('[llm-pool] 读 shim 配置失败: ' + _e); return ''; }
      })(),
      /** 该 source 的全部 key（轮询用）。 */
      keys: keys.slice(),
      /** 当前使用的 key 下标。 */
      keyIndex: 0,
      /** 该目标走的协议："openai" | "anthropic"（2026-11-21）。 */
      proto: protoOf(id),
      cooldownUntil: 0,
      okCount: 0,
      failCount: 0,
      /** 原始优先级（配置里的顺序）。 */
      baseRank: idx,
      /** 健康分，从持久化文件恢复。 */
      score: _rushSet.has(id)
        ? _rushCfg.score   // 抢跑：曾耗尽今天恢复了，给高分抢先调用
        : clampScore(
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

const SELF_LEARNING_TARGET_IDS = [
  "workbuddy_shim/deepseek-v4.1-flash",
  "dots/dots3-note-prev",
  "zhipu_flash",
];
const targets = loadTargets();
const selfLearningTargets = loadTargets(SELF_LEARNING_TARGET_IDS);
console.error(
  "[llm-pool] 自我学习专用池目标 " + selfLearningTargets.length + " 个:",
  selfLearningTargets.map((t) => t.id).join(", "),
);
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
  return 20000;  // 2026-12-08: 45s→20s（用户拍板；45s 让 intern_ds_flash 每次失败卡满超时，7×45=315s 太慢）
})();
// 2026-12-27：howtofix 延迟 12-27s，单次超时放宽到 45s（其余保持 20s）
function _timeoutFor(t) {
  return String((t && t.id) || "").startsWith("howtofix/") ? Math.max(REQUEST_TIMEOUT_MS, 45000) : REQUEST_TIMEOUT_MS;
}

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
// ── 私有适配层（不进 GitHub 仓库）──────────────────────
//
// 部分输入净化 / 输出后处理规则属于本机部署的私有适配，
// 放在 _private-adapters.mjs 里（已被 .gitignore 忽略）。
//
// 没有 _private-adapters.mjs 时全部降级为「不做处理」，
// 桥接功能本身不受影响。
let PRIV = null;
try {
  PRIV = await import("./_private-adapters.mjs");
  console.error("[llm-pool] 私有适配层已加载");
} catch {
  console.error("[llm-pool] 无私有适配层（纯桥接模式）");
}

/** 安全调用私有适配；没有就返回原值。 */
const priv = (name, ...args) => {
  const fn = PRIV?.[name];
  return typeof fn === "function" ? fn(...args) : args[0];
};

/* ── Anthropic Messages 协议转换（2026-12-03 补实现）───────────
 *  之前只在这里调用，但函数从来没写过，导致配了 proto=anthropic 的目标
 *  每次都是 ReferenceError 秒失败（Sage-A1.5 / Sage-S2.1 / intern-s2 / Agents-A1）。
 *  核心 4 件事：
 *   1. system 提到顶层（放进 messages 会 400）
 *   2. 相邻同 role 合并（Anthropic 要求 user/assistant 严格交替）
 *   3. tools 去掉 type/function 包装，parameters → input_schema
 *   4. 响应的 thinking block 丢弃（否则思考过程会被当正文）
 * ──────────────────────────────────────────────────────── */

/** OpenAI messages → Anthropic { system, messages }。 */
function toAnthropicMessages(msgs) {
  const sysParts = [];
  const out = [];
  for (const m of Array.isArray(msgs) ? msgs : []) {
    const role = String(m?.role ?? "user");
    const raw = m?.content;
    // tool 结果统一转成 user 的 tool_result 块
    if (role === "tool") {
      out.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: String(m?.tool_call_id ?? ""),
          content: typeof raw === "string" ? raw : JSON.stringify(raw ?? ""),
        }],
      });
      continue;
    }
    const blocks = [];
    if (typeof raw === "string") {
      if (raw !== "") blocks.push({ type: "text", text: raw });
    } else if (Array.isArray(raw)) {
      for (const part of raw) {
        if (!part || typeof part !== "object") continue;
        const pt = String(part.type ?? "");
        if (pt === "text") {
          const tx = String(part.text ?? "");
          if (tx !== "") blocks.push({ type: "text", text: tx });
        } else if (pt === "image_url") {
          // OpenAI: { image_url: { url } } ；data URL 要拆出 media_type + data
          const u = String(part.image_url?.url ?? "");
          const mm = u.match(/^data:([^;]+);base64,(.*)$/);
          if (mm) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: mm[1], data: mm[2] },
            });
          } else if (u) {
            blocks.push({ type: "image", source: { type: "url", url: u } });
          }
        } else if (pt === "image") {
          blocks.push(part);   // 已是 Anthropic 格式
        }
      }
    }
    if (role === "system" || role === "developer") {
      const t = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (t !== "") sysParts.push(t);
      continue;
    }
    if (blocks.length === 0) continue;
    // 相邻同 role 合并
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  }
  // tool_calls（assistant 发的）在 OpenAI 里在 message 上，这里简单透传为 text 提示
  return { system: sysParts.join("\n\n"), messages: out };
}

/** OpenAI tools → Anthropic tools。 */
function toAnthropicTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const out = [];
  for (const t of tools) {
    const fn = t?.function ?? t;
    if (!fn || !fn.name) continue;
    out.push({
      name: String(fn.name),
      description: String(fn.description ?? ""),
      input_schema: fn.parameters ?? { type: "object", properties: {} },
    });
  }
  return out.length > 0 ? out : null;
}

/** OpenAI tool_choice → Anthropic tool_choice。 */
function toAnthropicToolChoice(tc) {
  if (tc === null || tc === undefined) return null;
  if (tc === "auto") return { type: "auto" };
  if (tc === "none") return { type: "auto" };   // Anthropic 没有 none，退化为 auto
  if (tc === "required") return { type: "any" };
  if (typeof tc === "object" && tc.function?.name) {
    return { type: "tool", name: String(tc.function.name) };
  }
  return null;
}

/** Anthropic 响应 → OpenAI 响应。转换失败（只有 thinking）返回 null。 */
function fromAnthropicResponse(payload, model) {
  try {
    const blocks = Array.isArray(payload?.content) ? payload.content : [];
    let text = "";
    const toolCalls = [];
    for (const b of blocks) {
      const bt = String(b?.type ?? "");
      if (bt === "text") {
        text += String(b.text ?? "");
      } else if (bt === "tool_use") {
        toolCalls.push({
          id: String(b.id ?? ""),
          type: "function",
          function: {
            name: String(b.name ?? ""),
            arguments: JSON.stringify(b.input ?? {}),
          },
        });
      }
      // thinking 块直接忽略
    }
    if (text === "" && toolCalls.length === 0) return null;   // 只有思考 → 视为失败
    const msg = { role: "assistant", content: text };
    if (toolCalls.length > 0) msg.tool_calls = toolCalls;
    const u = payload?.usage ?? {};
    const stopMap = { end_turn: "stop", max_tokens: "length", tool_use: "tool_calls" };
    return {
      id: String(payload?.id ?? "chatcmpl-" + Date.now()),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: String(model ?? payload?.model ?? ""),
      choices: [{
        index: 0,
        message: msg,
        finish_reason: stopMap[String(payload?.stop_reason ?? "")] ?? "stop",
      }],
      usage: {
        prompt_tokens: Number(u.input_tokens ?? 0),
        completion_tokens: Number(u.output_tokens ?? 0),
        total_tokens: Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0),
      },
    };
  } catch {
    return null;
  }
}

/**
 * 2026-12-27：把 OpenAI 兼容的 SSE delta 流聚合成一个完整的 chat.completion 对象。
 * howtofix 渠道只接受 stream:true；非流式调用会返回 choices:[] 的空 SSE。
 * 旧解析只取第一个 data 帧，导致 content 永远为空。
 */
function aggregateOpenAiSse(text, model) {
  let content = "";
  let reasoning = "";
  let finish = null;
  let usage = null;
  let id = "";
  let created = 0;
  let got = false;
  const toolMap = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("data:")) continue;
    const rawJson = s.slice(5).trim();
    if (!rawJson || rawJson === "[DONE]") continue;
    let j;
    try { j = JSON.parse(rawJson); } catch { continue; }
    if (j && j.error) return null;
    if (j && j.usage) usage = j.usage;
    const ch = j && j.choices && j.choices[0];
    if (!ch) continue;
    got = true;
    id = id || j.id || "";
    created = created || j.created || 0;
    const d = ch.delta || {};
    if (typeof d.content === "string") content += d.content;
    if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const idx = typeof tc.index === "number" ? tc.index : toolMap.size;
        if (!toolMap.has(idx)) toolMap.set(idx, { id: "", type: "function", function: { name: "", arguments: "" } });
        const slot = toolMap.get(idx);
        if (tc.id) slot.id = tc.id;
        if (tc.type) slot.type = tc.type;
        const fn = tc.function || {};
        if (fn.name) slot.function.name += fn.name;
        if (fn.arguments) slot.function.arguments += fn.arguments;
      }
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  if (!got) return null;
  const msg = { role: "assistant", content: content || null };
  if (reasoning) msg.reasoning_content = reasoning;
  if (toolMap.size > 0) {
    msg.tool_calls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    if (!finish || finish === "stop") finish = "tool_calls";
  }
  const out = { id: id || ("chatcmpl-" + Date.now()), object: "chat.completion", created: created || Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: msg, finish_reason: finish || "stop" }] };
  if (usage) out.usage = usage;
  return out;
}

async function tryOne(t, bodyObj, signal) {
  // 净化不可见控制字符 + 卡片标记（私有适配层，没有就原样透传）
  const _cleanBody = { ...bodyObj, messages: priv("sanitizeMessages", bodyObj.messages) };
  // 2026-12-03：智能协议选择
  //   - 消息里含图片 → 必须走 OpenAI Chat（Agnes 等网关的 Anthropic 端点不支持图片）
  //   - 纯文本 → 走配置的协议（Anthropic 通常更快）
  const _hasImage = (() => {
    try {
      const msgs = _cleanBody.messages ?? [];
      for (const m of msgs) {
        const c = m?.content;
        if (Array.isArray(c)) {
          for (const part of c) {
            if (part && (part.type === "image_url" || part.type === "image")) return true;
          }
        }
      }
    } catch { /* ignore */ }
    return false;
  })();
  const _protoConfigured = t.proto === "anthropic" ? "anthropic" : "openai";
  const _protoActual = _hasImage ? "openai" : _protoConfigured;
  const useAnth = _protoActual === "anthropic";
  if (_hasImage && _protoConfigured === "anthropic") {
    console.error("[llm-pool] " + t.id + " 含图片 → 强制走 OpenAI 协议（配置为 anthropic）");
  }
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
    // 2026-12-27：howtofix 上游只认 stream:true（非流式返回空 choices 的 SSE）
    if (t.id.startsWith("howtofix/")) body.stream = true;
    // 2026-12-30：dots 官方接口默认带深度思考，20s 超时偏多；文档支持关闭
    if (t.id.startsWith("dots/")) {
      body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: false };
    }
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
    // 2026-12-03：识别「每日额度耗尽」（OpenRouter 免费模型按天限次）
    const _dailyQuota = /free-models-per-day|daily.?quota|quota.?reached|quota[_-]?exceeded|exceeded your current quota/i.test(text);
    return {
      ok: false,
      rateLimited: upstream.status === 429,
      dailyQuotaExhausted: _dailyQuota,
      status: upstream.status,
      detail: (useAnth ? "[anthropic] " : "") + text,
    };
  }

  const text = await upstream.text();
  let payload;
  // 2026-12-27：先把 OpenAI 风格的 delta 流聚合回完整 chat.completion（howtofix 强制 stream:true）
  if (t.id.startsWith("howtofix/") || /"delta"\s*:\s*\{/.test(text)) {
    const _agg = aggregateOpenAiSse(text, t.model);
    if (_agg !== null) payload = _agg;
  }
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

  if (payload === undefined && _sseText) {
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

function sendStreamResponse(res, out) {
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
  if (reqModel === "llm-pool-self-learning") {
    scoped = selfLearningTargets;
    console.error("[llm-pool] model-select: llm-pool-self-learning -> " + scoped.length + " targets");
  } else if (reqModel && reqModel !== SEL_PREFIX) {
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
  // 2026-12-07: 区分「调用方断开」与「真超时」——调用方断开不应算模型失败
  let _clientClosed = false;
  res.on("close", () => { _clientClosed = true; controller.abort(); });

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
    // 2026-12-04：支持 deprioritize —— 列入该名单的目标只在其他全部失败后才用（收费/兜底模型）
    order = scoped
      .map((t) => {
        const base = Math.pow(Math.max(1, t.score), 1);
        const mul = DEPRIORITIZED.has(t.id) ? DEPRIORITY_FACTOR : 1;
        return { t, k: base * mul * Math.random() };
      })
      .sort((a, b) => b.k - a.k)
      .map((x) => x.t);
    // 兜底模型强制排到末尾：前 N 个正常模型都失败后才会轮到
    if (DEPRIORITIZED.size > 0) {
      const normal = order.filter((t) => !DEPRIORITIZED.has(t.id));
      const backstop = order.filter((t) => DEPRIORITIZED.has(t.id));
      order = [...normal, ...backstop];
    }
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
      // 2026-12-05：全池冷却时不能直接失败 —— 否则一次连环超时就让机器人哑掉
      // 策略：如果这是最后一个还在冷却的目标，强制试一次（冷却只是软惩罚）
      const allCooling = order.length > 0 && order.every((x) => x.cooldownUntil > now);
      const isLast = order[order.length - 1] === t;
      if (!allCooling || !isLast) {
        failures.push(t.id + ": cooldown");
        continue;
      }
      console.error("[llm-pool] 全池冷却，强制重试最后目标: " + t.id);
      t.cooldownUntil = 0;
    }
    const t0 = Date.now();
    let r;
    try {
      r = await tryOne(t, bodyObj, AbortSignal.any([controller.signal, AbortSignal.timeout(_timeoutFor(t))]));
    } catch (error) {
      r = { ok: false, rateLimited: false, status: 0, detail: "transport: " + String(error) };
    }
    const ms = Date.now() - t0;

    // 2026-12-05：额度耗尽/限流时，如果这个 source 还有别的 key，先换 key 重试
    // 2026-12-27：遍历剩余 key，记住额度耗尽的 key（不再选它）；
    //             只要还有非额度耗尽的 key，就不把整个目标拉黑。
    if ((r.dailyQuotaExhausted || r.rateLimited) && Array.isArray(t.keys) && t.keys.length > 1) {
      if (!t.quotaKeys) t.quotaKeys = new Set();
      if (r.dailyQuotaExhausted) t.quotaKeys.add(t.keyIndex || 0);
      const startIdx = t.keyIndex || 0;
      let sawNonQuotaFailure = false;
      for (let step = 1; step < t.keys.length; step++) {
        const nextIdx = (startIdx + step) % t.keys.length;
        if (t.quotaKeys.has(nextIdx)) continue;
        t.keyIndex = nextIdx;
        t.key = t.keys[nextIdx];
        console.error(
          "[llm-pool] " + t.id + " key[" + startIdx + "] 不可用（" + (r.dailyQuotaExhausted ? "quota" : "ratelimit") + "），换 key[" + nextIdx + "]",
        );
        try {
          const r2 = await tryOne(t, bodyObj, AbortSignal.any([controller.signal, AbortSignal.timeout(_timeoutFor(t))]));
          r = r2;
          if (r2.ok) {
            console.error("[llm-pool] " + t.id + " 换 key[" + nextIdx + "] 后成功");
            break;
          }
          if (r2.dailyQuotaExhausted) {
            t.quotaKeys.add(nextIdx);
            console.error("[llm-pool] " + t.id + " 换 key[" + nextIdx + "] 额度耗尽，继续换");
            continue;
          }
          sawNonQuotaFailure = true;
          console.error("[llm-pool] " + t.id + " 换 key[" + nextIdx + "] 仍不可用");
        } catch (e) {
          sawNonQuotaFailure = true;
          console.error("[llm-pool] " + t.id + " 换 key 重试异常: " + e);
        }
      }
      // 只有所有 key 都额度耗尽才拉黑整个目标；有 key 只是限流则按限流处理
      if (r && r.dailyQuotaExhausted && (sawNonQuotaFailure || t.quotaKeys.size < t.keys.length)) {
        r = { ...r, dailyQuotaExhausted: false, rateLimited: true };
      }
      if (r && !r.ok) {
        const goodIdx = t.keys.findIndex((_, i) => !t.quotaKeys.has(i));
        if (goodIdx >= 0) { t.keyIndex = goodIdx; t.key = t.keys[goodIdx]; }
      }
    }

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
          const _cleaned = priv("stripThinkTags", _m.content);
          if (_cleaned !== _m.content) {
            console.error("[llm-pool] " + t.id + " 已剥离 think 标签 (" + _m.content.length + "→" + _cleaned.length + "字)");
            _m.content = _cleaned;
          }
          const _hasToolCalls = Array.isArray(_m.tool_calls) && _m.tool_calls.length > 0;
          if (!_m.content.trim() && !_hasToolCalls) {
            console.error("[llm-pool] " + t.id + " 剥离思考标签后正文为空，视为失败重试");
            r.ok = false;
            r.detail = "thought_only";
          } else if (priv("looksLikeRuleEcho", _m.content)) {
            console.error("[llm-pool] " + t.id + " 检测到规则复述，视为失败重试: " + _m.content.slice(0, 60));
            r.ok = false;
            r.detail = "rule_echo";
          } else if (priv("looksLikeThoughtLeak", _m.content)) {
            console.error("[llm-pool] " + t.id + " 检测到思考/草稿泄露，视为失败重试: " + _m.content.slice(0, 60));
            r.ok = false;
            r.detail = "thought_leak";
          }
          // 2026-12-03：伪工具调用检测 → 模型把 tool_call 写成文本，直接发出去会露馅
          // 形态：[Function call `send_meme`]: {"target": "angry"}
          //      <tool_call>...</tool_call>  /  [Tool call: xxx]  等变体
          const _fakeToolRe = /^\s*\[\s*(?:Function|Tool)\s+call[^\]]*\]|<tool_call>|<\s*\/\s*tool_call>|functions\.[a-zA-Z_]+\(\s*\{/i;
          if (r.ok && _fakeToolRe.test(_m.content)) {
            console.error(
              "[llm-pool] " + t.id + " 检测到伪工具调用文本，视为失败重试: " + _m.content.slice(0, 80)
            );
            r.ok = false;
            r.detail = "fake_tool_call";
          }
        }
      } catch { /* ignore */ }
      if (!r.ok) {
        if (AUTO_TUNE) {
          t.score = clampScore(t.score - FAIL_PENALTY);
          saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
        }
        failures.push(t.id + " " + String(r.detail || "rejected"));
        continue;
      }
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
          appendFileSync(REQUEST_LOG_FILE, _line + "\n", "utf8");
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

    // 2026-12-07: 调用方断开后的 AbortError，不是模型问题，不扣分、不冷却、不累加 streak
    // 只豁免「调用方断开」这一种；上游自身 abort（非 _clientClosed）仍按失败处理
    if (_clientClosed && /AbortError|aborted/i.test(String(r.detail || ""))) {
      failures.push(t.id + ": client_aborted（不扣分）");
      break;
    }

    t.failCount += 1;

    // 是否算"超时"：AbortError / TimeoutError / 状态码 0
    // （走到这里时 _clientClosed 必为 false，AbortError 只可能来自上游自身，应计分）
    const detail = String(r.detail || "");
    const isTimeout =
      r.status === 0 ||
      /AbortError|aborted|TimeoutError|TimedOut|ETIMEDOUT/i.test(detail);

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

    // 2026-12-03：每日额度耗尽 → 冷却到明天 + 分数打到最低（不再浪费调用）
    if (r.dailyQuotaExhausted) {
      // 2026-12-03：每日额度耗尽 → 写黑名单（持久化，不随跨天/重启恢复）
      t.cooldownUntil = (() => {
        const d = new Date();
        d.setHours(24, 5, 0, 0);
        return d.getTime();
      })();
      try {
        const _bl = loadBlacklist();
        _bl[t.id] = localDayKey();
        saveBlacklist(_bl);
        markEverExhausted(t.id);   // 2026-12-04：记录「曾耗尽」，明天恢复后优先抢
      } catch (_be) {
        console.error("[llm-pool] 写黑名单失败: " + _be);
      }
      if (AUTO_TUNE) {
        t.score = SCORE_MIN;
        saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
      }
      failures.push(t.id + " daily_quota_exhausted（已拉黑，不再调用）");
      console.error(
        "[llm-pool] ⛔ " + t.id + " 每日额度耗尽，已加入黑名单（" + localDayKey() + "），不再调用"
      );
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

  // 2026-12-05：最后兜底 —— 全失败（含内容审核拒绝 + 全池冷却）时，
  // 忽略冷却，用「从不被内容审核拒绝」的模型再试一轮。
  // 部分上游对敏感内容审核极严，howtofix/agnes/dots 从不拒。
  // 2026-12-05：最后兜底 —— 全失败（内容审核拒绝 + 全池冷却）时，
  // 忽略冷却，用「从不被内容审核拒绝」的模型再试一轮。
  // 部分上游对敏感内容审核极严，howtofix/agnes/dots 从不拒。
  const LAST_RESORT_PREFIXES = ["howtofix/", "agnes/", "dots/", "openrouter/"];
  const lastResort = scoped.filter((t) => LAST_RESORT_PREFIXES.some((p) => t.id.startsWith(p)));
  if (lastResort.length > 0 && !_clientClosed) {
    console.error("[llm-pool] 全失败兜底：忽略冷却，重试 " + lastResort.length + " 个宽松模型");
    for (const t of lastResort) {
      t.cooldownUntil = 0;
      const _t0 = Date.now();
      let _r;
      try {
        _r = await tryOne(t, bodyObj, AbortSignal.any([controller.signal, AbortSignal.timeout(_timeoutFor(t))]));
      } catch (e) {
        _r = { ok: false, rateLimited: false, status: 0, detail: "transport: " + String(e) };
      }
      if (_r.ok && _r.payload) {
        const _lm = _r.payload?.choices?.[0]?.message;
        if (_lm && typeof _lm.content === "string") {
          _lm.content = priv("stripThinkTags", _lm.content);
          const _hasTc = Array.isArray(_lm.tool_calls) && _lm.tool_calls.length > 0;
          if ((!_lm.content.trim() && !_hasTc) || priv("looksLikeRuleEcho", _lm.content) || priv("looksLikeThoughtLeak", _lm.content)) {
            console.error("[llm-pool] 兜底结果含思考/规则泄露，跳过: " + t.id);
            continue;
          }
        }
        console.error("[llm-pool] 兜底成功: " + t.id + " " + (Date.now() - _t0) + "ms");
        t.okCount += 1; t.failCount = 0; t.timeoutStreak = 0; t.cooldownUntil = 0;
        const _out = _r.payload;
        _out._llm_target = t.id;
        if (wantStream) { sendStreamResponse(res, _out); return; }
        sendJson(res, 200, _out);
        return;
      }
      console.error("[llm-pool] 兜底失败: " + t.id + " " + String(_r.detail || "").slice(0, 100));
    }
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
  // 2026-12-03：黑名单管理接口
  if (req.method === "GET" && (url === "/blacklist" || url === "/blacklist/")) {
    const _bl = loadBlacklist();
    sendJson(res, 200, { ok: true, blacklist: _bl, count: Object.keys(_bl).length });
    return;
  }

  if (req.method === "POST" && (url === "/blacklist/clear" || url === "/blacklist/clear/")) {
    saveBlacklist({});
    console.error("[llm-pool] 黑名单已清空");
    sendJson(res, 200, { ok: true, message: "黑名单已清空，重启 shim 生效" });
    return;
  }

  if (req.method === "POST" && (url === "/blacklist/remove" || url === "/blacklist/remove/")) {
  if (req.method === "POST" && (url === "/blacklist/remove" || url === "/blacklist/remove/")) {
    // 简化：从 query 取 id，避免 async 读 body
    const _u = new URL(req.url, "http://localhost");
    const _id = String(_u.searchParams.get("id") ?? "").trim();
    if (!_id) { sendError(res, 400, "missing id (use ?id=xxx)", "client"); return; }
    const _bl = loadBlacklist();
    if (_bl[_id]) { delete _bl[_id]; saveBlacklist(_bl); }
    console.error("[llm-pool] 黑名单已移除: " + _id);
    sendJson(res, 200, { ok: true, removed: _id, blacklist: _bl });
    return;
  }
  }


  if (!bearerOk(req)) {
    sendError(res, 401, "missing or invalid Authorization bearer", "unauthorized");
    return;
  }
  if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
    sendJson(res, 200, {
      object: "list",
      data: [{ id: "llm-pool-auto", object: "model", created: 0, owned_by: "llm-pool" }, { id: "llm-pool-self-learning", object: "model", created: 0, owned_by: "llm-pool" }],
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
 * 2026-12-05：每日 0:00 自动跨天刷新。
 * 问题：黑名单/健康分只在进程启动时读一次，shim 长跑不重启就"卡"在昨天。
 * 做法：每分钟检查本地日期，变了就重读配置 + 清过期黑名单 + 重置健康分。
 */
let _lastDay = localDayKey();
setInterval(() => {
  try {
    const today = localDayKey();
    if (today === _lastDay) return;
    const prev = _lastDay;
    _lastDay = today;
    console.error("[llm-pool] 跨天刷新 " + prev + " → " + today);
    // 1. 清过期黑名单（loadBlacklist 内部按日期判断）
    const bl = loadBlacklist();
    // 2. 重读 targets（会重新应用 rush 名单和健康分）
    const fresh = loadTargets();
    targets.length = 0;
    targets.push(...fresh);
    // 3. 健康分重置为初始值
    for (const t of targets) {
      t.score = clampScore(INITIAL_SCORE);
      t.timeoutStreak = 0;
      t.failCount = 0;
      t.okCount = 0;
      t.cooldownUntil = 0;
    }
    saveHealth(Object.fromEntries(targets.map((x) => [x.id, x.score])));
    console.error(
      "[llm-pool] 跨天刷新完成：目标 " + targets.length + " 个，" +
      "黑名单剩 " + Object.keys(bl).length + " 项"
    );
  } catch (e) {
    console.error("[llm-pool] 跨天刷新失败: " + String(e));
  }
}, 60 * 1000);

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
