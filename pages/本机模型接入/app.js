/* 本机模型接入 · 前端逻辑
 * 通过 AstrBot 的 plugin pages bridge（window.AstrBotPluginPage）调用后端 API。
 */
/* bridge 由 AstrBot 注入在 </body> 之前，而本脚本在它之前执行，
 * 所以不能顶层直接取 window.AstrBotPluginPage（此刻还是 undefined）。
 * 改成懒取：每次调用时读一次，并等待它就绪。 */
function getBridge() {
  return window.AstrBotPluginPage || null;
}

/** 等 bridge 就绪（最多等 8 秒）。 */
async function waitBridge(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const b = getBridge();
    if (b) {
      if (typeof b.ready === "function") {
        try { await b.ready(); } catch (e) { /* 忽略 ready 失败 */ }
      }
      return b;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

const REQ_TIMEOUT = 30000;

const state = {
  tab: "accounts",
  shim: "workbuddy",
  qoderRegion: "all",   // all | cn | global
  rotShim: "vision",
  rotCurrent: [],       // 当前参与轮换的 id 列表（顺序即优先级）
  rotAvailable: [],     // 全部候选
  rotStrategy: "priority",
  search: { rot: "", rotAvail: "" },
  costCache: null,
  rotDetail: null,
  costShim: "workbuddy",
  accounts: { cn: [], global: [] },
  accountShim: "workbuddy",   // workbuddy | trae
  activeRegion: "cn",
  models: [],
  selected: new Set(),
  loginPollTimer: null,
  loginId: "",
};

/* ---------- 工具 ---------- */

function q(sel) { return document.querySelector(sel); }
function qa(sel) { return [...document.querySelectorAll(sel)]; }

function withTimeout(promise, ms, msg) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(msg || "超时")), ms)),
  ]);
}

/** bridge 返回 {status:'ok', data} 或 {status:'error', message} */
function unwrap(result) {
  if (!result) return {};
  if (result.status === "error") throw new Error(result.message || "请求失败");
  return result.data ?? result;
}

async function apiGet(path, params = {}) {
  const bridge = await waitBridge();
  if (!bridge) throw new Error("没有检测到 AstrBot Pages bridge，请从 AstrBot WebUI 插件页进入");
  return unwrap(await withTimeout(bridge.apiGet(path, params), REQ_TIMEOUT, "请求超时"));
}

async function apiPost(path, body = {}, timeoutMs = REQ_TIMEOUT) {
  const bridge = await waitBridge();
  if (!bridge) throw new Error("没有检测到 AstrBot Pages bridge，请从 AstrBot WebUI 插件页进入");
  return unwrap(await withTimeout(bridge.apiPost(path, body), timeoutMs, "请求超时"));
}

function notice(msg, kind = "info", ms = 4000) {
  const el = q("#notice");
  el.textContent = msg;
  el.className = "notice " + kind;
  el.hidden = false;
  clearTimeout(notice._t);
  notice._t = setTimeout(() => { el.hidden = true; }, ms);
}

function fmtDays(ms) {
  if (ms === null || ms === undefined) return "?";
  if (ms <= 0) return "已过期";
  const d = ms / 86400000;
  if (d >= 1) return Math.floor(d) + " 天";
  return Math.floor(ms / 3600000) + " 小时";
}

/**
 * 格式化耗率显示。
 *
 * 三家上游的单位不同，不能混着显示：
 *   Qoder      price_factor  倍率        0.1 / 0.5 / 8
 *   Trae       rate          积分/次     0.06 / 1.83
 *   WorkBuddy  credits       倍率        x0.15 / x0.50
 *
 * 统一显示成「数字 + 单位」，用 shimName 区分。
 */
function fmtCost(cost, free, shimName) {
  if (free === true) return '<span class="free">免费</span>';
  if (cost === null || cost === undefined) return '<span class="unknown">?</span>';
  if (cost === 0) return '<span class="free">0</span>';

  const n = String(cost);
  // Trae 的 rate 是「积分/次」，其余是倍率
  const unit = shimName === "trae" ? " 积分/次" : "×";
  return '<span class="cost-val">' + n + unit + '</span>';
}

/**
 * 把模型 id 美化成可读名称。
 *
 * qoder-cn/qfmodel      -> Qoder 国内 · qfmodel
 * qoder/qfmodel         -> Qoder 国际 · qfmodel
 * deepseek-v4.1-flash   -> DeepSeek V4.1 Flash
 * hy4free               -> 混元 HY4 Free
 */
function prettyModelName(id, display) {
  if (!id) return "";
  const s = String(id);

  // ── 优先用上游给的真实名称（如 qoder 的 display: "Qwen3.8-Flash"）──
  if (display && String(display).trim() !== "" && display !== id) {
    const d = String(display).trim();
    // qoder 带区域前缀
    if (s.startsWith("qoder-cn/")) return "国内 · " + d;
    if (s.startsWith("qoder/")) return "国际 · " + d;
    return d;
  }

  // ── 没 display 时按 id 推断 ──
  // qoder 代号兜底（后端没给 display 时）
  if (s.startsWith("qoder-cn/") || s.startsWith("qoder/")) {
    const isCn = s.startsWith("qoder-cn/");
    const code = s.slice(isCn ? 9 : 6);
    const QODER_ALIAS = {
      "lmodel": "QoDuck（免费）",
      "qfmodel": "Qwen3.8-Flash",
      "dfmodel": "DeepSeek-Flash",
      "gfmodel": "GLM-5.3-Flash",
      "mmodel": "MiniMax-M3.1-Flash",
      "kmodel": "Kimi K2.8",
      "kmodel_latest": "Kimi K3.1",
      "qmodel_38max": "Qwen3.8-Max",
      "dmodel": "DeepSeek-V4-Pro",
      "gmodel": "GLM-5.3",
      "jmodel": "Step-5-Preview",
      "smodel": "Sonus（最强）",
      "cmodel": "Cantus",
      "auto": "自动选择",
      "ultimate": "Ultimate",
      "efficient": "Efficient",
      "qwork-auto": "标准档",
      "qwork-advanced": "进阶档",
      "qwork-ultimate": "旗舰档",
      "quest-auto": "Quest 自动",
      "quest-ultimate": "Quest 旗舰",
      "experts-auto": "专家 自动",
      "experts-ultimate": "专家 旗舰",
      "nap-auto": "NAP 自动",
      "performance": "性能档",
    };
    const name = QODER_ALIAS[code] || code;
    return (isCn ? "国内 · " : "国际 · ") + name;
  }

  // 混元 hy 系列
  const hy = /^hy(\d+)(free|std)?(-[a-z])?$/i.exec(s);
  if (hy) {
    const tier = (hy[2] || "").toLowerCase();
    let t = "";
    if (tier === "free") t = " Free";
    else if (tier === "std") t = " Std";
    const suf = hy[3] ? hy[3].toUpperCase() : "";
    return "混元 HY" + hy[1] + t + suf;
  }

  // 品牌词
  const BRANDS = {
    "deepseek": "DeepSeek",
    "glm": "GLM",
    "kimi": "Kimi",
    "minimax": "MiniMax",
    "mimo": "MiMo",
    "gpt": "GPT",
    "gemini": "Gemini",
    "grok": "Grok",
    "claude": "Claude",
    "qwen": "Qwen",
    "doubao": "Doubao",
    "seed": "Seed",
    "step": "Step",
    "space-bunny": "Space Bunny",
    "codewise-jump": "CodeWise Jump"
  };

  // 按 "-" 分段处理
  const segs = s.split("-");
  const out = segs.map((seg, i) => {
    const low = seg.toLowerCase();
    // 整段命中品牌词
    if (BRANDS[low]) return BRANDS[low];
    // 纯数字/版本号
    if (/^\d+(\.\d+)*$/.test(seg)) return seg;
    // 首字母大写
    if (/^[A-Z]/.test(seg)) return seg;
    return seg.charAt(0).toUpperCase() + seg.slice(1);
  });

  // 品牌词和后续内容之间加空格，其余用空格连接
  return out.join(" ");
}

