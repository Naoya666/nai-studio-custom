// ============================================================
// 应用入口: 主题、日志、事件流、视图路由
// ============================================================

import { initTheme } from "./theme.js";
import { initBackground, initBackgroundUI } from "./background.js";
import { initLogConsole } from "./components.js";
import { initEmoji } from "./emoji.js";
import { initHitokoto } from "./hitokoto.js";
import { initQueueModal } from "./queueModal.js";
import { fetchState, post, get, waitBackendBack } from "./api.js";
import { $, $$, el, bus, toast, confirmDialog, choiceDialog, initFancySelects, powerIcon } from "./ui.js";
// 视图清理注册表放在无依赖的叶子模块里: 各视图会在模块求值期调用 onViewLeave,
// 而 ESM 先求值被导入模块, 注册表若定义在本文件会命中 TDZ (整页崩)。
import { onViewLeave, runViewCleanups } from "./viewLifecycle.js";

import * as generateView from "./views/generate.js?v=20261206o";
import * as directorView from "./views/director.js";
import * as upscaleView from "./views/upscale.js";
import * as pnginfoView from "./views/pnginfo.js?v=20261206o";
import * as selectorView from "./views/selector.js";
import * as browseView from "./views/gallery.js?v=20261206o";
import * as pluginsView from "./views/plugins.js?v=20261206o";
import * as settingsView from "./views/settings.js";
import * as sponsorView from "./views/sponsor.js?v=20261206o";
import { initMobileAnlasBar, closeMobileAnlasMenu } from "./anlas.js?v=20261206o";
import "./wildcardsModal.js"; // Wildcards 全屏弹窗: 全局点击委托 + 按钮处理

const VIEWS = {
  generate: generateView,
  director: directorView,
  upscale: upscaleView,
  pnginfo: pnginfoView,
  selector: selectorView,
  browse: browseView,
  plugins: pluginsView,
  settings: settingsView,
  sponsor: sponsorView,
};

export let appState = null;

export function setAppState(next) { appState = next; }

// 自定义背景逻辑已移至 ./background.js

