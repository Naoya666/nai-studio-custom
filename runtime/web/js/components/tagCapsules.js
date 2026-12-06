// ============================================================
// 双语 Tag 胶囊编辑器 (正/负面提示词输入框下方)
//   - 离线 + 自动在线补翻: 先查 /api/suggest/translate (32 万本地词库 + 缓存),
//     未命中的短标签与自然语言段自动后台调 /api/translate 并永久缓存
//   - 智能识别自然语言段落 (含 NAI 5 Text: 段与英文长句), 整段展示不拆碎
//   - 三种操作模式: ⚖️ 调权 / 👁️ 屏蔽 (单击即原位屏蔽) / 🗑️ 删除 (单击即删)
//   - 智能防遮挡悬浮操作条: 首行/左侧胶囊绝不裁切也不遮挡文字
//   - 调权默认输出 NAI V4/V4.5/V5 标准权重语法 1.2::tag:: (兼容解析 {tag} / [tag] / (tag:1.2))
//   - 原位屏蔽以注释保存在输入框原位, 提交生成时通过 stripMutedTags() 自动剔除
// ============================================================
import { el, clear, toast, wireAutocomplete, isCoarsePointer } from "../ui.js";
import { post } from "../api.js";
import { tidyCleanDedupe, tidyNormalizeWeights, tidyArtistsOnly, tidyStripStyle } from "./promptTidy.js?v=20261206m";

const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const BREAK_TOKEN = "\n";

// 模块级中文译文缓存 (跨正/负面提示词共享)
const zhCache = new Map();
// 已尝试过在线翻译的键 (避免失败项反复自动请求; 点手动「🌐 补翻」可重试)
const onlineTried = new Set();

function normKey(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, "_");
}

function getCachedZh(content) {
  const c = String(content || "").trim();
  if (!c) return "";
  const k1 = normKey(c);
  if (zhCache.has(k1)) return zhCache.get(k1) || "";
  if (/^artist:\s*/i.test(c)) {
    const bare = normKey(c.replace(/^artist:\s*/i, ""));
    if (zhCache.has(bare)) return zhCache.get(bare) || "";
  }
  return "";
}

function hasCachedKey(content) {
  const c = String(content || "").trim();
  if (!c) return true;
  const k1 = normKey(c);
  if (zhCache.has(k1)) return true;
  if (/^artist:\s*/i.test(c)) {
    const bare = normKey(c.replace(/^artist:\s*/i, ""));
    if (zhCache.has(bare)) return true;
  }
  return false;
}

/** 判断一整行是否为自然语言段落 (NAI V5 Text: 段或英文长句描述), 避免被逗号拆成碎块 */
function isProseLine(rawLine) {
  let s = String(rawLine || "").trim();
  if (!s) return false;
  const cm = /^\/\*([\s\S]*)\*\/$/.exec(s);
  if (cm) s = cm[1].trim();
  if (!s) return false;

  if (/^text\s*:/i.test(s)) return true;
  if (s.includes("::")) return false;
  if (s.length >= 45 && /[.!?]\s+[A-Z\u4e00-\u9fff]/.test(s)) return true;
  if (s.length >= 50 && /[.!?]$/.test(s) && s.includes(" ")) return true;
  if (!s.includes(",") && s.length >= 40 && s.split(/\s+/).length >= 6) return true;
  if (s.length >= 90) {
    const parts = s.split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 0) {
      const avg = parts.reduce((acc, x) => acc + x.length, 0) / parts.length;
      if (avg >= 38) return true;
    }
  }
  return false;
}

/** 将提示词拆分为 token 列表: { kind: "tag"|"break"|"prose", raw } */
export function splitPromptTags(value) {
  const s = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!s.trim()) return [];
  const out = [];
  let buf = "";
  let depth = 0;
  let wDepth = 0;
  let inComment = false;
  let inChoice = false;
  const openWeightRe = /^-?\d*\.?\d+::/;
  const lines = s.split("\n");

  const flushBuf = () => {
    const t = buf.trim();
    if (t) out.push({ kind: "tag", raw: t });
    buf = "";
  };

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (li > 0 && depth === 0 && wDepth === 0 && !inComment && !inChoice) {
      flushBuf();
      out.push({ kind: "break", raw: BREAK_TOKEN });
    } else if (li > 0) {
      buf += "\n";
    }

    if (depth === 0 && wDepth === 0 && !inComment && !inChoice && isProseLine(line)) {
      flushBuf();
      const trimmed = line.trim();
      if (trimmed) out.push({ kind: "prose", raw: trimmed });
      continue;
    }

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1];

      if (!inComment && ch === "/" && next === "*") {
        inComment = true;
        buf += "/*";
        i++;
        continue;
      }
      if (inComment) {
        if (ch === "*" && next === "/") {
          inComment = false;
          buf += "*/";
          i++;
        } else {
          buf += ch;
        }
        continue;
      }

      if (ch === "|" && next === "|") {
        inChoice = !inChoice;
        buf += "||";
        i++;
        continue;
      }

      if ((ch >= "0" && ch <= "9") || ch === "." || (ch === "-" && ((next >= "0" && next <= "9") || next === "."))) {
        const m = openWeightRe.exec(line.slice(i));
        if (m) {
          wDepth++;
          buf += m[0];
          i += m[0].length - 1;
          continue;
        }
      }
      if (wDepth > 0 && ch === ":" && next === ":") {
        wDepth--;
        buf += "::";
        i++;
        continue;
      }

      if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
      else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);

      if (ch === "," && depth === 0 && wDepth === 0 && !inChoice) {
        flushBuf();
      } else {
        buf += ch;
      }
    }
  }
  flushBuf();

  const cleaned = [];
  let breakRun = 0;
  for (const item of out) {
    if (item.kind === "break") {
      if (!cleaned.length) continue;
      breakRun++;
      if (breakRun <= 2) cleaned.push(item);
    } else {
      breakRun = 0;
      cleaned.push(item);
    }
  }
  while (cleaned.length && cleaned[cleaned.length - 1].kind === "break") cleaned.pop();
  return cleaned;
}