function fmtLatency(ms) {
  if (ms === null || ms === undefined) return '<span class="unknown">-</span>';
  return ms + "ms";
}

/* ---------- 搜索 ---------- */

/** 取某个搜索框的当前值（小写）。 */
function searchTerm(key) {
  const el = q("#" + key + "Search");
  return el ? String(el.value || "").trim().toLowerCase() : "";
}

/**
 * 判断一项是否匹配搜索词。
 * 任意一个字段包含关键词就算命中（大小写不敏感）。
 */
function matchesSearch(term, ...fields) {
  if (!term) return true;
  for (const f of fields) {
    if (f === null || f === undefined) continue;
    if (String(f).toLowerCase().includes(term)) return true;
  }
  return false;
}

/** 绑定搜索框：输入即重渲染（防抖 120ms）。 */
function bindSearch(key, rerender) {
  const el = q("#" + key + "Search");
  if (!el) return;
  let timer = null;
  el.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.search[key] = el.value.trim().toLowerCase();
      rerender();
    }, 120);
  });
  // ESC 清空
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      el.value = "";
      state.search[key] = "";
      rerender();
    }
  });
}

/**
 * 通用「等 shim 启动」包装。
 *
 * 只对「未在运行 / 端口空闲」重试，最多 20 秒；
 * 其他错误立即抛出，避免把真故障也吞掉。
 */
/**
 * 等目标 shim 起来再继续。
 *
 * 2026-11-13：AstrBot 重载插件时 initialize() 串行启动 5 个 shim，
 * llm_pool 永远最后一个（约 7 秒）。这期间 /status 返回 200 但 running=false，
 * 不能只看 HTTP 状态，要看 shims[].running。
 *
 * 最多等 20 秒，期间界面显示倒计时。超时后不再等，让后续逻辑正常报错。
 */
async function withStartupRetry(targetName, onWaiting) {
  const MAX_WAIT_MS = 20000;
  const RETRY_MS = 1500;
  const startedAt = Date.now();

  while (true) {
    let allUp = true;
    try {
      const s = await apiGet("status");
      const shims = s.shims || [];
      const t = shims.find(x => x.name === targetName);
      if (t && !t.running) allUp = false;
      // 没有目标信息时，只要有任何 shim 没起来就先等
      if (!t && shims.some(x => x.enabled && !x.running)) allUp = false;
    } catch (e) { allUp = false; }

    if (allUp) {
      if (Date.now() - startedAt > 0) {
        notice(targetName + " 已启动，数据加载完成", "ok", 2500);
      }
      return;
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed + RETRY_MS > MAX_WAIT_MS) return;   // 超时，交给正常报错
    if (onWaiting) onWaiting(Math.round(elapsed / 1000));
    await new Promise(res => setTimeout(res, RETRY_MS));
  }
}

/* ---------- 账号池 ---------- */

async function loadAccounts(force = false) {
  const list = q("#accountList");
  const shim = state.accountShim || "workbuddy";

  // 预热：等目标 shim 起来
  try {
    await withStartupRetry(
      shim,
      (sec) => { if (list) list.innerHTML = '<div class="empty">shim 正在启动，等待中…（' + sec + ' 秒）</div>'; }
    );
  } catch (e) { /* 真故障交给下面的正常报错 */ }

  try {
    const refresh = force ? "1" : "0";

    if (shim === "trae") {
      // Trae 只有 cn 单区
      const r = await apiGet("accounts", { shim, region: "cn", refresh }).catch(() => ({ accounts: [] }));
      state.accounts.cn = r.accounts || [];
      state.accounts.global = [];
    } else if (shim === "qoder") {
      // Qoder 两区：qoder-cn / qoder
      const [cn, intl] = await Promise.all([
        apiGet("accounts", { shim, region: "qoder-cn", refresh }).catch(() => ({ accounts: [] })),
        apiGet("accounts", { shim, region: "qoder", refresh }).catch(() => ({ accounts: [] })),
      ]);
      state.accounts.cn = cn.accounts || [];
      state.accounts.global = intl.accounts || [];
    } else {
      const [cn, global] = await Promise.all([
        apiGet("accounts", { shim, region: "cn", refresh }).catch(() => ({ accounts: [] })),
        apiGet("accounts", { shim, region: "global", refresh }).catch(() => ({ accounts: [] })),
      ]);
      state.accounts.cn = cn.accounts || [];
      state.accounts.global = global.accounts || [];
    }

    // 耗费（只有 workbuddy 有 per-account 统计）
    try {
      const cost = await apiGet("cost", { name: shim });
      state.costByAccount = {};
      for (const x of (cost.byAccount || [])) {
        state.costByAccount[x.accountId] = x;
      }
      state.costSummary = cost;
    } catch (e) { state.costByAccount = {}; }

    renderAccounts();

    try {
      const cur = await apiGet("accounts/current", { shim });
      state.current = cur;
      renderAccounts();
    } catch (e) { /* 忽略 */ }
  } catch (e) {
    list.innerHTML = '<div class="empty">加载失败：' + e.message + '</div>';
  }
}

