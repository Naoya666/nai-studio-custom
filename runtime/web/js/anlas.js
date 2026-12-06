// ============================================================
// 全局剩余点数 / 用量状态与渲染 (桌面端输出区徽标 + 移动端顶栏胶囊共用)
// ============================================================
import { post } from "./api.js";
import { el, bus, toast } from "./ui.js";

let anlasTokens = [];
let anlasSelected = 0;
let anlasRetryTimer = 0;
let anlasRetryCount = 0;
let anlasRefreshing = false;
let busBound = false;
let outsideBound = false;

// 桌面端输出区挂点 (generate.js 每次重建视图时更新)
let desktopSlot = null;
// 移动端顶栏挂点 (app.js 启动时注册一次)
let mobileSlot = null;

/** 绿 / 黄 / 红预警等级: ok (>=50%) / warn (20~49%) / low (<20% 或未激活) */
export function anlasLevel(t) {
  if (t?.active === false) return "low";
  const r = Number(t?.remains);
  if (!Number.isFinite(r) || r < 0) return "";
  if (r >= 50) return "ok";
  if (r >= 20) return "warn";
  return "low";
}

export function anlasEntryText(t) {
  const a = Number(t.anlas);
  const r = Number(t.remains);
  const ok = Number.isFinite(a) && Number.isFinite(r) && a >= 0;
  const name = t.token || "Token";
  return ok ? `${name} · 点数 ${a} · 用量 ${r}%` : `${name} · 未查询到`;
}

/** 移动端顶栏紧凑胶囊文案 (控制在 60px 左右, 避免挤压页面标题) */
export function anlasCompactText(t) {
  if (!t) return "⚡--";
  const a = Number(t.anlas);
  const r = Number(t.remains);
  if (t.active === false && (!Number.isFinite(r) || r < 0)) return "⚡失效";
  if (Number.isFinite(r) && r >= 0) return `⚡${r}%`;
  if (Number.isFinite(a) && a >= 0) return `⚡${a}`;
  return "⚡--";
}

/** 下拉行: 订阅状态 emoji (本地 Twemoji 资源 ✅/❌, 跨设备显示一致) */
export function anlasStatusText(t) {
  if (t.active === true) return "✅";
  if (t.active === false) return "❌";
  return "·";
}