/** token 列表 -> 提示词文本 */
export function joinPromptTags(tokens) {
  let text = "";
  let needSep = false;
  for (const item of tokens) {
    if (item.kind === "break") {
      text += "\n";
      needSep = false;
      continue;
    }
    const raw = String(item.raw || "").trim();
    if (!raw) continue;
    text += (needSep ? ", " : "") + raw;
    needSep = true;
  }
  return text;
}

/** 解析单个标签: 是否屏蔽 / 核心内容 / 权重 / 类型 */
export function parseTag(raw) {
  let s = String(raw || "").trim();
  let muted = false;
  const cm = /^\/\*([\s\S]*)\*\/$/.exec(s);
  if (cm) {
    muted = true;
    s = cm[1].trim();
  }

  let content = s;
  let weight = 1;
  let syntax = "plain";

  let m = /^(-?\d*\.?\d+)::([\s\S]*?)::$/.exec(s);
  if (m) {
    content = m[2].trim();
    weight = parseFloat(m[1]);
    syntax = "nai";
  } else if ((m = /^(-?\d*\.?\d+)::([\s\S]+)$/.exec(s))) {
    content = m[2].trim();
    weight = parseFloat(m[1]);
    syntax = "nai";
  } else if ((m = /^(\{+)([\s\S]+?)(\}+)$/.exec(s)) && m[1].length === m[3].length) {
    content = m[2].trim();
    weight = Number(Math.pow(1.05, m[1].length).toFixed(2));
    syntax = "brace";
  } else if ((m = /^(\[+)([\s\S]+?)(\]+)$/.exec(s)) && m[1].length === m[3].length) {
    content = m[2].trim();
    weight = Number(Math.pow(1 / 1.05, m[1].length).toFixed(2));
    syntax = "bracket";
  } else if ((m = /^\(([^()]+):(-?\d*\.?\d+)\)$/.exec(s))) {
    content = m[1].trim();
    weight = parseFloat(m[2]);
    syntax = "paren";
  }

  if (!Number.isFinite(weight)) weight = 1;
  const isArtist = /^(?:artist:|by\s+)/i.test(content);
  const isTextSection = /^text\s*:/i.test(content);
  return { content, weight, muted, syntax, isArtist, isTextSection };
}

// 序列化标签为 NAI V4/V4.5/V5 标准格式, 屏蔽态使用注释包裹
export function formatTag({ content, weight = 1, muted = false }) {
  const c = String(content || "").trim();
  if (!c) return "";
  const w = Math.abs(weight - 1) < 0.005 ? 1 : Math.round(weight * 100) / 100;
  const core = w === 1 ? c : `${w}::${c}::`;
  return muted ? `/*${core}*/` : core;
}

/** 快速检测提示词是否包含屏蔽标签 */
export function hasMutedTags(text) {
  return /\/\*[\s\S]*?\*\//.test(String(text || ""));
}

// 生成提交专用: 剔除所有原位屏蔽注释标签, 保留其余原文
export function stripMutedTags(text) {
  const s = String(text ?? "");
  if (!hasMutedTags(s)) return s;
  const tokens = splitPromptTags(s);
  const kept = tokens.filter((item) => {
    if (item.kind === "break") return true;
    return !parseTag(item.raw).muted;
  });
  const finalTokens = [];
  let breakRun = 0;
  for (const item of kept) {
    if (item.kind === "break") {
      if (!finalTokens.length) continue;
      breakRun++;
      if (breakRun <= 2) finalTokens.push(item);
    } else {
      breakRun = 0;
      finalTokens.push(item);
    }
  }
  while (finalTokens.length && finalTokens[finalTokens.length - 1].kind === "break") finalTokens.pop();
  return joinPromptTags(finalTokens);
}

/** 拆分长自然语言段为单句以便免费翻译接口稳定并发翻译 */
function splitSentences(text) {
  const cleaned = String(text || "").replace(/^text\s*:\s*/i, "").trim();
  if (!cleaned) return [];
  if (cleaned.length <= 240) return [cleaned];
  const parts = cleaned.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : [cleaned];
}

function shouldAutoTranslateTag(p, isProse) {
  const c = p.content;
  if (!c || CJK_RE.test(c)) return false;
  if (!isProse && (p.isArtist || c.startsWith("<") || c.startsWith("__") || c.startsWith("||") || /^\d+$/.test(c))) return false;
  return true;
}

/**
 * 为提示词 textarea 挂载双语 Tag 胶囊编辑面板
 * @param {HTMLTextAreaElement} ta
 * @param {{ fit?: Function, storageKey?: string }} opts
 */
