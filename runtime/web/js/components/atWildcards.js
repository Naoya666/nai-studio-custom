// ============================================================
// @ 快捷插入 (直连原装 Wildcards 卡片库 + 提示词收藏库, 零重复维护)
//   - 在正/负面提示词输入框里敲 @ 立刻弹出个人卡片与收藏词条联想
//   - 支持按卡片名 / 分类名 / 中文译文 / 标签内容实时搜索
//   - 单行卡片默认直接展开词条 (便于胶囊调权/屏蔽); 多行抽卡包默认插 <分类:卡片名>
//   - 按 Shift+Enter 或点右侧「🎲」强制插 <分类:卡片名>; 点「📄」强制展开内容
// ============================================================
import { el, clear, toast } from "../ui.js";
import { get, imageUrl } from "../api.js";

let cacheItems = [];
let cacheAt = 0;
let inflight = null;
const CACHE_TTL_MS = 30_000;

async function loadIndex(force = false) {
  const now = Date.now();
  if (!force && cacheItems.length && now - cacheAt < CACHE_TTL_MS) {
    return cacheItems;
  }
  if (inflight && !force) return inflight;

  inflight = (async () => {
    const out = [];
    // 1) 读取原装 Wildcards 全部分类与卡片
    try {
      const typesRes = await get("/api/wildcards/types");
      const types = Array.isArray(typesRes?.types) ? typesRes.types : [];
      const cardLists = await Promise.all(
        types.map((t) =>
          get(`/api/wildcards/${encodeURIComponent(t)}/cards`)
            .then((r) => ({ type: t, cards: Array.isArray(r?.cards) ? r.cards : [] }))
            .catch(() => ({ type: t, cards: [] }))
        )
      );
      for (const { type, cards } of cardLists) {
        for (const c of cards) {
          const preview = String(c.tags || "").replace(/\s+/g, " ").trim();
          out.push({
            kind: "card",
            type,
            name: c.name,
            title: c.name,
            category: type,
            preview,
            cover: c.has_cover && c.cover ? imageUrl(c.cover) : "",
            token: `<${type}:${c.name}>`,
            searchKey: `${type} ${c.name} ${preview}`.toLowerCase(),
          });
        }
        if (cards.length > 1) {
          out.push({
            kind: "random",
            type,
            name: "随机",
            title: `${type} · 随机抽卡`,
            category: type,
            preview: `每次生图从「${type}」(${cards.length}张卡) 中随机抽 1 张`,
            cover: "",
            token: `<${type}:随机>`,
            searchKey: `${type} 随机 random 抽卡`.toLowerCase(),
          });
        }
      }
    } catch { /* ignore */ }

    // 2) 读取原装提示词库里的个人收藏
    try {
      const libRes = await get("/api/prompt-library");
      const libItems = Array.isArray(libRes?.items) ? libRes.items : [];
      for (const it of libItems) {
        const text = String(it.text || "").trim();
        if (!text) continue;
        const zh = String(it.zh || "").trim();
        const cat = String(it.category || "收藏").trim();
        out.push({
          kind: "fav",
          title: zh || (text.length > 36 ? text.slice(0, 36) + "…" : text),
          category: cat,
          preview: text,
          text,
          cover: "",
          searchKey: `${cat} ${zh} ${text}`.toLowerCase(),
        });
      }
    } catch { /* ignore */ }

    cacheItems = out;
    cacheAt = Date.now();
    return cacheItems;
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/** 提取光标前的 @查询 区间: 返回 { start, end, query } 或 null */
function matchAtQuery(ta) {
  const pos = ta.selectionStart ?? 0;
  if (ta.selectionEnd !== pos) return null;
  const before = ta.value.slice(0, pos);
  const m = /(?:^|[\s,，\n])@([^\s,，\n@]*)$/.exec(before);
  if (!m) return null;
  const query = m[1];
  const atIdx = pos - query.length - 1;
  return { start: atIdx, end: pos, query };
}

/** 将选中内容替换掉光标前的 @query, 自动补好逗号衔接 */
function replaceAtRange(ta, range, insertText) {
  const val = ta.value;
  const left = val.slice(0, range.start);
  const right = val.slice(range.end);
  const cleanInsert = String(insertText || "").trim();
  if (!cleanInsert) return;

  // 若右侧还有非空内容且不是以逗号/换行开头, 自动补 ", "
  const needRightComma = right.length > 0 && !/^\s*[,，\n]/.test(right);
  const tail = needRightComma ? ", " : "";
  const nextVal = left + cleanInsert + tail + right;
  const nextPos = left.length + cleanInsert.length + tail.length;

  ta.dataset.suggestSkip = "1";
  ta.value = nextVal;
  ta.selectionStart = ta.selectionEnd = nextPos;
  ta.focus();
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * 给提示词 textarea 挂载 @ 快捷插入菜单 (直连原装 Wildcards 卡片库与提示词收藏)
 * @param {HTMLTextAreaElement} ta
 * @param {HTMLElement} wrap (.ta-box 容器)
 */
export function wireAtWildcards(ta, wrap) {
  const menu = el("div", { class: "at-menu hidden" });
  const head = el("div", { class: "at-head" });
  const headTitle = el("span", { class: "at-head-title", text: "🃏 @快捷插入（Wildcards 卡片 / 收藏）" });
  const refreshBtn = el("button", {
    type: "button",
    class: "at-refresh-btn",
    text: "🔄 刷新",
    title: "重新读取最新的 Wildcards 卡片与收藏词条",
  });
  head.append(headTitle, refreshBtn);

  const listEl = el("div", { class: "at-list" });
  const foot = el("div", {
    class: "at-foot",
    text: "↑↓ 选择 · Enter 插入 · Shift+Enter 插 <抽卡标签> · Esc 关闭",
  });
  menu.append(head, listEl, foot);
  wrap.append(menu);

  let isOpen = false;
  let composing = false;
  let filtered = [];
  let active = 0;
  let currentRange = null;

  function hide() {
    if (!isOpen) return;
    isOpen = false;
    menu.classList.add("hidden");
    currentRange = null;
  }

  function setActive(idx) {
    if (!filtered.length) { active = -1; return; }
    active = ((idx % filtered.length) + filtered.length) % filtered.length;
    const rows = listEl.querySelectorAll(".at-item");
    rows.forEach((r, i) => r.classList.toggle("active", i === active));
    rows[active]?.scrollIntoView({ block: "nearest" });
  }

  async function pickItem(item, forceMode = "auto") {
    if (!item || !currentRange) return;
    const range = { ...currentRange };
    hide();

    if (item.kind === "fav") {
      replaceAtRange(ta, range, item.text);
      return;
    }
    if (item.kind === "random" || forceMode === "token") {
      replaceAtRange(ta, range, item.token);
      return;
    }
    // Wildcards 卡片: 读取完整内容; 单行默认展开词条, 多行默认插 <分类:卡片名>
    try {
      const res = await get(`/api/wildcards/${encodeURIComponent(item.type)}/${encodeURIComponent(item.name)}`);
      const full = String(res?.tags || "").trim();
      const nonEmptyLines = full.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (forceMode === "expand") {
        const expanded = nonEmptyLines.join(", ");
        replaceAtRange(ta, range, expanded || item.token);
      } else if (nonEmptyLines.length === 1) {
        replaceAtRange(ta, range, nonEmptyLines[0]);
      } else {
        // 多行抽卡包插入 <分类:卡片名>
        replaceAtRange(ta, range, item.token);
        if (nonEmptyLines.length > 1) {
          toast(`已插入多行抽卡包 ${item.token}（每次生图随机抽 1 行） 🎲`, "info", 2600);
        }
      }
    } catch {
      replaceAtRange(ta, range, item.token);
    }
  }

  function renderList(query) {
    clear(listEl);
    const q = String(query || "").trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    filtered = cacheItems.filter((it) => words.every((w) => it.searchKey.includes(w))).slice(0, 30);

    if (!filtered.length) {
      listEl.append(
        el("div", {
          class: "at-empty",
          text: cacheItems.length
            ? `未找到匹配「@${query}」的卡片或收藏`
            : "还没有 Wildcards 卡片或收藏，可先点上方「🃏 Wildcards」新建",
        })
      );
      active = -1;
      return;
    }

    filtered.forEach((it, idx) => {
      const iconNode = it.cover
        ? el("img", { class: "at-thumb", src: it.cover, alt: it.title, decoding: "async" })
        : el("span", {
            class: "at-thumb at-thumb-ico",
            text: it.kind === "fav" ? "⭐" : it.kind === "random" ? "🎲" : "🃏",
          });

      const bindPickTap = (node, onPick) => {
        let sx = 0, sy = 0, touchDown = false;
        node.addEventListener("pointerdown", (e) => {
          markMenuInteracting();
          if (e.pointerType === "mouse") {
            e.preventDefault();
            e.stopPropagation();
            onPick(e);
            return;
          }
          touchDown = true;
          sx = e.clientX;
          sy = e.clientY;
        });
        node.addEventListener("pointerup", (e) => {
          if (!touchDown) return;
          touchDown = false;
          if (Math.hypot(e.clientX - sx, e.clientY - sy) < 8) {
            e.preventDefault();
            e.stopPropagation();
            onPick(e);
          }
        });
        node.addEventListener("pointercancel", () => { touchDown = false; });
      };

      let subActs = null;
      if (it.kind === "card") {
        const bTok = el("button", { type: "button", class: "at-mini-act", text: "🎲", title: `插入抽卡标签 ${it.token}` });
        const bExp = el("button", { type: "button", class: "at-mini-act", text: "📄", title: "直接展开插入全部标签文本" });
        bindPickTap(bTok, () => pickItem(it, "token"));
        bindPickTap(bExp, () => pickItem(it, "expand"));
        subActs = el("div", { class: "at-item-acts" }, [bTok, bExp]);
      }

      const row = el("div", { class: "at-item" + (idx === 0 ? " active" : "") }, [
        iconNode,
        el("div", { class: "at-item-body" }, [
          el("div", { class: "at-item-top" }, [
            el("span", { class: "at-item-title", text: it.title }),
            el("span", { class: "at-cat-pill", text: it.category }),
          ]),
          it.preview ? el("div", { class: "at-item-preview", text: it.preview }) : null,
        ]),
        subActs,
      ]);

      row.addEventListener("mouseenter", () => setActive(idx));
      bindPickTap(row, (e) => {
        if (e.target instanceof Element && e.target.closest(".at-mini-act")) return;
        pickItem(it, e.shiftKey ? "token" : "auto");
      });
      listEl.append(row);
    });
    active = 0;
  }

  let menuInteracting = false;
  let menuInteractTimer = null;
  function markMenuInteracting() {
    menuInteracting = true;
    clearTimeout(menuInteractTimer);
    menuInteractTimer = setTimeout(() => { menuInteracting = false; }, 380);
  }
  menu.addEventListener("touchstart", markMenuInteracting, { passive: true });
  listEl.addEventListener("scroll", markMenuInteracting, { passive: true });

  function clampMenuHeight() {
    const vv = window.visualViewport;
    if (!vv) return;
    const rect = menu.getBoundingClientRect();
    const avail = Math.max(120, Math.floor((vv.offsetTop + vv.height) - rect.top - 52));
    listEl.style.maxHeight = Math.min(280, avail) + "px";
  }

  async function sync(forceReload = false) {
    if (composing || document.activeElement !== ta) { hide(); return; }
    const m = matchAtQuery(ta);
    if (!m) { hide(); return; }
    currentRange = m;
    if (!isOpen) {
      isOpen = true;
      menu.classList.remove("hidden");
    }
    clampMenuHeight();
    if (!cacheItems.length || forceReload) {
      clear(listEl);
      listEl.append(el("div", { class: "at-empty", text: "正在读取 Wildcards 卡片与收藏..." }));
      await loadIndex(forceReload);
      if (!isOpen) return;
      const again = matchAtQuery(ta);
      if (!again) { hide(); return; }
      currentRange = again;
    }
    renderList(currentRange.query);
    clampMenuHeight();
  }

  refreshBtn.addEventListener("pointerdown", (e) => {
    markMenuInteracting();
    e.preventDefault();
    e.stopPropagation();
    sync(true);
  });

  ta.addEventListener("compositionstart", () => { composing = true; });
  ta.addEventListener("compositionend", () => { composing = false; sync(); });
  ta.addEventListener("input", () => sync());
  ta.addEventListener("click", () => sync());
  ta.addEventListener("blur", () => setTimeout(() => { if (!menuInteracting) hide(); }, 220));

  // 捕获阶段抢先接管上下键 / 回车 / Tab / Esc, 避免与 Danbooru 补全冲突
  ta.addEventListener("keydown", (e) => {
    if (!isOpen || composing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault(); e.stopImmediatePropagation();
      setActive(active + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault(); e.stopImmediatePropagation();
      setActive(active - 1);
    } else if (e.key === "Enter" || e.key === "Tab") {
      if (active >= 0 && filtered[active]) {
        e.preventDefault(); e.stopImmediatePropagation();
        pickItem(filtered[active], e.shiftKey ? "token" : "auto");
      }
    } else if (e.key === "Escape") {
      e.preventDefault(); e.stopImmediatePropagation();
      hide();
    }
  }, true);
}