async function boot() {
  initTheme();
  initEmoji();
  initFancySelects();
  const log = initLogConsole();

  // ---- SSE 事件流 ----
  // 本地访问用 SSE; 共享链接 (隧道域名) 下 Cloudflare 会缓冲 SSE 实时流 (实测 60s 零字节),
  // 退化为每 2 秒轮询 /api/live (增量日志 + 队列快照), 保证日志与任务状态可用
  const connDot = document.getElementById("conn-status");

  function handleEvent(ev) {
    switch (ev.type) {
      case "log":
        log.addLine(ev.level, ev.message, ev.exception);
        break;
      case "notice":
        // 后端主动推送的右上角消息通知 (用量提醒 / NAI5 任务跳过等)
        log.addLine(ev.level || "info", ev.message || "");
        toast(ev.message || "通知", ev.level === "error" ? "error" : ev.level === "success" ? "success" : "warning", 10000);
        break;
      case "anlas:update":
        // 剩余点数/用量快照更新 (启动查询 / 生成后按 Token 更新)
        bus.emit("anlas:update", ev);
        break;
      case "queue:update":
        lastQueue = ev.queue || null;
        updateJobStatus();
        bus.emit("queue:update", lastQueue);
        break;
      case "share:update":
        // 共享链接状态变化 (建立/关闭/失败): 只是转发给感兴趣的视图, 没有订阅者时无害。
        // 设置页本身用轮询兜底, 这条事件让"保存后立刻知道链接好了"少等一个轮询周期。
        bus.emit("share:update", { url: ev.url || null, running: !!ev.running });
        break;
      case "job:start":
        // 生图队列任务的状态由 queue:update 快照计算, 其余任务按旧逻辑显示
        if (!isQueueTask(ev.id)) { otherJobs.set(ev.id, ev.name); updateJobStatus(); }
        bus.emit("job:start", ev);
        break;
      case "job:done":
        otherJobs.delete(ev.id);
        updateJobStatus();
        bus.emit("job:done", ev);
        break;
      case "job:failed":
        otherJobs.delete(ev.id);
        updateJobStatus();
        bus.emit("job:failed", ev);
        // 插件任务失败由 plugins.js 统一弹通知, 避免重复; 其余任务在此统一提示
        if (!ev.name?.startsWith("plugin:")) toast(ev.error || "任务失败", "error", 6000);
        break;
      case "job:event":
        bus.emit("job:event", ev);
        break;
    }
  }

  const isLocalAccess = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  if (isLocalAccess) {
    const es = new EventSource("/api/events");
    es.onopen = () => { connDot.classList.add("online"); connDot.classList.remove("offline"); };
    es.onerror = () => { connDot.classList.add("offline"); connDot.classList.remove("online"); };
    es.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      handleEvent(ev);
    };
  } else {
    connDot.classList.add("online");
    let lastLogSeq = 0;
    let lastNotifySeq = 0;
    let lastAnlasSeq = 0;
    let lastJobSeq = -1;
    let pollInFlight = false;
    async function pollLive() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const d = await get(
          "/api/live?log_after=" + lastLogSeq
          + "&notify_after=" + lastNotifySeq
          + "&anlas_after=" + lastAnlasSeq
          + "&job_after=" + lastJobSeq
        );
        lastLogSeq = d.last ?? lastLogSeq;
        for (const ev of d.logs || []) handleEvent(ev);
        lastNotifySeq = d.notify_last ?? lastNotifySeq;
        for (const ev of d.notifications || []) handleEvent(ev);
        lastAnlasSeq = d.anlas_last ?? lastAnlasSeq;
        for (const ev of d.anlas || []) handleEvent(ev);
        if (typeof d.job_last === "number") lastJobSeq = d.job_last;
        for (const ev of d.jobs || []) handleEvent(ev);
        lastQueue = d.queue || lastQueue;
        updateJobStatus();
        bus.emit("queue:update", lastQueue);
      } catch { /* 后端忙, 下一轮重试 */ }
      finally { pollInFlight = false; }
    }
    pollLive();
    setInterval(pollLive, 1000);
  }

  // ---- 加载应用状态 ----
  try {
    const [state] = await Promise.all([fetchState(), initBackground()]);  // 背景状态与应用状态并行加载
    appState = state;
    document.getElementById("version-badge").textContent = "v" + appState.version;
    if (appState.update?.available) document.getElementById("version-badge").textContent += " · 更新可用";
  } catch (e) {
    toast("无法连接后端服务: " + e.message, "error");
    return;
  }

  // 插件还在加载 (后端在启动时把插件放进后台线程加载, 共享开关切换后也会重载):
  // 页面上先只有静态视图, 等插件就绪后**就地补上侧栏**, 不再整页刷新 ——
  // 省掉一次完整页面加载 (以及那 800ms 轮询空等), 也不会把已填好的表单 / 已打开的画廊冲掉。
  if (appState.plugins_reload?.reloading) {
    toast("🧩 插件正在加载, 完成后会自动出现在侧栏...", "info", 6000);
    const reloadTimer = setInterval(async () => {
      try {
        const s = await get("/api/plugins/reload-status");
        if (!s.reloading) {
          clearInterval(reloadTimer);
          await adoptPlugins();
        }
      } catch { /* 后端忙, 继续等 */ }
    }, 800);
  }
  initBackgroundUI();
  initQueueModal(appState.queue || null);
  // 初始任务状态同步: 状态栏 + 标签页标题
  lastQueue = appState.queue || null;
  updateJobStatus();

  // ---- 电源按钮: 先选择 关闭/重启, 确认后执行 ----
  document.getElementById("app-close")?.addEventListener("click", async () => {
    const act = await choiceDialog({ icon: powerIcon(17), text: "电源菜单" }, "请选择要执行的操作:", [
      { icon: powerIcon(14), label: "关闭程序", value: "shutdown", danger: true },
      { label: "🔄 重启服务", value: "restart", primary: true },
    ]);
    if (act === "shutdown") {
      const ok = await confirmDialog("确定要退出 Auto-NovelAI-Refactor 吗?\n后端与终端进程将被结束, 浏览器页面将关闭。", { danger: true });
      if (!ok) return;
      toast("正在退出, 再见~ 👋", "warning");
      try { await post("/api/shutdown"); } catch { /* 后端正在退出, 忽略 */ }
      setTimeout(() => {
        window.close();
        // 部分浏览器不允许脚本关闭非脚本打开的页面: 兜底显示告别页
        document.body.innerHTML =
          '<div style="display:flex;align-items:center;justify-content:center;height:100vh;font-size:18px;opacity:.75;">👋 已退出 Auto-NovelAI-Refactor, 可以关闭此页面了</div>';
      }, 900);
    } else if (act === "restart") {
      const ok = await confirmDialog("确定要重启服务吗?\n连接将短暂断开, 后端恢复后页面会自动刷新。", { danger: true });
      if (!ok) return;
      toast("🔄 正在重启 WebUI... 连接将短暂断开", "warning");
      try { await post("/api/settings/restart"); } catch { /* 连接断开即重启成功 */ }
      // 复用 api.js 的等待逻辑 (原先这里手写了一份同样的 30 x 400ms /api/state 轮询)
      if (await waitBackendBack()) { location.reload(); return; }
      toast("后端未响应, 请检查服务状态", "error");
    }
  });

  // ---- 侧边导航: 静态视图 + 每个插件一个入口 ----
  buildPluginNav(appState.plugins || []);

  $$(".nav-item").forEach((item) => {
    if (item.closest("#plugin-nav-items")) return; // 插件入口的点击在 buildPluginNav 里绑定
    item.addEventListener("click", () => showView(item.dataset.view));
  });

  // 共享模式: 隐藏插件商店 (访客不可在线安装/管理插件)
  if (appState.settings?.share) {
    const storeNav = document.querySelector('.nav-item[data-view="plugins"]');
    if (storeNav) storeNav.style.display = "none";
  }

  initHardReloadUI();
  initSidebarResize();
  initMobileShell();
  showView("generate");

  // ---- 非关键请求放到首屏渲染之后: 一言 (拉取慢/失败都不影响首屏) ----
  initHitokoto();
}