/** 友好中文恢复时长 (直接换算官方 timeUntilNextPercent 秒数) */
export function anlasRecoverText(t) {
  const r = Number(t.remains);
  if (Number.isFinite(r) && r >= 100) return "已满 100%";
  const s = Number(t.recover_seconds);
  if (!Number.isFinite(s) || s < 0) return "恢复时间: --";
  if (s === 0) return "即将恢复 +1%";
  const totalMin = Math.max(1, Math.round(s / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `下次+1%: ${h}小时${m}分`;
  if (h > 0) return `下次+1%: ${h}小时`;
  return `下次+1%: ${m}分钟`;
}

export function anlasTooltipText(t, multi) {
  const a = Number(t.anlas);
  const r = Number(t.remains);
  if (!Number.isFinite(a) || a < 0) {
    return multi ? "点击选择查看的 Token（尚未查询到余额）" : "剩余点数 / 用量（查询中…）";
  }
  const est = Number.isFinite(r) && r >= 0 ? Math.max(0, Math.round(r * 17)) : null;
  const lines = [
    `订阅状态: ${t.active === true ? "有效" : t.active === false ? "未激活/失效" : "未知"}`,
    `剩余点数: ${a} Anlas`,
    `NAI 5 剩余用量: ${r}%（直接同步 NovelAI 接口真实百分比）`,
    ...(est !== null ? [`粗略参考: 按标准图约 ${est} 张（非官方精确数，随分辨率/步数变化；NAI 4.5 不扣此额度）`] : []),
    `恢复进度: ${anlasRecoverText(t)}`,
  ];
  if (multi) lines.push("点击切换查看其它 Token");
  return lines.join("\n");
}

function setTextIfChanged(node, key, text) {
  if (!node) return;
  if (node.dataset[key] === text) return;
  node.dataset[key] = text;
  node.textContent = text;
}

function syncRefreshButtons() {
  const btns = [desktopSlot?.refreshBtn, mobileSlot?.refreshBtn].filter(Boolean);
  for (const btn of btns) {
    btn.disabled = anlasRefreshing;
    setTextIfChanged(btn, "anlasBtnText", anlasRefreshing ? "刷新中…" : "🔄 刷新");
  }
}

function renderTokenListInto(container, list, slot, { emptyText = "" } = {}) {
  if (!container) return;
  if (!list.length) {
    if (emptyText) {
      if (slot.sig !== "__empty__") {
        slot.sig = "__empty__";
        container.replaceChildren(el("div", { class: "anlas-empty muted", text: emptyText }));
      }
    } else {
      container.replaceChildren();
      slot.sig = "";
    }
    return;
  }

  const sig = list.map((t) => `${t.index ?? 0}:${t.token || ""}`).join("|");
  if (sig !== slot.sig || container.childElementCount === 0) {
    slot.sig = sig;
    container.replaceChildren(
      ...list.map((t) => {
        const item = el("div", { class: "anlas-item" }, [
          el("div", { class: "anlas-item-top" }, [
            el("span", { class: "anlas-status" }),
            el("span", { class: "anlas-item-name", text: t.token || "Token" }),
            el("span", { class: "anlas-item-val" }),
            el("span", { class: "anlas-item-recover" }),
          ]),
          el("div", { class: "anlas-bar" }, [
            el("div", { class: "anlas-bar-fill" }),
          ]),
          el("div", { class: "anlas-item-est" }),
        ]);
        item.dataset.idx = String(t.index ?? 0);
        return item;
      }),
      el("div", { class: "anlas-note muted", text: "点数与用量 % 实时同步官方接口 · 张数仅为标准图粗略参考，NAI 4.5 免费尺寸不扣此额度" }),
    );
  }

  const rows = container.querySelectorAll(".anlas-item");
  list.forEach((t, i) => {
    const row = rows[i];
    if (!row) return;
    const idx = t.index ?? 0;
    const active = idx === anlasSelected;
    if (active !== row.classList.contains("active")) row.classList.toggle("active", active);

    const status = row.querySelector(".anlas-status");
    const title = t.active === true ? "订阅有效" : t.active === false ? "订阅无效/未激活" : "尚未查询";
    const statusText = anlasStatusText(t);
    setTextIfChanged(status, "anlasStatus", statusText);
    if (status && status.title !== title) status.title = title;

    const r = Number(t.remains);
    const val = Number.isFinite(Number(t.anlas)) && Number(t.anlas) >= 0
      ? `点数 ${Number(t.anlas)} · 用量 ${r}%`
      : "未查询到";
    const valEl = row.querySelector(".anlas-item-val");
    if (valEl && valEl.textContent !== val) valEl.textContent = val;

    const rec = anlasRecoverText(t);
    const recEl = row.querySelector(".anlas-item-recover");
    if (recEl && recEl.textContent !== rec) recEl.textContent = rec;

    const fill = row.querySelector(".anlas-bar-fill");
    if (fill) {
      const pct = Number.isFinite(r) ? Math.max(0, Math.min(100, r)) : 0;
      const rowLvl = anlasLevel(t);
      fill.style.width = `${pct}%`;
      fill.classList.toggle("anlas-ok", rowLvl === "ok");
      fill.classList.toggle("anlas-warn", rowLvl === "warn");
      fill.classList.toggle("anlas-low", rowLvl === "low");
    }

    const estEl = row.querySelector(".anlas-item-est");
    if (estEl) {
      const est = Number.isFinite(r) && r >= 0 ? Math.max(0, Math.round(r * 17)) : null;
      const estText = est !== null ? `粗略参考：按 NAI 5 标准图约 ${est} 张（非官方精确数，随分辨率/步数变化）` : "";
      if (estEl.textContent !== estText) estEl.textContent = estText;
      estEl.style.display = estText ? "" : "none";
    }
  });
}

function renderAllSlots() {
  const list = anlasTokens;
  const cur = list.length ? (list.find((t) => (t.index ?? 0) === anlasSelected) || list[0]) : null;
  if (cur) anlasSelected = cur.index ?? 0;

  // 1. 桌面端输出区徽标 + 下拉
  if (desktopSlot?.badge?.isConnected) {
    const badge = desktopSlot.badge;
    if (!cur) {
      setTextIfChanged(badge, "anlasBadge", "点数: --");
      badge.classList.remove("anlas-ok", "anlas-warn", "anlas-low");
      badge.title = "未配置 Token, 无法查询剩余点数 / 用量";
    } else {
      setTextIfChanged(badge, "anlasBadge", `${anlasStatusText(cur)} ${anlasEntryText(cur)}`);
      const lvl = anlasLevel(cur);
      badge.classList.toggle("anlas-ok", lvl === "ok");
      badge.classList.toggle("anlas-warn", lvl === "warn");
      badge.classList.toggle("anlas-low", lvl === "low");
      badge.title = anlasTooltipText(cur, list.length > 1);
    }
    renderTokenListInto(desktopSlot.menu, list, desktopSlot);
  }

  // 2. 移动端顶栏胶囊 + 下拉面板
  if (mobileSlot?.badge?.isConnected) {
    const pill = mobileSlot.badge;
    if (!cur) {
      setTextIfChanged(pill, "anlasPill", "⚡--");
      pill.classList.remove("anlas-ok", "anlas-warn", "anlas-low");
      pill.title = "未配置 Token, 无法查询剩余点数 / 用量";
    } else {
      setTextIfChanged(pill, "anlasPill", anlasCompactText(cur));
      const lvl = anlasLevel(cur);
      pill.classList.toggle("anlas-ok", lvl === "ok");
      pill.classList.toggle("anlas-warn", lvl === "warn");
      pill.classList.toggle("anlas-low", lvl === "low");
      pill.title = anlasTooltipText(cur, list.length > 1);
    }
    renderTokenListInto(mobileSlot.listEl, list, mobileSlot, {
      emptyText: "未配置 Token，请在「配置设置」填写后点刷新",
    });
  }
}

function ensureGlobalBindings() {
  if (!busBound) {
    busBound = true;
    bus.on("anlas:update", updateAnlasBadges);
  }
  if (!outsideBound) {
    outsideBound = true;
    document.addEventListener("click", (e) => {
      if (desktopSlot?.wrap && !desktopSlot.wrap.contains(e.target)) {
        toggleDesktopAnlasMenu(false);
      }
      if (mobileSlot?.menu && !mobileSlot.menu.hidden) {
        if (!mobileSlot.menu.contains(e.target) && !mobileSlot.badge?.contains(e.target)) {
          closeMobileAnlasMenu();
        }
      }
    });
  }
}

export function toggleDesktopAnlasMenu(force) {
  if (!desktopSlot?.menu) return;
  const open = force !== undefined ? force : desktopSlot.menu.hidden;
  desktopSlot.menu.hidden = !open;
  desktopSlot.badge?.classList.toggle("open", open);
  if (open) updateAnlasBadges();
}

export function closeMobileAnlasMenu() {
  if (!mobileSlot?.menu) return;
  mobileSlot.menu.hidden = true;
  mobileSlot.badge?.classList.remove("open");
  mobileSlot.badge?.setAttribute("aria-expanded", "false");
}

export function toggleMobileAnlasMenu(force) {
  if (!mobileSlot?.menu) return;
  const open = force !== undefined ? force : mobileSlot.menu.hidden;
  mobileSlot.menu.hidden = !open;
  mobileSlot.badge?.classList.toggle("open", open);
  mobileSlot.badge?.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    mobileSlot.onOpen?.();
    updateAnlasBadges();
  }
}

/** 挂接桌面端「输出图片」卡片右上角的额度徽标与刷新按钮 */
export function mountDesktopAnlas({ wrap, badge, menu, refreshBtn }) {
  ensureGlobalBindings();
  desktopSlot = { wrap, badge, menu, refreshBtn, sig: "" };
  badge.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleDesktopAnlasMenu();
  });
  menu.addEventListener("click", (e) => {
    const item = e.target.closest(".anlas-item");
    if (!item) return;
    anlasSelected = Number(item.dataset.idx) || 0;
    toggleDesktopAnlasMenu(false);
    renderAllSlots();
  });
  refreshBtn.addEventListener("click", refreshAnlasNow);
  syncRefreshButtons();
  renderAllSlots();
  updateAnlasBadges();
}