function renderAccounts() {
  const list = q("#accountList");
  const region = state.activeRegion;
  const all = (state.accounts[region] || []).map(a => ({ ...a, region }));

  // 更新分区计数
  q("#countCn").textContent = (state.accounts.cn || []).length;
  q("#countGlobal").textContent = (state.accounts.global || []).length;
  qa(".region-tab").forEach(t => {
    t.classList.toggle("active", t.dataset.region === region);
  });

  if (all.length === 0) {
    if (state.accountShim === "trae") {
      list.innerHTML = '<div class="empty">'
        + 'Trae 账号池还是空的。'
        + '<br>点右上角「检测本地账号」，会扫 dsh-home 的 .trae-auth.cn.json 和 Trae 桌面端登录态。</div>';
    } else {
      list.innerHTML = '<div class="empty">'
        + (region === "global" ? "国际版还没有账号。" : "国内版还没有账号。")
        + '<br>点右上角「检测本地账号」或「扫码添加」。</div>';
    }
    return;
  }

  const curId = state.current?.current?.accountId || "";
  // Qoder 的区叫 qoder-cn / qoder，页面上仍用 cn / global 两栏
  const regionParam = state.accountShim === "qoder"
    ? (region === "global" ? "qoder" : "qoder-cn")
    : region;
  const cooling = new Map((state.current?.cooling || []).map(c => [c.accountId, c]));

  list.innerHTML = all.map(a => {
    const isCur = a.accountId === curId;
    const cool = cooling.get(a.accountId);
    const initial = (a.nickname || a.accountId || "?").slice(0, 1).toUpperCase();

    const cls = ["account-card"];
    if (isCur) cls.push("current");
    if (cool) cls.push("cooling");

    let statusBadge = "";
    if (cool) statusBadge = '<span class="badge warn">冷却 ' + cool.remainMin + ' 分钟</span>';
    else if (a.expired) statusBadge = '<span class="badge err">已过期</span>';
    else if (isCur) statusBadge = '<span class="badge ok">当前使用</span>';
    else statusBadge = '<span class="badge info">可用</span>';

    // 右侧数字：WorkBuddy 显示积分，Trae 显示剩余有效期
    let creditHtml;
    if (state.accountShim === "trae") {
      const days = a.remainingMs != null ? Math.round(a.remainingMs / 86400000) : null;
      const level = days == null ? "ok" : (days < 3 ? "zero" : (days < 10 ? "low" : "ok"));
      creditHtml = `<div class="num ${level}">${days == null ? "—" : days + "天"}</div>`;
    } else {
      const credit = a.credit;
      if (credit === null || credit === undefined) {
        creditHtml = `<div class="num ok">—</div>`;
      } else {
        const level = credit === 0 ? "zero" : (credit < 100 ? "low" : "ok");
        creditHtml = `<div class="num ${level}">${credit.toLocaleString("zh-CN")}</div>`;
      }
    }

    // 本会话已用
    const used = (state.costByAccount || {})[a.accountId];
    const usedStr = used && used.credit > 0
      ? `本会话已用 ${used.credit.toFixed(2)} credit`
      : "";

    return `
      <div class="${cls.join(" ")}">
        <div class="account-avatar">${initial}</div>
        <div class="account-body">
          <div class="account-name">
            ${a.nickname || "(无昵称)"}
            ${statusBadge}
          </div>
          <div class="account-sub">
            ${a.accountId.slice(0, 16)} · 有效期 ${fmtDays(a.remainingMs)}
          </div>
          ${usedStr ? '<div class="account-usage">' + usedStr + '</div>' : ""}
        </div>
        <div class="account-credit">${creditHtml}</div>
        <div class="account-actions">
          ${isCur ? "" : `<button class="btn" data-switch="${a.accountId}" data-region="${regionParam}">切换</button>`}
          <button class="btn" data-test="${a.accountId}" data-region="${regionParam}">测试</button>
          <button class="btn danger" data-del="${a.accountId}" data-region="${regionParam}">删除</button>
        </div>
      </div>
    `;
  }).join("");

  // 绑定按钮
  qa("[data-switch]").forEach(btn => {
    btn.onclick = async () => {
      try {
        await apiPost("accounts/switch", {
          shim: state.accountShim,
          accountId: btn.dataset.switch,
          region: btn.dataset.region,
        });
        notice("已切换账号", "ok");
        await loadAccounts();
      } catch (e) { notice("切换失败：" + e.message, "err"); }
    };
  });
  qa("[data-test]").forEach(btn => {
    btn.onclick = () => testAccount(btn.dataset.test, btn.dataset.region, btn);
  });
  qa("[data-del]").forEach(btn => {
    btn.onclick = async () => {
      if (!confirm("确定删除这个账号？")) return;
      try {
        await apiPost("accounts/delete", {
          shim: state.accountShim,
          accountId: btn.dataset.del,
          region: btn.dataset.region,
        });
        notice("已删除", "ok");
        await loadAccounts();
      } catch (e) { notice("删除失败：" + e.message, "err"); }
    };
  });
}

/* ---------- 账号测试 ---------- */