/** 视图首次访问时渲染 (加快启动); 已渲染过的直接复用 */
const renderedViews = new Set();

function ensureView(name) {
  const view = VIEWS[name];
  const container = document.getElementById(`view-${name}`);
  if (!view || !container || renderedViews.has(name)) return Promise.resolve();
  renderedViews.add(name);
  return view.render(container, { app: appState, store: makeStore(name) }).catch((e) => {
    console.error(`view ${name} render error`, e);
    renderedViews.delete(name);
    container.innerHTML = `<div class="card">视图 ${name} 渲染失败: ${e.message}</div>`;
  });
}

function makeStore(name) {
  const key = `anr-form-${name}`;
  return {
    load() {
      try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
    },
    save(data) {
      try { localStorage.setItem(key, JSON.stringify(data)); } catch {}
    },
  };
}

// ---------------- 插件侧栏: 插件就绪后就地接管 (不再整页刷新) ----------------

/** 重建侧栏中的插件入口 (每个已安装插件一个); 点击切换到对应插件页。 */
function buildPluginNav(plugins) {
  const navHolder = document.getElementById("plugin-nav-items");
  if (!navHolder) return;
  navHolder.replaceChildren(
    ...(plugins || []).map((plugin) => {
      const item = el("a", { class: "nav-item", "data-view": `plugin-${plugin.name}` }, [
        el("span", { class: "nav-icon", text: plugin.icon || "🧩" }),
        document.createTextNode(plugin.title || plugin.name),
      ]);
      item.addEventListener("click", () => showView(item.dataset.view));
      return item;
    })
  );
}

/** 当前侧栏里的插件名 (按顺序, 用于判断清单是否真的变了)。 */
function pluginNavNames() {
  return Array.from(document.querySelectorAll("#plugin-nav-items .nav-item")).map((n) =>
    (n.dataset.view || "").slice("plugin-".length)
  );
}

/**
 * 插件加载完成后就地接管 (替代原来的 location.reload())。
 *
 * 重新拉一次 /api/state 用新清单重建侧栏; 若用户正停在某个插件页, 顺手用新清单重建该页
 * (面板可能增删), 该插件已不存在则回退到文生图。清单没变时不弹提示, 避免每次启动都报一条。
 */