/** 初始化移动端顶栏额度胶囊与弹出面板 (全局常驻, 跨页面实时同步) */
export function initMobileAnlasBar({ onOpen } = {}) {
  ensureGlobalBindings();
  const badge = document.getElementById("mobile-anlas-toggle");
  const menu = document.getElementById("mobile-anlas-menu");
  if (!badge || !menu) return;

  const refreshBtn = el("button", {
    class: "btn btn-sm anlas-refresh",
    type: "button",
    text: "🔄 刷新",
    title: "立即重新查询剩余点数 / 用量 (会真实请求 NovelAI)",
  });
  const head = el("div", { class: "anlas-menu-head" }, [
    el("span", { class: "anlas-menu-title", text: "⚡ 剩余点数 / 用量" }),
    refreshBtn,
  ]);
  const listEl = el("div", { class: "anlas-menu-list" });
  menu.replaceChildren(head, listEl);

  mobileSlot = { badge, menu, listEl, refreshBtn, onOpen, sig: "" };

  badge.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMobileAnlasMenu();
  });
  listEl.addEventListener("click", (e) => {
    const item = e.target.closest(".anlas-item");
    if (!item) return;
    anlasSelected = Number(item.dataset.idx) || 0;
    closeMobileAnlasMenu();
    renderAllSlots();
  });
  refreshBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    refreshAnlasNow();
  });

  syncRefreshButtons();
  renderAllSlots();
  updateAnlasBadges();
}