async function testAccount(accountId, region, btn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "测试中…";

  try {
    const r = await apiPost("accounts/test", {
      shim: state.accountShim, accountId, region,
    });
    if (r.ok) {
      const parts = [];
      if (r.latencyMs) parts.push(r.latencyMs + "ms");
      if (r.credit !== undefined && r.credit !== null) parts.push("积分 " + r.credit);
      if (r.model) parts.push(r.model);
      notice(`测试通过 · ${parts.join(" · ")}`, "ok", 5000);
      // 刷新余额
      await loadAccounts();
    } else {
      notice("测试失败：" + (r.message || r.error || "未知错误"), "err", 8000);
    }
  } catch (e) {
    notice("测试失败：" + e.message, "err", 8000);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ---------- 检测与导入 ---------- */

/** 一键启动所有配置启用的 shim（2026-11-20）。
 *
 * 用户要求「设置也需要给一个启动 shim 的按钮」。
 * 场景：装完插件没重启 AstrBot，或手动停了某些 shim，想一次全拉起来。
 */
async function startAllShims() {
  const btn = q("#startAllShims");
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "启动中…"; }

  try {
    const r = await apiPost("start-all", {});
    if (r.ok) {
      const bits = [];
      if (r.started?.length) bits.push("启动 " + r.started.length + " 个");
      if (r.reused?.length) bits.push("复用 " + r.reused.length + " 个");
      if (r.failed?.length) bits.push("失败 " + r.failed.length + " 个");
      const msg = bits.length ? bits.join("，") : "没有需要启动的 shim";
      notice(msg + (r.failed?.length ? "：" + r.failed.join(", ") : ""), r.failed?.length ? "warn" : "ok", 6000);
      // 刷新状态
      await loadAccounts();
    } else {
      notice("启动失败：" + (r.message || "未知错误"), "err", 8000);
    }
  } catch (e) {
    notice("启动失败：" + e.message, "err", 8000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/** 检测本机 Node.js（2026-11-19 新增）。
 *
 * 用户问「不能检测电脑上 node 吗」—— 检测逻辑本来就有，
 * 但结果只在日志里，用户看不到。这里做成按钮，直接显示：
 * 找到了哪个路径、版本号多少、没找到时找过哪些地方。
 */
async function checkNode() {
  const btn = q("#checkNode");
  const out = q("#nodeStatus");
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "检测中…"; }
  if (out) { out.hidden = false; out.innerHTML = "检测中…"; }

  try {
    const r = await apiGet("node/check");
    if (r.found) {
      const ver = r.version && r.version.startsWith("v") ? r.version : "(版本未知)";
      const rows = (r.searched || [])
        .map(x => `<div style="font-size:12px;color:var(--dim)">${x.exists ? "✅" : "❌"} ${x.source}：<code>${x.path}</code></div>`)
        .join("");
      out.innerHTML =
        `<span style="color:var(--ok)">✓ 找到 Node.js ${ver}</span>` +
        `<br><code style="font-size:12px">${r.path}</code>` +
        (rows ? "<br>" + rows : "");
      notice(`Node.js ${ver} 可用`, "ok", 4000);
    } else {
      const rows = (r.searched || [])
        .map(x => `<div style="font-size:12px;color:var(--dim)">❌ ${x.source}：<code>${x.path}</code></div>`)
        .join("");
      out.innerHTML =
        '<span style="color:var(--err)">✗ 没找到 Node.js</span>'
        + '<br><span style="font-size:13px">' + (r.hint || "") + "</span>"
        + (rows ? "<br><br>" + rows : "");
      notice("没找到 Node.js，点开看详情", "err", 8000);
    }
  } catch (e) {
    if (out) out.innerHTML = '<span style="color:var(--err)">检测失败：' + e.message + "</span>";
    notice("检测失败：" + e.message, "err", 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

async function openScanModal() {
  q("#scanModal").hidden = false;
  q("#scanStatus").textContent = "扫描中…";
  q("#scanList").innerHTML = "";
  q("#manualPath").value = "";

  try {
    const r = await apiGet("accounts/scan", { shim: state.accountShim });
    const candidates = r.candidates || [];
    renderScanList(candidates);
  } catch (e) {
    q("#scanStatus").innerHTML =
      '<span style="color:var(--err)">扫描失败：' + e.message + '</span>'
      + '<br><span style="color:var(--dim);font-size:12px">'
      + '如果提示「未找到该路由」，说明插件版本较旧，请重载插件或重启 AstrBot。</span>';
  }
}

function renderScanList(candidates) {
  const found = candidates.filter(c => c.exists && c.accountCount > 0);
  const existsEmpty = candidates.filter(c => c.exists && c.accountCount === 0);
  const missing = candidates.filter(c => !c.exists);

  const totalAcc = found.reduce((s, c) => s + c.accountCount, 0);
  q("#scanStatus").innerHTML = found.length > 0
    ? `<span style="color:var(--ok)">✓ 找到 ${found.length} 个位置，共 ${totalAcc} 个账号</span>`
    : '<span style="color:var(--warn)">自动扫描没有找到账号。'
      + '先确认对应客户端（WorkBuddy / Trae / Qoder）已登录，'
      + '再展开下面的「手动指定文件夹」看看怎么找。</span>';

  const parts = [];

  if (found.length > 0) {
    parts.push('<div class="scan-item found" style="border:none;background:transparent;padding:0;margin-bottom:4px">'
      + '<strong style="color:var(--ok)">✅ 可以导入</strong></div>');
    for (const c of found) {
      const regions = Object.entries(c.regions || {})
        .map(([k, v]) => k + " " + v + " 个").join("、");
      parts.push(`
        <div class="scan-item found">
          <div class="scan-path">${c.path}</div>
          <div class="scan-why">来源：${c.why}</div>
          <div class="scan-meta">
            <span class="badge ok">${c.accountCount} 个账号</span>
            <span class="badge info">${regions}</span>
            <button class="btn primary" data-import="${c.path}">导入这里</button>
          </div>
        </div>
      `);
    }
  }

  if (existsEmpty.length > 0) {
    parts.push('<div class="scan-item" style="border:none;background:transparent;padding:0;margin:10px 0 4px">'
      + '<strong style="color:var(--dim)">存在但没有账号</strong></div>');
    for (const c of existsEmpty) {
      parts.push(`
        <div class="scan-item empty-item">
          <div class="scan-path">${c.path}</div>
          <div class="scan-why">${c.why}</div>
        </div>
      `);
    }
  }

  if (missing.length > 0) {
    parts.push(`<details style="margin-top:10px"><summary style="cursor:pointer;color:var(--dim);font-size:12px">
      查看已扫描但不存在的位置（${missing.length} 个）</summary><div style="margin-top:6px">`);
    for (const c of missing) {
      parts.push(`<div class="scan-item empty-item" style="margin-bottom:4px">
        <div class="scan-path">${c.path}</div>
        <div class="scan-why">${c.why}</div>
      </div>`);
    }
    parts.push('</div></details>');
  }

  q("#scanList").innerHTML = parts.join("");

  // 绑定导入按钮
  qa("[data-import]").forEach(btn => {
    btn.onclick = () => doImport(btn.dataset.import, btn);
  });
}

/**
 * 从结果里抽出「新增 / 跳过 / 覆盖 / 失败」四个数。
 *
 * 2026-11-19 修复：后端三种 source 返回结构不一样：
 *   source=all     → { total: {imported, skipped}, dshVault:{...}, desktop:{...} }
 *   source=desktop → { desktop: { imported, skipped, details } }   ← 没有 total
 *   source=dsh     → { dshVault: { imported, skipped, details } }  ← 没有 total
 * 原来前端只读 r.total，后两种永远是 undefined，界面显示「新增 0 个」，
 * 用户以为导入失败。
 */
function summarizeImport(r) {
  const parts = [r.total, r.desktop, r.dshVault].filter(Boolean);
  if (parts.length === 0) return { imported: 0, skipped: 0, overwrite: 0, errors: 0 };
  const sum = { imported: 0, skipped: 0, overwrite: 0, errors: 0 };
  for (const p of parts) {
    sum.imported += Number(p.imported || 0);
    sum.skipped += Number(p.skipped || 0);
    sum.overwrite += Number(p.overwrite || 0);
    sum.errors += (Array.isArray(p.errors) ? p.errors.length : 0);
  }
  return sum;
}

async function doImport(vaultPath, btn) {
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "导入中…"; }
  try {
    const body = { shim: state.accountShim };
    if (vaultPath) body.path = vaultPath;
    const r = await apiPost("accounts/import", body);

    const s = summarizeImport(r);

    // 导入 0 个时，把后端给的原因也显示出来，别让用户猜
    if (s.imported === 0 && s.overwrite === 0) {
      const detail = [];
      for (const p of [r.total, r.desktop, r.dshVault].filter(Boolean)) {
        for (const d of (p.details || [])) {
          if (d.action === "skip" && d.reason) detail.push(d.reason);
        }
        for (const e of (p.errors || [])) detail.push(String(e));
      }
      const why = detail.length ? detail.slice(0, 2).join("；") : "没找到可导入的账号";
      notice("没有新增账号：" + why, "warn", 8000);
    } else {
      const bits = [`新增 ${s.imported} 个`];
      if (s.overwrite) bits.push(`更新 ${s.overwrite} 个`);
      if (s.skipped) bits.push(`跳过 ${s.skipped} 个`);
      if (s.errors) bits.push(`失败 ${s.errors} 个`);
      notice("导入完成：" + bits.join("，"), "ok", 6000);
    }

    await loadAccounts();
    // 重新扫描以更新状态
    if (!q("#scanModal").hidden) {
      const sc = await apiGet("accounts/scan", { shim: state.accountShim });
      renderScanList(sc.candidates || []);
    }
  } catch (e) {
    notice("导入失败：" + e.message, "err", 8000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

async function importManualPath() {
  const p = q("#manualPath").value.trim();
  if (!p) { notice("请填写路径", "err"); return; }
  await doImport(p, q("#importManual"));
}

/* ---------- 扫码登录 ---------- */

async function startLogin() {
  q("#loginModal").hidden = false;
  q("#qrPlaceholder").hidden = false;
  q("#qrPlaceholder").textContent = "正在生成…";
  setLoginStatus("等待扫码…", "");

  try {
    const r = await apiPost("login/start", { region: "cn" });
    if (r.error) throw new Error(r.error);
    state.loginId = r.loginId;

    // 不再用第三方生成二维码 —— 直接把官方链接给用户自己打开。
    //
    // 之前是把登录 URL 发给第三方二维码生成服务来画图，
    // 虽然 state 一次性且 10 分钟过期，但没必要外传。
    // 改成：显示官方链接 + 一个「打开授权页」按钮，让浏览器直达。
    q("#qrPlaceholder").hidden = true;
    const openBtn = q("#openAuthPage");
    if (openBtn) {
      openBtn.hidden = false;
      openBtn.onclick = () => {
        if (r.verificationUri) window.open(r.verificationUri, "_blank", "noopener");
      };
    }
    pollLogin();
  } catch (e) {
    setLoginStatus("发起失败：" + e.message, "err");
  }
}

function setLoginStatus(msg, cls) {
  const el = q("#loginStatus");
  el.textContent = msg;
  el.className = "login-status " + (cls || "");
}

function pollLogin() {
  clearInterval(state.loginPollTimer);
  state.loginPollTimer = setInterval(async () => {
    if (!state.loginId) return;
    try {
      const r = await apiGet("login/poll", { loginId: state.loginId });
      if (r.done) {
        clearInterval(state.loginPollTimer);
        if (r.account) {
          setLoginStatus("登录成功：" + (r.account.nickname || r.account.accountId), "ok");
          await loadAccounts();
          setTimeout(closeLogin, 1200);
        } else {
          setLoginStatus("登录失败：" + (r.error || "未知"), "err");
        }
      }
    } catch (e) { /* 忽略单次失败 */ }
  }, 2000);
}

function closeLogin() {
  clearInterval(state.loginPollTimer);
  state.loginId = "";
  q("#loginModal").hidden = true;
}

/* ---------- 模型名册 ---------- */

async function loadModels() {
  const list = q("#modelList");
  list.innerHTML = '<div class="empty">加载中…</div>';
  // 预热：等所有 shim 起来再拉数据（AstrBot 重载时 llm_pool 最后启动）
  try {
    await withStartupRetry(
      state.shim,
      (sec) => { if (list) list.innerHTML = '<div class="empty">shim 正在启动，等待中…（' + sec + ' 秒）</div>'; }
    );
  } catch (e) { /* 真故障交给下面的正常报错 */ }

  try {
    const r = await apiGet("catalog", { name: state.shim });
    const entry = (r.catalog || {})[state.shim];
    if (!entry || entry.error) {
      list.innerHTML = '<div class="empty">' + (entry?.error || "该 shim 未运行") + '</div>';
      return;
    }
    let models = entry.models || [];

    // qoder 的模型分国内/国际（qoder-cn/xxx 和 qoder/xxx），按选择过滤
    if (state.shim === "qoder" && state.qoderRegion !== "all") {
      const prefix = state.qoderRegion === "cn" ? "qoder-cn/" : "qoder/";
      models = models.filter(m => String(m.id).startsWith(prefix));
    }

    state.models = models;
    state.selected = new Set(models.filter(m => m.selected).map(m => m.id));
    renderModels();
  } catch (e) {
    list.innerHTML = '<div class="empty">加载失败：' + e.message + '</div>';
  }
}

/** 回源刷新官方名册（WorkBuddy 绕过 10 分钟缓存），同步 provider 后再重载页面列表。 */
async function refreshOfficialModels() {
  const btn = q("#reloadModels");
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "同步中…"; }
  try {
    const r = await apiPost("refresh-models", { name: state.shim }, 120000);
    if (r && r.ok === false) throw new Error(r.message || "同步失败");
    await loadModels();
    notice(`官方名册已刷新：${r?.total ?? 0} 个模型（免费 ${r?.free ?? 0}）`, "ok", 3000);
  } catch (e) {
    notice("刷新官方名册失败：" + e.message, "err");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

function renderModels() {
  const list = q("#modelList");

  // qoder 显示区域切换
  const regionBar = q("#qoderRegionBar");
  if (regionBar) {
    regionBar.hidden = state.shim !== "qoder";
    if (state.shim === "qoder") {
      qa("[data-qregion]").forEach(b => {
        b.classList.toggle("active", b.dataset.qregion === state.qoderRegion);
      });
    }
  }
  if (state.models.length === 0) {
    list.innerHTML = '<div class="empty">没有模型</div>';
    return;
  }
  list.innerHTML = state.models.map(m => {
    const sel = state.selected.has(m.id);
    return `
      <label class="model-row ${sel ? "selected" : ""}">
        <input type="checkbox" data-model="${m.id}" ${sel ? "checked" : ""} />
        <span class="model-name-wrap">
          <span class="model-pretty">
            ${prettyModelName(m.id, m.display)}
            ${m.free ? '<span class="free-badge">Free</span>' : ""}
          </span>
          <span class="model-id">${m.id}</span>
          ${m.note ? '<span class="model-note"> · ' + m.note + '</span>' : ""}
        </span>
        <span class="model-cost">
          ${m.discounted && m.originalCost
            ? '<span class="cost-orig">' + m.originalCost + '×</span> <span class="free">0×</span>'
            : fmtCost(m.cost, m.free, state.shim)}
        </span>
        <span class="model-latency">${fmtLatency(m.latencyMs)}</span>
        <span></span>
      </label>
    `;
  }).join("");

  qa("[data-model]").forEach(cb => {
    cb.onchange = () => {
      if (cb.checked) state.selected.add(cb.dataset.model);
      else state.selected.delete(cb.dataset.model);
      cb.closest(".model-row").classList.toggle("selected", cb.checked);
      updateModelStats();
    };
  });
  updateModelStats();
}

function updateModelStats() {
  const total = state.models.length;
  const sel = state.selected.size;
  const free = state.models.filter(m => m.free === true).length;
  q("#modelStats").textContent = `已选 ${sel} / ${total}　·　其中免费 ${free} 个`;
  q("#selectAllModels").checked = sel === total && total > 0;
}

async function saveModels() {
  const btn = q("#saveModels");
  btn.disabled = true;
  btn.textContent = "保存中…";
  try {
    const models = [...state.selected];
    await apiPost("select-models", {
      name: state.shim,
      models: models.length === state.models.length ? [] : models,
      priority: models,
    });
    notice("已保存。重启该 shim 或重载插件后生效。", "ok", 6000);
  } catch (e) {
    notice("保存失败：" + e.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "保存选择";
  }
}

/* ---------- 耗费 ---------- */

async function loadCost() {
  const list = q("#costList");
  list.innerHTML = '<div class="empty">加载中…</div>';
  // 预热：等所有 shim 起来再拉数据（AstrBot 重载时 llm_pool 最后启动）
  try {
    await withStartupRetry(
      state.costShim,
      (sec) => { if (list) list.innerHTML = '<div class="empty">shim 正在启动，等待中…（' + sec + ' 秒）</div>'; }
    );
  } catch (e) { /* 真故障交给下面的正常报错 */ }

  try {
    const r = await apiGet("cost", { name: state.costShim });
    state.costCache = r;      // 缓存供搜索重渲染
    renderCost();
  } catch (e) {
    list.innerHTML = '<div class="empty">加载失败：' + e.message + '</div>';
  }
}

/** 用缓存数据渲染耗费页（搜索时复用，不重新请求）。 */
function renderCost() {
  const r = state.costCache;
  if (!r) return;

  const list = q("#costList");
  const summary = q("#costSummary");

  // ── 汇总卡（不受搜索影响）──
  const cur = r.currentAccount;
  const curHtml = cur
    ? `<div class="cost-card highlight">
         <div class="label">当前账号</div>
         <div class="value" style="font-size:15px">${cur.nickname || cur.accountId.slice(0, 12)}</div>
         <div class="label" style="margin-top:6px">
           有效期${cur.remainDays !== null ? " " + cur.remainDays + " 天" : "未知"}
           · 池内 ${r.accountCount || 0} 个账号
         </div>
       </div>`
    : "";

  summary.innerHTML = curHtml + `
    <div class="cost-card"><div class="label">本机累计耗费</div><div class="value">${(r.totalCredit ?? 0).toFixed(4)}</div></div>
    <div class="cost-card"><div class="label">总调用</div><div class="value">${r.totalCalls ?? 0}</div></div>
    <div class="cost-card"><div class="label">失败</div><div class="value">${r.totalFails ?? 0}</div></div>
  `;

  const accRows = r.byAccount || [];
  const rows = r.byModel || [];

  let html = "";

  if (accRows.length > 0) {
    html += '<div class="cost-section-title">按账号</div>' + accRows.map(x => `
      <div class="cost-row">
        <span class="cid">${x.accountId === "unknown" ? "(桌面端)" : x.accountId.slice(0, 20)}</span>
        <span class="num">${x.calls} 次</span>
        <span class="num ${x.credit > 0 ? "big" : ""}">${x.credit.toFixed(4)}</span>
        <span class="num"></span>
        <span class="num"></span>
      </div>
    `).join("");
  }

  if (rows.length > 0) {
    html += '<div class="cost-section-title">按模型</div>' + rows.map(x => `
      <div class="cost-row">
        <span class="cid">${x.model}</span>
        <span class="num">${x.calls} 次</span>
        <span class="num ${x.credit > 0 ? "big" : ""}">${x.credit.toFixed(4)}</span>
        <span class="num">${x.costPerCall !== null ? x.costPerCall.toFixed(4) : "-"}</span>
        <span class="num">${x.free ? '<span class="free">免费</span>' : ""}</span>
      </div>
    `).join("");
  }

  if (!html) {
    html = '<div class="empty">还没有调用记录</div>';
  }

  list.innerHTML = html;
}

async function resetCost() {
  if (!confirm("重置耗费统计？")) return;
  try {
    await apiPost("cost/reset", { name: state.costShim });
    notice("已重置", "ok");
    await loadCost();
  } catch (e) { notice("重置失败：" + e.message, "err"); }
}


/** 强制刷新积分（绕过 shim 5 分钟缓存）。 */
async function refreshBalance() {
  const btn = q("#refreshBalance");
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "刷新中…"; }
  try {
    await loadAccounts(true);
    notice("积分已刷新", "ok", 2500);
  } catch (e) {
    notice("刷新失败：" + e.message, "err");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/* ---------- 轮换层 ---------- */

/**
 * 加载轮换层数据。
 *
 * 2026-11-13 修正：AstrBot 重载插件时 initialize() 是串行启动 5 个 shim，
 * llm_pool 永远最后一个（约 7 秒后）。这期间点开「轮换层」会报
 * 「llm_pool 未在运行（端口 8792 空闲）」，其实是正在启动，不是故障。
 *
 * 现在：遇到「未在运行 / 端口空闲」不立刻报错，每 1.5 秒重试一次，
 * 最多等 20 秒，界面显示倒计时。其他错误照常报。
 */
async function loadRotation() {
  const list = q("#rotList");
  const status = q("#rotStatus");
  const MAX_WAIT_MS = 20000;
  const RETRY_MS = 1500;
  const startedAt = Date.now();
  let lastErr = "";

  while (true) {
    const elapsed = Date.now() - startedAt;
    const isRetry = elapsed > 0;

    list.innerHTML = isRetry
      ? '<div class="empty">该 shim 正在启动，等待中…（已等 ' +
        Math.round(elapsed / 1000) + ' 秒，最多 20 秒）</div>'
      : '<div class="empty">加载中…</div>';
    status.textContent = "";

    try {
      const r = await apiGet("rotation-targets", { name: state.rotShim });

      state.rotCurrent = (r.current || []).map(x => x.id);
      state.rotAvailable = r.available || [];
      state.rotStrategy = r.strategy || "priority";

      const detail = new Map((r.current || []).map(x => [x.id, x]));

      // 状态行：两个轮换层各用各的顺序
      const usingDefault = r.usingDefault === true;
      const fromMain = r.orderSource === "main_chain";
      const isVision = r.orderSource === "vision";
      if (fromMain) {
        status.innerHTML =
          '<span style="color:var(--ok)">llm_pool 顺序来自主链 fallback_provider_ids</span>' +
          '<span style="color:var(--dim);font-size:12px;margin-left:8px">' +
          '保存会同时更新主链与插件配置</span>';
      } else if (isVision) {
        status.innerHTML =
          '<span style="color:var(--ok)">vision 用独立的图片理解顺序</span>' +
          '<span style="color:var(--dim);font-size:12px;margin-left:8px">' +
          '不跟随主链，保存不影响文本 fallback</span>';
      } else if (usingDefault) {
        status.innerHTML = '<span style="color:var(--warn)">当前用内置默认列表（配置里 priority 为空）</span>';
      } else {
        status.innerHTML = '<span style="color:var(--ok)">当前用插件自定义列表</span>';
      }
      // 主链里有、但 shim 没加载的条目数
      state.rotMissing = (r.current || []).filter(x => x.missing).length;

      if (isRetry) {
        notice(`${state.rotShim} 已启动，数据加载完成`, "ok", 2500);
      }

      state.rotDetail = detail;
      renderRotation(detail);
      return;

    } catch (e) {
      lastErr = String(e.message || e);

      // 只有「没在运行 / 端口空闲」才重试；别的错误直接报出来
      const starting = /未在运行|端口.*空闲|not.*running|port.*free/i.test(lastErr);
      if (!starting || elapsed + RETRY_MS > MAX_WAIT_MS) {
        list.innerHTML = '<div class="empty">加载失败：' + lastErr + '</div>';
        return;
      }

      await new Promise(res => setTimeout(res, RETRY_MS));
    }
  }
}

function renderRotation(detail) {
  const list = q("#rotList");
  const cur = state.rotCurrent;
  const det = detail || state.rotDetail || new Map();
  state.rotDetail = det;

  if (cur.length === 0) {
    list.innerHTML = '<div class="empty">还没有选中的目标。展开下面列表添加。</div>';
    q("#rotCount").textContent = "";
    return;
  }

  const rotTerm = state.search.rot;
  // 搜索时保留原始索引，方便 ↑↓ 操作用对位置
  const indexed = cur.map((id, idx) => ({ id, idx }));
  const shownRows = rotTerm
    ? indexed.filter(r => matchesSearch(rotTerm, r.id))
    : indexed;

  if (shownRows.length === 0) {
    list.innerHTML = '<div class="empty">没有匹配「' + rotTerm + '」的目标</div>';
    q("#rotCount").textContent = `已选 ${cur.length} 个`;
    return;
  }

  const rows = shownRows.map(({ id, idx }) => {
    const d = det.get(id);
    const ok = d ? (d.ok || 0) : 0;
    const fail = d ? (d.fail || 0) : 0;
    const score = d ? Math.round(d.score) : null;
    const total = ok + fail;
    const rate = total > 0 ? Math.round(ok / total * 100) : null;

    // 分数颜色
    const level = score === null ? "" : (score >= 80 ? "ok" : (score >= 50 ? "warn" : "err"));
    const badges = [];
    if (d && d.cooling) badges.push('<span class="badge warn">冷却</span>');
    if (d && d.degraded) badges.push('<span class="badge err">降级</span>');
    if (d && d.missing) badges.push('<span class="badge info">shim 未加载</span>');

    return `
      <div class="rot-row">
        <span class="rot-rank">${idx + 1}</span>
        <span class="rot-id">${id}${badges.join("")}</span>
        <span class="rot-stat">
          ${rate !== null ? `${rate}% (${ok}/${total})` : '<span class="unknown">未测</span>'}
        </span>
        <span class="rot-score ${level}">${score !== null ? score : "-"}</span>
        <span class="rot-actions">
          <button class="rot-btn" data-up="${idx}" type="button" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button class="rot-btn" data-down="${idx}" type="button" ${idx === cur.length - 1 ? "disabled" : ""}>↓</button>
          <button class="rot-btn danger" data-remove="${idx}" type="button">×</button>
        </span>
      </div>
    `;
  });

  list.innerHTML = rows.join("");
  q("#rotCount").textContent = `已选 ${cur.length} 个`;

  // 绑定
  qa("[data-up]").forEach(b => {
    b.onclick = () => {
      const i = Number(b.dataset.up);
      if (i <= 0) return;
      [state.rotCurrent[i - 1], state.rotCurrent[i]] = [state.rotCurrent[i], state.rotCurrent[i - 1]];
      renderRotation(det);
    };
  });
  qa("[data-down]").forEach(b => {
    b.onclick = () => {
      const i = Number(b.dataset.down);
      if (i >= state.rotCurrent.length - 1) return;
      [state.rotCurrent[i], state.rotCurrent[i + 1]] = [state.rotCurrent[i + 1], state.rotCurrent[i]];
      renderRotation(det);
    };
  });
  qa("[data-remove]").forEach(b => {
    b.onclick = () => {
      state.rotCurrent.splice(Number(b.dataset.remove), 1);
      renderRotation(det);
    };
  });

  renderRotationAvailable();
}

function renderRotationAvailable() {
  const box = q("#rotAvail");
  if (!box) return;

  const inUse = new Set(state.rotCurrent);
  const term = state.search.rotAvail;
  let others = state.rotAvailable.filter(a => !inUse.has(a.id));
  if (term) others = others.filter(a => matchesSearch(term, a.id, a.source, a.model));

  if (others.length === 0) {
    box.innerHTML = '<div class="empty" style="padding:16px">'
      + (term ? "没有匹配「" + term + "」的候选" : "没有更多候选了") + '</div>';
    return;
  }

  box.innerHTML = others.map(a => `
    <label class="rot-avail-row">
      <input type="checkbox" data-add="${a.id}" />
      <span class="rot-avail-id">${a.id}</span>
      <span class="rot-avail-src">${a.source}</span>
    </label>
  `).join("");

  qa("[data-add]").forEach(cb => {
    cb.onchange = () => {
      if (cb.checked) {
        state.rotCurrent.push(cb.dataset.add);
        renderRotation();
      }
    };
  });
}

async function saveRotation() {
  const btn = q("#rotSave");
  btn.disabled = true;
  btn.textContent = "保存中…";

  try {
    const r = await apiPost("rotation-save", {
      name: state.rotShim,
      priority: state.rotCurrent,
      strategy: state.rotStrategy,
    });

    if (r.restarted) {
      let extra = "";
      if (state.rotShim === "llm_pool") {
        extra = r.mainSynced ? "，并已同步主链顺序" : "（主链同步失败）";
      } else {
        extra = "（视觉轮换独立顺序，不影响主链）";
      }
      notice(`已保存并重启 ${state.rotShim}${extra}`, "ok", 5000);
    } else {
      notice(`配置已保存，但重启失败：${r.restartError || "未知"}`, "warn", 8000);
    }

    await new Promise(res => setTimeout(res, 2500));
    await loadRotation();
  } catch (e) {
    notice("保存失败：" + e.message, "err", 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = "保存并重启";
  }
}

/* ---------- 初始化 ---------- */

function switchTab(name) {
  state.tab = name;
  qa(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  q("#panel-accounts").hidden = name !== "accounts";
  q("#panel-models").hidden = name !== "models";
  q("#panel-cost").hidden = name !== "cost";
  q("#panel-rotation").hidden = name !== "rotation";

  if (name === "accounts") loadAccounts();
  if (name === "models") loadModels();
  if (name === "cost") loadCost();
  if (name === "rotation") loadRotation();
}

async function init() {
  q("#meta").textContent = "AstrBot 本机模型接入";
  if (!getBridge()) {
    q("#accountList").innerHTML = '<div class="empty">没有检测到 AstrBot bridge。<br>请从 WebUI → 扩展功能 → 本机模型接入 进入。</div>';
    return;
  }

  qa(".tab").forEach(t => { t.onclick = () => switchTab(t.dataset.tab); });
  q("#refreshAll").onclick = () => {
    if (state.tab === "accounts") loadAccounts(true);
    else if (state.tab === "models") refreshOfficialModels();
    else switchTab(state.tab);
  };
  qa(".region-tab").forEach(t => {
    t.onclick = () => {
      state.activeRegion = t.dataset.region;
      renderAccounts();
    };
  });
  qa("[data-acc-shim]").forEach(btn => {
    btn.onclick = async () => {
      state.accountShim = btn.dataset.accShim;
      qa("[data-acc-shim]").forEach(x => x.classList.toggle("active", x === btn));
      // Trae 只有 cn，隐藏国际区标签
      const tabs = q("#regionTabs");
      if (tabs) tabs.style.display = state.accountShim === "trae" ? "none" : "";
      if (state.accountShim === "trae") state.activeRegion = "cn";
      await loadAccounts();
    };
  });

  q("#scanVaults").onclick = openScanModal;
  q("#refreshBalance").onclick = refreshBalance;
  q("#closeScan").onclick = () => { q("#scanModal").hidden = true; };
  q("#importManual").onclick = importManualPath;
  q("#addAccount").onclick = startLogin;
  q("#closeLogin").onclick = closeLogin;
  q("#shimSelect").onchange = (e) => { state.shim = e.target.value; loadModels(); };
  q("#costShim").onchange = (e) => { state.costShim = e.target.value; loadCost(); };
  q("#reloadModels").onclick = refreshOfficialModels;
  qa("[data-qregion]").forEach(b => {
    b.onclick = () => {
      state.qoderRegion = b.dataset.qregion;
      loadModels();
    };
  });
  q("#saveModels").onclick = saveModels;
  q("#selectAllModels").onchange = (e) => {
    if (e.target.checked) state.selected = new Set(state.models.map(m => m.id));
    else state.selected.clear();
    renderModels();
  };
  q("#reloadCost").onclick = loadCost;
  // 搜索框（只有轮换层）
  bindSearch("rot", () => renderRotation());
  bindSearch("rotAvail", renderRotationAvailable);

  q("#rotReload").onclick = loadRotation;
  q("#rotToggleScroll").onclick = () => {
    const list = q("#rotList");
    const expanded = list.classList.toggle("expanded");
    q("#rotToggleScroll").textContent = expanded ? "折叠" : "展开全部";
  };
  q("#rotSave").onclick = saveRotation;
  q("#rotSelect").onchange = (e) => {
    state.rotShim = e.target.value;
    loadRotation();
  };
  q("#resetCost").onclick = resetCost;

  await loadAccounts();
}

/* 启动：先等 bridge，再初始化。
 * 如果 8 秒内没有 bridge，仍然渲染界面（用户能看到提示）。 */
(async function bootstrap() {
  const b = await waitBridge(8000);
  if (!b) {
    notice("没有检测到 AstrBot Pages bridge。请从 AstrBot WebUI 的插件页面进入，而不是直接打开文件。", "err", 30000);
  }
  await init();
})();