async function adoptPlugins() {
  const before = pluginNavNames();
  let next;
  try {
    next = await fetchState();
  } catch (e) {
    toast("🧩 插件列表获取失败, 请手动刷新页面: " + e.message, "error", 8000);
    return;
  }
  appState = next;
  setAppState(next);
  buildPluginNav(next.plugins || []);
  const after = pluginNavNames();
  const active = document.querySelector(".nav-item.active")?.dataset.view || "";
  if (active.startsWith("plugin-")) {
    showView(after.includes(active.slice("plugin-".length)) ? active : "generate");
  }
  if (before.join("|") !== after.join("|")) toast(`🧩 插件已就绪 (${after.length} 个)`, "success", 4000);
}

// ---------------- 任务状态栏 (按生图队列快照 + 本地任务计算) ----------------

let lastQueue = null;                 // 最近一次生图队列快照
const otherJobs = new Map();          // 非队列后台任务 (超分等): id -> name

function isQueueTask(jobId) {
  return !!lastQueue?.tasks?.some((t) => t.id === jobId);
}

/** 队列任务 id 集合 (一次构建, 供批量剔除本地任务用; 避免逐个 id 做 O(n) 扫描) */
function queueTaskIds() {
  const ids = new Set();
  for (const t of lastQueue?.tasks || []) ids.add(t.id);
  return ids;
}

// ---------------- 浏览器标签页标题 ----------------

const BASE_TITLE = "Auto-NovelAI-Refactor 💗";
const KAOMOJI = [
  "(≧▽≦)", "(´▽`ʃ♡ƪ)", "ヽ(´▽`)/", "(＾▽＾)", "(￣▽￣)ノ",
  "(๑•̀ㅂ•́)و✧", "(｡•ᴗ•｡)♡", "(´,,•ω•,,)♡", "ヾ(≧▽≦*)o", "(◕‿◕)",
  "٩(◕‿◕)۶", "(≧∇≦)ﾉ", "( ˶ᵔ ᵕ ᵔ˶ )", "(˶˃ ᵕ ˂˶)", "(っ˘ω˘ς)",
  "(ง •̀_•́)ง", "(¬‿¬)", "(=^･ω･^=)", "(ˆ⌣ˆ)", "ヾ(´︶`♡)ﾉ",
  "(●'◡'●)", "(◍•ᴗ•◍)", "(❁´◡`❁)", "(✿◠‿◠)", "( ˘ ³˘)♡",
];
const idleTitle = () => `${BASE_TITLE} ${KAOMOJI[Math.floor(Math.random() * KAOMOJI.length)]}`;

/** 任务进行时显示 "任务运行中...", 空闲时随机换一个颜文字; 仅在状态切换时更新 (快照每秒推送, 避免空闲标题乱跳) */
let lastTitleBusy = null;
function updateTitle(busy) {
  if (busy === lastTitleBusy) return;
  lastTitleBusy = busy;
  document.title = busy ? `${BASE_TITLE} 任务运行中...` : idleTitle();
}

let lastJobText = null;
function updateJobStatus() {
  const node = document.getElementById("job-status");
  if (!node) return;
  // 队列快照晚于 job:start 到达时, 运行中队列任务可能被误记为本地任务, 在此剔除。
  // 原先对每个本地任务各做一次 tasks.some() 线性扫描 (O(n*m)); 现在一次建集合后按 id 剔除。
  if (otherJobs.size) {
    const queueIds = queueTaskIds();
    for (const id of [...otherJobs.keys()]) {
      if (queueIds.has(id)) otherJobs.delete(id);
    }
  }
  const parts = [];
  const q = lastQueue;
  if (q) {
    const tasks = q.tasks || [];
    const running = tasks.filter((t) => t.status === "running").length;
    const pending = tasks.filter((t) => t.status === "pending").length;
    const cooling = (q.workers || []).some((w) => w.status === "cooling");
    if (running) parts.push(`⏳ 生图 ${running}/${q.worker_count ?? "?"}`);
    if (pending) parts.push(`📋 排队 ${pending}`);
    if (!running && cooling) parts.push("❄️ 冷却中");
  }
  if (otherJobs.size) parts.push(`🛠️ 本地任务 ${otherJobs.size}`);
  const busy = parts.length > 0;
  const status = busy ? parts.join(" · ") : "✅ 空闲";
  // 文本未变则不重写: textContent 赋值会销毁已解析的 emoji 图片并触发 MutationObserver 重新解析,
  // 每 2 秒轮询都重写会让状态栏 emoji 反复重绘闪动 (twemoji 解析后 textContent 也不等于原文, 用变量记忆比较)
  if (status !== lastJobText) {
    lastJobText = status;
    node.textContent = status;
  }
  node.classList.toggle("busy", busy);
  const mobileLogBtn = document.getElementById("mobile-log-toggle");
  if (mobileLogBtn) mobileLogBtn.classList.toggle("busy", busy);
  // 同步移动端顶栏队列徽标
  const mobileQBadge = document.getElementById("mobile-queue-badge");
  if (mobileQBadge) {
    const qTasks = q?.tasks || [];
    const activeCnt = qTasks.filter((t) => t.status === "running" || t.status === "pending").length;
    mobileQBadge.textContent = String(activeCnt);
    mobileQBadge.classList.toggle("hidden", activeCnt === 0);
  }
  updateTitle(busy);
}