export function attachTagCapsules(ta, opts = {}) {
  const fit = typeof opts.fit === "function" ? opts.fit : () => {};
  const openKey = opts.storageKey ? `anr-tag-capsules-open-${opts.storageKey}` : "anr-tag-capsules-open";

  let isOpen = true;
  try {
    const saved = localStorage.getItem(openKey);
    if (saved === "0") isOpen = false;
  } catch { /* ignore */ }

  let mode = "weight"; // "weight" | "mute" | "delete"
  let suppressInput = false;
  let syncTimer = null;
  let autoTransTimer = null;
  let dragIdx = -1;
  let dropIdx = -1;
  let onlineBusy = false;
  let hoverIdx = -1;
  let hideOpsTimer = null;

  const panel = el("div", { class: "tc-panel" });

  // ---- 顶部工具条 ----
  const toggleArrow = el("span", { class: "tc-arrow", text: isOpen ? "▾" : "▸" });
  const countBadge = el("span", { class: "tc-count", text: "0" });
  const mutedBadge = el("span", { class: "tc-muted-badge hidden" });
  const toggleBtn = el("button", {
    type: "button",
    class: "tc-toggle-btn",
    title: "展开或收起双语标签胶囊",
  }, [toggleArrow, el("span", { text: "💊 胶囊" }), countBadge, mutedBadge]);

  const modeButtons = new Map();
  const modeWrap = el("div", { class: "tc-modes" });
  const MODE_DEFS = [
    { id: "weight", label: "⚖️ 调权", title: "默认模式: 悬停浮出调权/屏蔽/删除条，点权重数字归 1，双击编辑，拖拽排序" },
    { id: "mute", label: "👁️ 屏蔽", title: "快捷屏蔽模式: 单击任意胶囊即可原位屏蔽/恢复（不删词，生图自动跳过）" },
    { id: "delete", label: "🗑️ 删除", title: "快捷删除模式: 单击任意胶囊立即删除" },
  ];
  for (const def of MODE_DEFS) {
    const b = el("button", {
      type: "button",
      class: "tc-mode-btn" + (def.id === mode ? " active" : ""),
      text: def.label,
      title: def.title,
    });
    b.addEventListener("click", () => {
      mode = def.id;
      for (const [k, btn] of modeButtons) btn.classList.toggle("active", k === mode);
      list.dataset.mode = mode;
      hideFloatOps();
    });
    modeButtons.set(def.id, b);
    modeWrap.append(b);
  }

  const translateBtn = el("button", {
    type: "button",
    class: "tc-util-btn",
    text: "🌐 补翻",
    title: "在线补充翻译所有缺失译文的标签与自然语言段落（结果会自动缓存）",
  });
  const unmuteAllBtn = el("button", {
    type: "button",
    class: "tc-util-btn tc-util-warn hidden",
    text: "♻️ 取消屏蔽",
    title: "一键恢复全部已屏蔽的标签",
  });

  // ---- 🪄 提示词整理小魔杖下拉菜单 (含最多 10 步撤销) ----
  const undoStack = [];
  const tidyWrap = el("div", { class: "tc-tidy-wrap" });
  const tidyBtn = el("button", {
    type: "button",
    class: "tc-util-btn",
    text: "🪄 整理 ▾",
    title: "提示词整理小魔杖：一键清洗去重 / 统一权重 / 提取画师 / 剥离画风",
  });
  const tidyMenu = el("div", { class: "tc-tidy-menu hidden" });
  const helpers = { splitPromptTags, joinPromptTags, parseTag, formatTag };

  function closeTidyMenu() {
    tidyMenu.classList.add("hidden");
  }

  function applyTidyResult(fn) {
    closeTidyMenu();
    const before = ta.value;
    const res = fn(before, helpers);
    if (!res.changed) {
      toast(res.message, "info");
      return;
    }
    undoStack.push(before);
    if (undoStack.length > 10) undoStack.shift();
    updateUndoItem();
    suppressInput = true;
    ta.value = res.text;
    fit();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    suppressInput = false;
    render();
    toast(res.message, "success", 3600);
  }

  const TIDY_ACTIONS = [
    { icon: "🧹", title: "清洗并去重", desc: "规整逗号与空格，自动删掉重复词", fn: tidyCleanDedupe },
    { icon: "⚖️", title: "统一 NAI 权重", desc: "将 {} / [] / (:) 转为 1.2::词::", fn: tidyNormalizeWeights },
    { icon: "🎨", title: "只提取画师串", desc: "仅保留 artist: / by 画师标签", fn: tidyArtistsOnly },
    { icon: "🖼️", title: "剥离画风留主体", desc: "去掉画师、质量词与年代词", fn: tidyStripStyle },
  ];

  for (const act of TIDY_ACTIONS) {
    const item = el("button", { type: "button", class: "tc-tidy-item" }, [
      el("span", { class: "tc-tidy-ico", text: act.icon }),
      el("span", { class: "tc-tidy-meta" }, [
        el("span", { class: "tc-tidy-title", text: act.title }),
        el("span", { class: "tc-tidy-desc", text: act.desc }),
      ]),
    ]);
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      applyTidyResult(act.fn);
    });
    tidyMenu.append(item);
  }

  const undoTitleEl = el("span", { class: "tc-tidy-title", text: "撤销上次整理" });
  const undoItem = el("button", { type: "button", class: "tc-tidy-item tc-tidy-undo", disabled: true }, [
    el("span", { class: "tc-tidy-ico", text: "↩️" }),
    el("span", { class: "tc-tidy-meta" }, [
      undoTitleEl,
      el("span", { class: "tc-tidy-desc", text: "一键恢复整理前的提示词" }),
    ]),
  ]);
  function updateUndoItem() {
    undoItem.disabled = undoStack.length === 0;
    undoTitleEl.textContent = undoStack.length > 0 ? `撤销上次整理 (${undoStack.length})` : "撤销上次整理";
  }
  undoItem.addEventListener("click", (e) => {
    e.stopPropagation();
    closeTidyMenu();
    if (!undoStack.length) return;
    const prev = undoStack.pop();
    updateUndoItem();
    suppressInput = true;
    ta.value = prev;
    fit();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    suppressInput = false;
    render();
    toast("已撤销上次整理 ↩️", "info");
  });
  tidyMenu.append(el("div", { class: "tc-tidy-sep" }), undoItem);

  tidyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = tidyMenu.classList.contains("hidden");
    // 关闭页面上其他可能展开的整理菜单
    document.querySelectorAll(".tc-tidy-menu:not(.hidden)").forEach((m) => m.classList.add("hidden"));
    if (opening) {
      updateUndoItem();
      tidyMenu.classList.remove("hidden");
    }
  });
  document.addEventListener("click", (e) => {
    if (!tidyMenu.classList.contains("hidden") && !tidyWrap.contains(e.target)) closeTidyMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !tidyMenu.classList.contains("hidden")) closeTidyMenu();
  });
  tidyWrap.append(tidyBtn, tidyMenu);

  const rightTools = el("div", { class: "tc-tools" }, [modeWrap, tidyWrap, translateBtn, unmuteAllBtn]);
  const bar = el("div", { class: "tc-bar" }, [toggleBtn, rightTools]);

  // ---- 胶囊容器 ----
  const list = el("div", { class: "tc-list" });
  list.dataset.mode = mode;

  // ---- 面板级智能防裁切悬浮操作条 ----
  const fBtnMinus = el("button", {
    type: "button",
    class: "tc-op",
    text: "−",
    title: "降低权重 −0.1（按住 Shift −0.05，NAI 官方标准语法）",
  });
  const fBtnPlus = el("button", {
    type: "button",
    class: "tc-op",
    text: "+",
    title: "增加权重 +0.1（按住 Shift +0.05，建议 0.7~1.5）",
  });
  const fBtnMute = el("button", {
    type: "button",
    class: "tc-op",
    text: "🙈",
    title: "原位屏蔽/恢复（保留位置，生图跳过）",
  });
  const fBtnLeft = el("button", {
    type: "button",
    class: "tc-op tc-touch-op",
    text: "◀",
    title: "向左移动一位",
  });
  const fBtnRight = el("button", {
    type: "button",
    class: "tc-op tc-touch-op",
    text: "▶",
    title: "向右移动一位",
  });
  const fBtnEdit = el("button", {
    type: "button",
    class: "tc-op tc-touch-op",
    text: "✎",
    title: "编辑此标签",
  });
  const fBtnDel = el("button", {
    type: "button",
    class: "tc-op tc-op-del",
    text: "×",
    title: "删除此标签",
  });
  const floatOps = el("div", { class: "tc-float-ops hidden" }, [fBtnLeft, fBtnRight, fBtnMinus, fBtnPlus, fBtnEdit, fBtnMute, fBtnDel]);

  function moveTagBy(idx, delta) {
    const tokens = splitPromptTags(ta.value);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= tokens.length) return;
    const [moved] = tokens.splice(idx, 1);
    tokens.splice(target, 0, moved);
    commitTokens(tokens, target);
  }

  function hideFloatOps() {
    clearTimeout(hideOpsTimer);
    hoverIdx = -1;
    floatOps.classList.add("hidden");
  }

  function scheduleHideFloatOps() {
    clearTimeout(hideOpsTimer);
    hideOpsTimer = setTimeout(hideFloatOps, 140);
  }

  function showFloatOpsFor(chipEl, idx, parsed, isProse) {
    if (mode !== "weight" || chipEl.classList.contains("tc-editing")) return;
    clearTimeout(hideOpsTimer);
    hoverIdx = idx;
    const allowWeight = !isProse && !parsed.isTextSection;
    fBtnMinus.classList.toggle("hidden", !allowWeight);
    fBtnPlus.classList.toggle("hidden", !allowWeight);
    fBtnMute.textContent = parsed.muted ? "👁" : "🙈";
    fBtnMute.classList.toggle("tc-op-active", !!parsed.muted);
    fBtnMute.title = parsed.muted ? "取消屏蔽（恢复生效）" : "原位屏蔽（保留位置，生图跳过）";

    floatOps.classList.remove("hidden");
    const panelRect = panel.getBoundingClientRect();
    const chipRect = chipEl.getBoundingClientRect();
    const opsW = floatOps.offsetWidth || 92;
    const opsH = floatOps.offsetHeight || 26;

    const top = chipRect.top - panelRect.top - opsH - 4;
    let left = isProse
      ? (chipRect.right - panelRect.left - opsW - 4)
      : (chipRect.left - panelRect.left + (chipRect.width - opsW) / 2);
    left = Math.max(4, Math.min(panelRect.width - opsW - 4, left));

    floatOps.style.top = `${Math.round(top)}px`;
    floatOps.style.left = `${Math.round(left)}px`;
  }

  floatOps.addEventListener("mouseenter", () => clearTimeout(hideOpsTimer));
  floatOps.addEventListener("mouseleave", scheduleHideFloatOps);
  floatOps.addEventListener("dblclick", (e) => e.stopPropagation());

  fBtnLeft.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    if (idx >= 0) moveTagBy(idx, -1);
  });
  fBtnRight.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    if (idx >= 0) moveTagBy(idx, +1);
  });
  fBtnEdit.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    const chipEl = list.querySelector(`.tc-chip[data-idx="${idx}"]`);
    hideFloatOps();
    if (chipEl && idx >= 0) startInlineEdit(chipEl, idx);
  });
  fBtnMinus.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    if (idx >= 0) adjustWeight(idx, e.shiftKey ? -0.05 : -0.1, true);
  });
  fBtnPlus.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    if (idx >= 0) adjustWeight(idx, e.shiftKey ? +0.05 : +0.1, true);
  });
  fBtnMute.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    if (idx >= 0) toggleMute(idx, true);
  });
  fBtnDel.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = hoverIdx;
    hideFloatOps();
    if (idx >= 0) removeAt(idx);
  });

  // 触控模式下点到胶囊和悬浮条之外时收起悬浮条
  document.addEventListener("pointerdown", (e) => {
    if (floatOps.classList.contains("hidden")) return;
    if (e.target instanceof Element && (floatOps.contains(e.target) || e.target.closest(".tc-chip"))) return;
    hideFloatOps();
  });

  list.addEventListener("scroll", hideFloatOps, { passive: true });

  panel.append(bar, list, floatOps);

  function applyOpenState() {
    panel.classList.toggle("tc-collapsed", !isOpen);
    toggleArrow.textContent = isOpen ? "▾" : "▸";
    rightTools.classList.toggle("hidden", !isOpen);
    list.classList.toggle("hidden", !isOpen);
    if (!isOpen) hideFloatOps();
    try { localStorage.setItem(openKey, isOpen ? "1" : "0"); } catch { /* ignore */ }
  }

  toggleBtn.addEventListener("click", () => {
    isOpen = !isOpen;
    applyOpenState();
    if (isOpen) render();
  });

  function commitTokens(tokens, keepHoverIdx = -1) {
    const scrollTop = list.scrollTop;
    const nextVal = joinPromptTags(tokens);
    suppressInput = true;
    ta.value = nextVal;
    fit();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    suppressInput = false;
    render();
    list.scrollTop = scrollTop;
    if (keepHoverIdx >= 0) {
      const nextChip = list.querySelector(`.tc-chip[data-idx="${keepHoverIdx}"]`);
      const curToks = splitPromptTags(ta.value);
      if (nextChip && curToks[keepHoverIdx]) {
        showFloatOpsFor(nextChip, keepHoverIdx, parseTag(curToks[keepHoverIdx].raw), curToks[keepHoverIdx].kind === "prose");
      } else {
        hideFloatOps();
      }
    } else {
      hideFloatOps();
    }
  }

  function mutateAt(idx, updater, keepHover = false) {
    const tokens = splitPromptTags(ta.value);
    if (idx < 0 || idx >= tokens.length) return;
    const res = updater(tokens[idx], tokens);
    if (res === null) {
      tokens.splice(idx, 1);
      commitTokens(tokens, -1);
      return;
    }
    if (res !== undefined) {
      tokens[idx] = res;
    }
    commitTokens(tokens, keepHover ? idx : -1);
  }

  function adjustWeight(idx, delta, keepHover = false) {
    mutateAt(idx, (tok) => {
      if (tok.kind !== "tag") return tok;
      const p = parseTag(tok.raw);
      if (p.isTextSection) return tok;
      let nextW = Math.round((p.weight + delta) * 100) / 100;
      nextW = Math.max(0.1, Math.min(5, nextW));
      if (Math.abs(nextW - 1) < 0.005) nextW = 1;
      return { ...tok, raw: formatTag({ content: p.content, weight: nextW, muted: p.muted }) };
    }, keepHover);
  }

  function resetWeight(idx) {
    mutateAt(idx, (tok) => {
      if (tok.kind !== "tag") return tok;
      const p = parseTag(tok.raw);
      return { ...tok, raw: formatTag({ content: p.content, weight: 1, muted: p.muted }) };
    });
  }

  function toggleMute(idx, keepHover = false) {
    mutateAt(idx, (tok) => {
      if (tok.kind === "break") return tok;
      const p = parseTag(tok.raw);
      const rawTrim = tok.raw.trim();
      if (p.muted) {
        const unwrapped = rawTrim.replace(/^\/\*/, "").replace(/\*\/$/, "").trim();
        return { ...tok, raw: unwrapped };
      }
      return { ...tok, raw: `/*${rawTrim}*/` };
    }, keepHover);
  }

  function removeAt(idx) {
    mutateAt(idx, () => null);
  }

  unmuteAllBtn.addEventListener("click", () => {
    const tokens = splitPromptTags(ta.value);
    let restored = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].kind === "break") continue;
      if (parseTag(tokens[i].raw).muted) {
        tokens[i] = { ...tokens[i], raw: tokens[i].raw.trim().replace(/^\/\*/, "").replace(/\*\/$/, "").trim() };
        restored++;
      }
    }
    if (restored > 0) {
      commitTokens(tokens);
      toast(`已恢复 ${restored} 个屏蔽标签 ✅`, "success");
    }
  });

  /** 批量调用 /api/translate 补充翻译缺失标签与自然语言段落 */
  async function runOnlineTranslate(tokens, { manual = false } = {}) {
    if (onlineBusy) return;
    const shortMissing = [];
    const proseItems = [];
    const seen = new Set();

    for (const tok of tokens) {
      if (tok.kind === "break") continue;
      const isProse = tok.kind === "prose";
      const p = parseTag(tok.raw);
      if (!shouldAutoTranslateTag(p, isProse)) continue;
      if (getCachedZh(p.content)) continue;
      const k = normKey(p.content);
      if (!manual && onlineTried.has(k)) continue;
      if (seen.has(k)) continue;
      seen.add(k);

      if (isProse) {
        proseItems.push({ content: p.content, key: k, sentences: splitSentences(p.content) });
      } else {
        shortMissing.push(p.content);
      }
    }

    const reqTags = [];
    const reqSeen = new Set();
    const pushReq = (s) => {
      const k = normKey(s);
      if (!s || reqSeen.has(k)) return;
      reqSeen.add(k);
      reqTags.push(s);
    };
    for (const t of shortMissing.slice(0, 40)) pushReq(t);
    for (const pi of proseItems.slice(0, 6)) {
      for (const sent of pi.sentences) pushReq(sent);
    }

    if (!reqTags.length) {
      if (manual) toast("当前全部标签与段落都已有中文译文 ✅", "info");
      return;
    }

    for (const t of shortMissing.slice(0, 40)) onlineTried.add(normKey(t));
    for (const pi of proseItems.slice(0, 6)) onlineTried.add(pi.key);

    onlineBusy = true;
    translateBtn.textContent = "🌐 补翻中...";
    translateBtn.disabled = true;
    try {
      const res = await post("/api/translate", { tags: reqTags.slice(0, 100) });
      const map = res?.translations || {};
      let hit = 0;
      for (const t of shortMissing.slice(0, 40)) {
        const zh = map[t] || "";
        if (zh) {
          zhCache.set(normKey(t), zh);
          hit++;
        }
      }
      for (const pi of proseItems.slice(0, 6)) {
        const joined = pi.sentences.map((sent) => map[sent] || "").filter(Boolean).join(" ");
        if (joined) {
          zhCache.set(pi.key, joined);
          hit++;
        }
      }
      patchTranslationsInDom();
      if (manual) {
        toast(hit > 0 ? `已补充翻译 ${hit} 项 ✅` : "暂未获取到更多新译文", hit > 0 ? "success" : "info");
      }
    } catch (e) {
      if (manual) toast("在线翻译失败: " + e.message, "error");
    } finally {
      onlineBusy = false;
      translateBtn.textContent = "🌐 补翻";
      translateBtn.disabled = false;
    }
  }

  translateBtn.addEventListener("click", () => {
    runOnlineTranslate(splitPromptTags(ta.value), { manual: true });
  });

  function startInlineEdit(chipEl, idx) {
    hideFloatOps();
    const tokens = splitPromptTags(ta.value);
    const tok = tokens[idx];
    if (!tok || tok.kind === "break") return;
    const p = parseTag(tok.raw);

    clear(chipEl);
    chipEl.classList.add("tc-editing");
    chipEl.draggable = false;
    const input = tok.kind === "prose"
      ? el("textarea", { class: "tc-input tc-input-prose", rows: 3, value: p.content })
      : el("input", { class: "tc-input", value: p.content, placeholder: "输入标签，回车保存" });
    chipEl.append(input);
    const ac = tok.kind === "prose" ? null : wireAutocomplete(input, chipEl, { comma: false });

    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      try { ac?.close?.(); } catch { /* ignore */ }
      if (!save) { render(); return; }
      const nextContent = input.value.trim();
      if (!nextContent) {
        removeAt(idx);
        return;
      }
      mutateAt(idx, (cur) => ({
        ...cur,
        raw: formatTag({ content: nextContent, weight: tok.kind === "prose" ? 1 : p.weight, muted: p.muted }),
      }));
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (tok.kind !== "prose" || e.ctrlKey)) { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => setTimeout(() => {
      if (input.dataset.suggestPicking === "1") return;
      finish(true);
    }, 150));
    input.focus();
    input.select();
  }

  function startAddChip(addEl) {
    hideFloatOps();
    const inputChip = el("div", { class: "tc-chip tc-editing tc-add-editing" });
    const input = el("input", { class: "tc-input", placeholder: "输入标签回车 (逗号可加多个)" });
    inputChip.append(input);
    const ac = wireAutocomplete(input, inputChip, { comma: false });

    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      try { ac?.close?.(); } catch { /* ignore */ }
      const rawAdd = save ? input.value.trim() : "";
      if (!rawAdd) { render(); return; }
      const added = splitPromptTags(rawAdd);
      if (!added.length) { render(); return; }
      const tokens = splitPromptTags(ta.value);
      commitTokens([...tokens, ...added]);
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => setTimeout(() => {
      if (input.dataset.suggestPicking === "1") return;
      finish(true);
    }, 150));
    addEl.replaceWith(inputChip);
    input.focus();
  }

  function patchTranslationsInDom() {
    if (list.querySelector(".tc-editing")) return;
    list.querySelectorAll(".tc-chip[data-content]").forEach((chip) => {
      const content = chip.dataset.content || "";
      const zh = getCachedZh(content);
      const zhEl = chip.querySelector(".tc-zh");
      if (zhEl) {
        zhEl.textContent = zh;
        zhEl.classList.toggle("tc-zh-empty", !zh);
      }
    });
  }

  let fetchSeq = 0;
  async function fetchMissingTranslations(tokens) {
    const missing = [];
    const seen = new Set();
    for (const tok of tokens) {
      if (tok.kind === "break") continue;
      const isProse = tok.kind === "prose";
      const p = parseTag(tok.raw);
      if (!p.content || p.content.startsWith("<") || p.content.startsWith("__") || CJK_RE.test(p.content)) continue;
      if (isProse) {
        if (!hasCachedKey(p.content)) {
          for (const sent of splitSentences(p.content)) {
            const ks = normKey(sent);
            if (!seen.has(ks) && !zhCache.has(ks)) { seen.add(ks); missing.push(sent); }
          }
        }
        continue;
      }
      if (hasCachedKey(p.content)) continue;
      const k = normKey(p.content);
      if (!seen.has(k)) {
        seen.add(k);
        missing.push(p.content);
      }
      if (/^artist:\s*/i.test(p.content)) {
        const bare = p.content.replace(/^artist:\s*/i, "").trim();
        const kb = normKey(bare);
        if (bare && !zhCache.has(kb) && !seen.has(kb)) {
          seen.add(kb);
          missing.push(bare);
        }
      }
    }

    const seq = ++fetchSeq;
    if (missing.length) {
      try {
        const res = await post("/api/suggest/translate", { tags: missing.slice(0, 300) });
        const map = res?.translations || {};
        for (const tag of missing.slice(0, 300)) {
          zhCache.set(normKey(tag), map[tag] || "");
        }
        for (const tok of tokens) {
          if (tok.kind !== "prose") continue;
          const p = parseTag(tok.raw);
          const sents = splitSentences(p.content);
          const zhParts = sents.map((s) => zhCache.get(normKey(s)) || "").filter(Boolean);
          if (zhParts.length === sents.length && zhParts.length > 0) {
            zhCache.set(normKey(p.content), zhParts.join(" "));
          }
        }
        if (seq === fetchSeq) patchTranslationsInDom();
      } catch { /* 本地词库查询失败时静默降级 */ }
    }

    if (seq === fetchSeq) {
      clearTimeout(autoTransTimer);
      autoTransTimer = setTimeout(() => {
        if (seq === fetchSeq && isOpen) {
          runOnlineTranslate(tokens, { manual: false });
        }
      }, 260);
    }
  }

  function makeChip(tok, idx) {
    if (tok.kind === "break") {
      const br = el("span", {
        class: "tc-break-pill",
        title: "换行符（删除模式下单击可移除）",
        text: "↵",
      });
      br.addEventListener("click", () => {
        if (mode === "delete") removeAt(idx);
      });
      return br;
    }

    const isProse = tok.kind === "prose";
    const p = parseTag(tok.raw);
    const zh = getCachedZh(p.content);

    const cls = ["tc-chip"];
    if (isProse) cls.push("tc-prose");
    if (p.muted) cls.push("tc-muted");
    else if (p.isTextSection) cls.push("tc-textsec");
    else if (p.isArtist) cls.push("tc-artist");
    else if (p.weight > 1) cls.push("tc-up");
    else if (p.weight < 1) cls.push("tc-down");

    const tipParts = [p.content];
    if (zh) tipParts.push(zh);
    if (p.muted) tipParts.push("【已屏蔽 · 生图时不生效】");
    tipParts.push(isProse ? "自然语言整段保留 · 双击编辑 · 屏蔽模式单击可整段跳过" : "支持 NAI 标准加权 (推荐 0.7~1.5) · 双击编辑 · 拖拽排序");

    const chip = el("div", {
      class: cls.join(" "),
      "data-idx": String(idx),
      "data-content": p.content,
      title: tipParts.join("\n"),
    });

    const wBadge = (!isProse && p.weight !== 1)
      ? el("span", {
          class: "tc-w" + (p.weight < 1 ? " tc-w-down" : ""),
          text: `×${p.weight}`,
          title: "单击重置权重为 1.0",
          onclick: (e) => {
            if (mode !== "weight") return;
            e.stopPropagation();
            resetWeight(idx);
          },
        })
      : null;

    const badgeNode = isProse
      ? el("span", { class: "tc-prose-badge", text: p.isTextSection ? "📝 V5 文本段" : "📝 自然语言" })
      : (p.muted ? el("span", { class: "tc-tag-ico", text: "🚫" }) : (p.isArtist ? el("span", { class: "tc-tag-ico", text: "🎨" }) : null));

    const topRow = el("div", { class: "tc-row" }, [
      badgeNode,
      el("span", { class: isProse ? "tc-en tc-en-prose" : "tc-en", text: p.content }),
      wBadge,
    ]);

    const zhLine = el("div", {
      class: (isProse ? "tc-zh tc-zh-prose" : "tc-zh") + (zh ? "" : " tc-zh-empty"),
      text: zh,
    });

    chip.append(topRow, zhLine);

    chip.addEventListener("mouseenter", () => { if (!isCoarsePointer()) showFloatOpsFor(chip, idx, p, isProse); });
    chip.addEventListener("mouseleave", () => { if (!isCoarsePointer()) scheduleHideFloatOps(); });

    chip.addEventListener("click", (e) => {
      if (e.target instanceof Element && e.target.closest(".tc-input")) return;
      if (mode === "mute") {
        e.preventDefault();
        toggleMute(idx);
      } else if (mode === "delete") {
        e.preventDefault();
        removeAt(idx);
      } else if (isCoarsePointer() && mode === "weight") {
        // 触控设备单击打开/关闭浮动操作条 (替代悬停 + 双击 + 拖拽)
        if (hoverIdx === idx && !floatOps.classList.contains("hidden")) {
          hideFloatOps();
        } else {
          showFloatOpsFor(chip, idx, p, isProse);
        }
      }
    });

    chip.addEventListener("dblclick", (e) => {
      if (mode !== "weight") return;
      if (e.target instanceof Element && (e.target.closest(".tc-w") || e.target.closest(".tc-input"))) return;
      e.stopPropagation();
      startInlineEdit(chip, idx);
    });

    chip.draggable = true;
    chip.addEventListener("dragstart", (e) => {
      hideFloatOps();
      dragIdx = idx;
      dropIdx = -1;
      chip.classList.add("tc-dragging");
      try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(idx)); } catch { /* ignore */ }
    });
    chip.addEventListener("dragend", () => {
      dragIdx = -1;
      dropIdx = -1;
      chip.classList.remove("tc-dragging");
      list.querySelectorAll(".tc-drop-before").forEach((n) => n.classList.remove("tc-drop-before"));
    });

    return chip;
  }

  list.addEventListener("dragover", (e) => {
    if (dragIdx < 0) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const items = [...list.querySelectorAll(".tc-chip[data-idx]")];
    let targetEl = null;
    let targetIdx = -1;
    for (const item of items) {
      const k = Number(item.dataset.idx);
      if (k === dragIdx) continue;
      const r = item.getBoundingClientRect();
      const past = r.bottom <= e.clientY + 2
        || (e.clientY >= r.top && e.clientY <= r.bottom && r.left + r.width / 2 <= e.clientX);
      if (!past) {
        targetEl = item;
        targetIdx = k;
        break;
      }
    }
    list.querySelectorAll(".tc-drop-before").forEach((n) => n.classList.remove("tc-drop-before"));
    if (targetEl) {
      dropIdx = targetIdx;
      targetEl.classList.add("tc-drop-before");
    } else {
      dropIdx = splitPromptTags(ta.value).length;
      const addEl = list.querySelector(".tc-add");
      if (addEl) addEl.classList.add("tc-drop-before");
    }
  });

  list.addEventListener("drop", (e) => {
    if (dragIdx < 0) return;
    e.preventDefault();
    const from = dragIdx;
    const to = dropIdx;
    dragIdx = -1;
    dropIdx = -1;
    const tokens = splitPromptTags(ta.value);
    if (to < 0 || to === from || from >= tokens.length) { render(); return; }
    const [moved] = tokens.splice(from, 1);
    const dest = to > from ? to - 1 : to;
    if (dest >= tokens.length) tokens.push(moved);
    else tokens.splice(dest, 0, moved);
    commitTokens(tokens);
  });

  function render() {
    const tokens = splitPromptTags(ta.value);
    const tagTokens = tokens.filter((t) => t.kind !== "break");
    const mutedCount = tagTokens.filter((t) => parseTag(t.raw).muted).length;

    countBadge.textContent = String(tagTokens.length);
    if (mutedCount > 0) {
      mutedBadge.textContent = `${mutedCount} 已屏蔽`;
      mutedBadge.classList.remove("hidden");
      unmuteAllBtn.classList.remove("hidden");
    } else {
      mutedBadge.classList.add("hidden");
      unmuteAllBtn.classList.add("hidden");
    }

    if (!isOpen) return;
    clear(list);

    if (!tagTokens.length) {
      list.append(el("span", { class: "tc-empty", text: "输入提示词后自动生成双语胶囊，支持调权 / 屏蔽 / 删除" }));
    } else {
      tokens.forEach((tok, idx) => list.append(makeChip(tok, idx)));
    }

    const addBtn = el("button", {
      type: "button",
      class: "tc-chip tc-add",
      text: "＋ 添加",
      title: "直接添加新标签（回车确认，逗号分隔多个）",
    });
    addBtn.addEventListener("click", () => startAddChip(addBtn));
    list.append(addBtn);

    fetchMissingTranslations(tokens);
  }

  ta.addEventListener("input", () => {
    if (suppressInput) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(render, 180);
  });

  applyOpenState();
  render();

  return {
    node: panel,
    sync: () => { clearTimeout(syncTimer); render(); },
  };
}