/** 从后端读取缓存的剩余点数/用量快照并同步到所有 UI 挂点 */
export async function updateAnlasBadges() {
  try {
    const res = await fetch("/api/anlas");
    const data = await res.json();
    const list = Array.isArray(data.tokens) ? data.tokens : [];
    anlasTokens = list;

    // 启动查询尚未完成 (全部为 -1 哨兵值): 短暂自动重试; 查询完成后后端也会推送 anlas:update 主动刷新
    const ready = list.some((t) => Number(t.anlas) >= 0);
    if (!list.length || ready) {
      if (anlasRetryTimer) { clearTimeout(anlasRetryTimer); anlasRetryTimer = 0; }
      anlasRetryCount = 0;
    } else if (anlasRetryCount < 10) {
      anlasRetryCount++;
      if (!anlasRetryTimer) {
        anlasRetryTimer = setTimeout(() => { anlasRetryTimer = 0; updateAnlasBadges(); }, 3000);
      }
    }
    renderAllSlots();
  } catch {}
}

/** 手动重查全部 Token 的剩余点数 / 用量 (真实请求 NovelAI) */
export async function refreshAnlasNow() {
  if (anlasRefreshing) return;
  anlasRefreshing = true;
  syncRefreshButtons();
  try {
    const data = await post("/api/anlas/refresh");
    const list = Array.isArray(data?.tokens) ? data.tokens : [];
    anlasTokens = list;
    renderAllSlots();
    if (!list.length) {
      toast("未配置 Token, 无法查询剩余点数 / 用量", "warning");
    } else if (!list.some((t) => Number(t.anlas) >= 0)) {
      toast("刷新完成, 但仍未查询到点数 —— 检查设置里的「⚡ 跳过剩余点数/用量计算」或 Token 是否有效", "warning");
    } else {
      toast(`剩余点数 / 用量已刷新 (${list.length} 个 Token)`, "success");
    }
  } catch (e) {
    toast("刷新剩余点数失败: " + (e?.message || e), "error");
  } finally {
    anlasRefreshing = false;
    syncRefreshButtons();
  }
}