// 视图级清理 (视图里的定时器/轮询/全局监听在离开后应停止) 由 ./viewLifecycle.js 提供
let activeView = "";

export function showView(name) {
  if (activeView && activeView !== name) runViewCleanups(activeView);
  activeView = name;
  $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.view === name));
  $$(".view").forEach((v) => { v.style.display = "none"; });
  syncMobileNavUI(name);
  closeMobileDrawer();

  // 插件视图: 每个已安装插件一个独立页面
  if (name.startsWith("plugin-")) {
    const pluginName = name.slice("plugin-".length);
    const target = document.getElementById("view-plugin-page");
    if (!target) return Promise.resolve();
    target.style.display = "block";
    // renderPluginPage 内部先 flushPendingSaves 再清空容器重建 DOM, 是异步的。
    // 把 Promise 返回出去, 让"跳转到某个插件面板"的调用方能 await 完再操作目标 DOM,
    // 否则会在重建前的残留 DOM 上操作 (点了旧页签, 重建后又回到第一个面板)。
    return pluginsView.renderPluginPage(pluginName, target, { app: appState });
  }

  const target = document.getElementById(`view-${name}`);
  if (target) {
    target.style.display = "block";
    const view = VIEWS[name];
    if (view) {
      // 首次访问异步渲染, 完成后再调 onShow; 再次访问只调 onShow。
      // 返回渲染完成的 Promise, 供跨视图跳转后需要立即操作目标视图组件的调用方 await。
      return ensureView(name).then(() => {
        try { view.onShow?.(); } catch { /* 忽略 onShow 异常 */ }
      });
    }
  }
}

export function refreshState() {
  return fetchState().then((s) => { appState = s; return s; });
}

const SIDEBAR_MIN_W = 145;

// ---------------- 顶栏「强制刷新」(Ctrl+F5) ----------------

// 只刷 CSS/JS/favicon: 这正是 Ctrl+F5 关心的"代码有没有更新"。
// 页面里还有上百个 emoji <img>, 全部 cache:"reload" 一遍纯属浪费。
const HARD_RELOAD_SEL = 'link[rel="stylesheet"][href], link[rel="icon"][href], script[src]';

function initHardReloadUI() {
  const btn = document.getElementById("hard-reload");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    toast("正在强制刷新 (绕过缓存)…", "warning");
    try {
      // fetch 的 cache:"reload" 会跳过 HTTP 缓存强制回源, 并把新响应写回缓存;
      // 文档本身交给 location.reload() —— 按规范 reload 导航对主文档就是绕过缓存的。
      const urls = new Set();
      document.querySelectorAll(HARD_RELOAD_SEL).forEach((n) => {
        const u = n.href || n.src;
        if (u && u.startsWith(location.origin)) urls.add(u);
      });
      await Promise.race([
        Promise.allSettled([...urls].map((u) => fetch(u, { cache: "reload" }))),
        new Promise((r) => setTimeout(r, 2500)), // 个别资源卡住也不能让页面一直不刷新
      ]);
    } catch { /* 刷新本身不依赖这些请求成功 */ }
    location.reload();
  });
}

// ---------------- 移动端壳层 (抽屉导航 / 底部栏 / 更多菜单) ----------------

const mobileMql = window.matchMedia ? window.matchMedia("(max-width: 768px)") : { matches: false };
export function isMobileViewport() { return !!mobileMql.matches; }

const VIEW_LABELS = {
  generate: "图片生成",
  director: "导演工具",
  upscale: "超分降噪",
  pnginfo: "法术解析",
  selector: "图片筛选",
  browse: "图片浏览",
  plugins: "插件商店",
  settings: "配置设置",
  sponsor: "开源鸣谢",
};

function syncMobileNavUI(name) {
  const titleEl = document.getElementById("mobile-view-title");
  if (titleEl) {
    if (name.startsWith("plugin-")) {
      const pname = name.slice("plugin-".length);
      const p = (appState?.plugins || []).find((it) => it.name === pname);
      titleEl.textContent = p?.title || pname;
    } else {
      titleEl.textContent = VIEW_LABELS[name] || "Auto-NovelAI";
    }
  }
  const tabbar = document.getElementById("mobile-tabbar");
  if (tabbar) {
    const knownTabs = new Set(["generate", "browse", "selector", "pnginfo"]);
    tabbar.querySelectorAll(".mtab-item").forEach((btn) => {
      if (btn.dataset.view) btn.classList.toggle("active", btn.dataset.view === name);
      else if (btn.dataset.action === "drawer") btn.classList.toggle("active", !knownTabs.has(name));
    });
  }
}

function setMobileDrawerOpen(open) {
  const sidebar = document.getElementById("sidebar");
  const backdrop = document.getElementById("sidebar-backdrop");
  const toggleBtn = document.getElementById("mobile-nav-toggle");
  if (!sidebar) return;
  const on = !!open && isMobileViewport();
  sidebar.classList.toggle("drawer-open", on);
  if (backdrop) backdrop.hidden = !on;
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", on ? "true" : "false");
  if (on) {
    closeMobileMoreMenu();
    closeMobileAnlasMenu();
  }
}

function closeMobileDrawer() { setMobileDrawerOpen(false); }

function closeMobileMoreMenu() {
  const menu = document.getElementById("mobile-more-menu");
  const btn = document.getElementById("mobile-more-toggle");
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function initMobileShell() {
  const sidebar = document.getElementById("sidebar");
  const navToggle = document.getElementById("mobile-nav-toggle");
  const drawerClose = document.getElementById("mobile-drawer-close");
  const backdrop = document.getElementById("sidebar-backdrop");
  const moreToggle = document.getElementById("mobile-more-toggle");
  const moreMenu = document.getElementById("mobile-more-menu");
  const mobileQueue = document.getElementById("mobile-queue-toggle");
  const tabbar = document.getElementById("mobile-tabbar");

  navToggle?.addEventListener("click", (e) => {
    e.stopPropagation();
    setMobileDrawerOpen(!sidebar?.classList.contains("drawer-open"));
  });
  drawerClose?.addEventListener("click", closeMobileDrawer);
  backdrop?.addEventListener("click", closeMobileDrawer);

  // 抽屉左滑关闭手势
  if (sidebar) {
    let sx = 0, sy = 0, tracking = false;
    sidebar.addEventListener("touchstart", (e) => {
      if (!isMobileViewport() || !sidebar.classList.contains("drawer-open") || e.touches.length !== 1) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    sidebar.addEventListener("touchend", (e) => {
      if (!tracking || !e.changedTouches.length) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = Math.abs(e.changedTouches[0].clientY - sy);
      if (dx < -55 && Math.abs(dx) > dy * 1.4) closeMobileDrawer();
    }, { passive: true });
  }

  // 顶栏额度胶囊 + 下拉详情面板 (全局跨页同步)
  initMobileAnlasBar({
    onOpen: () => {
      closeMobileDrawer();
      closeMobileMoreMenu();
    },
  });

  // 顶栏「队列」快捷入口代理原有队列按钮
  mobileQueue?.addEventListener("click", () => {
    closeMobileMoreMenu();
    closeMobileAnlasMenu();
    document.getElementById("queue-toggle")?.click();
  });

  // 顶栏「更多」菜单
  moreToggle?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!moreMenu) return;
    const nextOpen = moreMenu.hidden;
    moreMenu.hidden = !nextOpen;
    moreToggle.setAttribute("aria-expanded", nextOpen ? "true" : "false");
    if (nextOpen) {
      closeMobileDrawer();
      closeMobileAnlasMenu();
    }
  });
  moreMenu?.addEventListener("click", (e) => {
    const btn = e.target.closest(".mobile-more-item");
    if (!btn) return;
    const targetId = btn.dataset.proxy;
    closeMobileMoreMenu();
    if (targetId) document.getElementById(targetId)?.click();
  });
  document.addEventListener("click", (e) => {
    if (!moreMenu || moreMenu.hidden) return;
    if (!moreMenu.contains(e.target) && !moreToggle?.contains(e.target)) closeMobileMoreMenu();
  });

  // 底部快捷导航栏
  tabbar?.addEventListener("click", (e) => {
    const btn = e.target.closest(".mtab-item");
    if (!btn) return;
    closeMobileMoreMenu();
    closeMobileAnlasMenu();
    if (btn.dataset.action === "drawer") {
      setMobileDrawerOpen(!sidebar?.classList.contains("drawer-open"));
    } else if (btn.dataset.view) {
      showView(btn.dataset.view);
      const main = document.getElementById("main");
      if (main) main.scrollTop = 0;
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMobileDrawer();
      closeMobileMoreMenu();
      closeMobileAnlasMenu();
    }
  });
}

// ---------------- 侧边栏拖拽调整宽度 ----------------

function initSidebarResize() {
  const sidebar = document.getElementById("sidebar");
  const resizer = document.getElementById("sidebar-resizer");
  const collapseBtn = document.getElementById("sidebar-collapse");
  if (!sidebar) return;
  // 键名带 -v4: 默认宽度放宽到 200px (给右侧挂件留出空档), 沿用旧键名会让历史保存值覆盖掉新默认值
  const saved = localStorage.getItem("anr-sidebar-width-v4");

  const applySidebarLayoutMode = () => {
    if (isMobileViewport()) {
      // 移动端使用抽屉模式: 清除桌面内联宽高与收起类, 避免抽屉只显示 50px 图标条
      sidebar.style.width = "";
      sidebar.style.minWidth = "";
      sidebar.classList.remove("collapsed");
      return;
    }
    closeMobileDrawer();
    closeMobileMoreMenu();
    closeMobileAnlasMenu();
    if (localStorage.getItem("anr-sidebar-collapsed") === "1") {
      sidebar.classList.add("collapsed");
      sidebar.style.width = "50px";
      sidebar.style.minWidth = "50px";
      if (collapseBtn) collapseBtn.textContent = "▶";
    } else {
      sidebar.classList.remove("collapsed");
      const w = localStorage.getItem("anr-sidebar-width-v4") || saved;
      sidebar.style.width = w ? w + "px" : "";
      sidebar.style.minWidth = "";
      if (collapseBtn) collapseBtn.textContent = "◀ 收起";
    }
  };

  applySidebarLayoutMode();
  mobileMql.addEventListener?.("change", applySidebarLayoutMode);

  if (resizer) {
    resizer.addEventListener("mousedown", (e) => {
      if (isMobileViewport()) return;
      e.preventDefault();
      if (sidebar.classList.contains("collapsed")) return;
      resizer.classList.add("active");
      const startX = e.clientX;
      const startW = sidebar.offsetWidth;
      const onMove = (ev) => {
        const minW = sidebar.classList.contains("collapsed") ? 50 : SIDEBAR_MIN_W;
        const w = Math.min(340, Math.max(minW, startW + (ev.clientX - startX)));
        sidebar.style.width = w + "px";
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        resizer.classList.remove("active");
        localStorage.setItem("anr-sidebar-width-v4", String(sidebar.offsetWidth));
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  // 折叠/展开: 隐藏文字只留图标, 右侧获得更多宽度
  if (collapseBtn) {
    collapseBtn.addEventListener("click", () => {
      const collapsed = sidebar.classList.toggle("collapsed");
      collapseBtn.textContent = collapsed ? "▶" : "◀ 收起";
      if (collapsed) {
        sidebar.dataset.prevWidth = sidebar.offsetWidth;
        sidebar.style.width = "50px";
        sidebar.style.minWidth = "50px";
        localStorage.setItem("anr-sidebar-collapsed", "1");
      } else {
        const w = parseInt(sidebar.dataset.prevWidth, 10) || parseInt(saved, 10) || 200;
        sidebar.style.width = w + "px";
        sidebar.style.minWidth = "";
        localStorage.setItem("anr-sidebar-collapsed", "0");
      }
    });
  }
}

boot();