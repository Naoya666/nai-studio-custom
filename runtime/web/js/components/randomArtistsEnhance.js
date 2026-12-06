// ============================================================
// 随机画风插件增强:
//   - 🎲 单次生成张数选择器 (默认 4 张, 避免无限连抽烧额度)
//   - ◀ / ▶ 本轮盲盒历史前后切换 + 可点缩略图条
//   - 🔒 锁定画师 / 🚫 拉黑画师 (连抽中下一张立即生效 + 自动查中文词典翻译)
//   - 💾 一键存为画风预设 (自动绑定当前选中图的预览封面)
// ============================================================
import { $$, el, clear, toast, bus, wildcardsButton } from "../ui.js";
import { post, imageUrl } from "../api.js";
import { attachTagCapsules, stripMutedTags } from "./tagCapsules.js?v=20261206m";
import { wireAtWildcards } from "./atWildcards.js?v=20261206m";
import { openDanbooruModal } from "./danbooruModal.js?v=20261206m";
import { openPoseWearModal } from "./posewearModal.js?v=20261206m";

export { stripMutedTags };

const PLUGIN_ID = "anr_plugin_random_artists";
const zhCache = new Map();

/** 归一化画师名用于去重与匹配（剥离 artist: 前缀、权重、括号、首尾逗号与空白） */
export function normArtistName(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^[+-]?\d+(?:\.\d+)?::/, "").replace(/::$/, "");
  while ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^[,，\s]+|[,，\s]+$/g, "");
  s = s.replace(/^artist:\s*/i, "");
  return s.trim();
}

export function artistKey(raw) {
  return normArtistName(raw).toLowerCase().replace(/\s+/g, " ");
}

/** 从随机画风产出的 artists_string 拆出独立画师/风格标签（跳过 year_202X） */
export function parseArtistsFromPrompt(promptText) {
  const raw = String(promptText || "");
  if (!raw.trim()) return [];
  const out = [];
  const seen = new Set();
  const chunks = raw.replace(/::\s*,/g, ",").replace(/,\s*::/g, ",").split(/[,，\n]+/);
  for (const part of chunks) {
    const clean = normArtistName(part);
    if (!clean) continue;
    if (/^year[_\s]?\d{4}$/i.test(clean)) continue;
    const k = artistKey(clean);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
  }
  return out;
}

function parseLines(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const clean = normArtistName(line);
    if (!clean) continue;
    const k = artistKey(clean);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
  }
  return out;
}

function getFieldVal(fieldRegistry, id, fallback = "") {
  try {
    const ctrl = fieldRegistry.get(id);
    return ctrl ? ctrl.getValue() : fallback;
  } catch {
    return fallback;
  }
}

function setFieldVal(fieldRegistry, id, val) {
  const ctrl = fieldRegistry.get(id);
  if (!ctrl) return;
  try { ctrl.setValue(val); } catch {}
}

/** 批量查本地 32 万 Danbooru 中文词库（画师中文别名或风格词翻译） */
async function ensureTranslations(tags, onDone) {
  const missing = [];
  for (const t of tags) {
    const k = artistKey(t);
    if (!k || zhCache.has(k)) continue;
    missing.push(t);
    zhCache.set(k, ""); // 占位防并发重复请求
  }
  if (!missing.length) return;
  try {
    const res = await post("/api/suggest/translate", { tags: missing });
    const map = res?.translations || {};
    let changed = false;
    for (const t of missing) {
      const zh = String(map[t] || map[t.replace(/_/g, " ")] || map[t.replace(/ /g, "_")] || "").trim();
      if (zh) {
        zhCache.set(artistKey(t), zh);
        changed = true;
      }
    }
    if (changed && typeof onDone === "function") onDone();
  } catch {}
}

/** 立即将画师设置面板的表单值持久化到服务端 plugin_values.json */
async function persistArtistsPanel(fieldRegistry) {
  const values = {
    artists_area: getFieldVal(fieldRegistry, "artists_area", ""),
    add_artist: !!getFieldVal(fieldRegistry, "add_artist", false),
    locked_artists: getFieldVal(fieldRegistry, "locked_artists", ""),
    banned_artists: getFieldVal(fieldRegistry, "banned_artists", ""),
  };
  try {
    await post(`/api/plugin/${PLUGIN_ID}/artists/values`, { values });
  } catch (e) {
    toast("保存锁定/拉黑列表失败: " + e.message, "error");
  }
}

function getLockedList(fieldRegistry) {
  return parseLines(getFieldVal(fieldRegistry, "locked_artists", ""));
}

function getBannedList(fieldRegistry) {
  return parseLines(getFieldVal(fieldRegistry, "banned_artists", ""));
}

const listeners = new Set();
function notifyRaChanged() {
  for (const fn of listeners) {
    try { fn(); } catch {}
  }
}

async function toggleLockArtist(fieldRegistry, artistName) {
  const clean = normArtistName(artistName);
  if (!clean) return;
  const k = artistKey(clean);
  let locked = getLockedList(fieldRegistry);
  let banned = getBannedList(fieldRegistry);
  const exists = locked.some((x) => artistKey(x) === k);
  if (exists) {
    locked = locked.filter((x) => artistKey(x) !== k);
    toast(`🔓 已解锁画师「${clean}」`, "info", 2000);
  } else {
    locked.push(clean);
    banned = banned.filter((x) => artistKey(x) !== k);
    toast(`🔒 已锁定画师「${clean}」，后续盲盒将始终保留`, "success", 2400);
  }
  setFieldVal(fieldRegistry, "locked_artists", locked.join("\n"));
  setFieldVal(fieldRegistry, "banned_artists", banned.join("\n"));
  notifyRaChanged();
  await persistArtistsPanel(fieldRegistry);
}

async function toggleBanArtist(fieldRegistry, artistName) {
  const clean = normArtistName(artistName);
  if (!clean) return;
  const k = artistKey(clean);
  let locked = getLockedList(fieldRegistry);
  let banned = getBannedList(fieldRegistry);
  const exists = banned.some((x) => artistKey(x) === k);
  if (exists) {
    banned = banned.filter((x) => artistKey(x) !== k);
    toast(`✅ 已取消拉黑「${clean}」`, "info", 2000);
  } else {
    banned.push(clean);
    locked = locked.filter((x) => artistKey(x) !== k);
    toast(`🚫 已拉黑画师「${clean}」，后续盲盒不再抽到`, "warning", 2400);
  }
  setFieldVal(fieldRegistry, "locked_artists", locked.join("\n"));
  setFieldVal(fieldRegistry, "banned_artists", banned.join("\n"));
  notifyRaChanged();
  await persistArtistsPanel(fieldRegistry);
}

/** 在「生成预览」顶栏的「🚀 开始生成」按钮左侧插入紧凑的「🎲 数量」分段按钮组 */
export function attachRaCountControl(actRow, fieldRegistry) {
  const opts = [
    [1, "1张"],
    [2, "2张"],
    [4, "4张"],
    [6, "6张"],
    [8, "8张"],
    [0, "无限"],
  ];
  const btns = new Map();
  const group = el("div", { class: "ra-count-btns" });

  function paintActive(val) {
    for (const [v, b] of btns) b.classList.toggle("active", v === val);
  }

  function applyCount(n) {
    paintActive(n);
    const ctrl = fieldRegistry.get("generate_count");
    if (ctrl) {
      try { ctrl.setValue(n); } catch {}
      ctrl.node?.querySelectorAll("input, select").forEach((node) => {
        node.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
  }

  for (const [val, label] of opts) {
    const b = el("button", {
      type: "button",
      class: "ra-count-btn",
      text: label,
      title: val === 0 ? "无限连抽，直到手动点击停止" : `点击「开始生成」连续抽取 ${val} 张盲盒后自动停止`,
      onclick: () => applyCount(val),
    });
    btns.set(val, b);
    group.append(b);
  }

  function syncFromField() {
    const raw = getFieldVal(fieldRegistry, "generate_count", 4);
    const num = Number(raw);
    const v = Number.isFinite(num) ? num : 4;
    paintActive(btns.has(v) ? v : 4);
  }

  const wrap = el("div", { class: "ra-count-wrap" }, [
    el("span", { class: "ra-count-lbl", text: "🎲 抽图" }),
    group,
  ]);
  actRow.prepend(wrap);
  syncFromField();
  setTimeout(syncFromField, 600);
  setTimeout(syncFromField, 1800);
}

/** 渲染「生成预览」舞台顶部的锁定/拉黑画师实时状态栏 */
export function attachRaStatusBar(stage, fieldRegistry) {
  const bar = el("div", { class: "ra-status-bar" });
  stage.prepend(bar);

  function render() {
    if (!bar.isConnected) {
      listeners.delete(render);
      return;
    }
    const locked = getLockedList(fieldRegistry);
    const banned = getBannedList(fieldRegistry);
    clear(bar);

    const makeSection = (icon, title, list, cls, onRemove) => {
      const sec = el("div", { class: `ra-stat-sec ${cls}` });
      sec.append(el("span", { class: "ra-stat-lbl", text: `${icon} ${title} (${list.length})` }));
      if (!list.length) {
        sec.append(el("span", { class: "ra-stat-empty", text: "无" }));
      } else {
        const pills = el("div", { class: "ra-stat-pills" });
        for (const a of list) {
          const b = el("button", {
            type: "button",
            class: `ra-mini-pill ${cls}`,
            title: `点击移除「${a}」`,
          }, [
            el("span", { text: a }),
            el("span", { class: "ra-mini-x", text: "×" }),
          ]);
          b.addEventListener("click", () => onRemove(a));
          pills.append(b);
        }
        sec.append(pills);
      }
      return sec;
    };

    bar.append(
      makeSection("🔒", "锁定必留", locked, "is-lock", (a) => toggleLockArtist(fieldRegistry, a)),
      makeSection("🚫", "永久拉黑", banned, "is-ban", (a) => toggleBanArtist(fieldRegistry, a)),
    );
  }

  listeners.add(render);
  for (const id of ["locked_artists", "banned_artists"]) {
    const ctrl = fieldRegistry.get(id);
    const ta = ctrl?.node?.querySelector("textarea");
    if (ta && !ta.dataset.raBound) {
      ta.dataset.raBound = "1";
      ta.addEventListener("input", notifyRaChanged);
      ta.addEventListener("change", notifyRaChanged);
    }
  }
  render();
  setTimeout(render, 600);
  setTimeout(render, 1800);
}

/** 打开「一键存为画风预设」小弹窗 */
function openSaveProfileDialog({ promptText, imagePath, fieldRegistry }) {
  const artists = parseArtistsFromPrompt(promptText);
  const defaultName = artists.length
    ? `盲盒 · ${artists.slice(0, 3).join(" + ")}${artists.length > 3 ? " 等" : ""}`
    : `盲盒画风 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;

  const modelRaw = String(getFieldVal(fieldRegistry, "model", "nai-diffusion-5-full") || "nai-diffusion-5-full");
  const isV5 = modelRaw.startsWith("nai-diffusion-5");
  let samplerRaw = String(getFieldVal(fieldRegistry, "sampler", "") || "");
  if (!samplerRaw || samplerRaw === "随机") {
    samplerRaw = isV5 ? "k_dpmpp_2m_sde" : "k_euler_ancestral";
  }
  const stepsVal = Math.max(1, Math.min(50, Math.round(Number(getFieldVal(fieldRegistry, "steps", isV5 ? 23 : 28)) || 23)));
  const guidanceVal = Math.max(0, Math.min(10, Number(getFieldVal(fieldRegistry, "prompt_guidance", 6.5)) || 6.5));
  const rescaleVal = Math.max(0, Math.min(1, Number(getFieldVal(fieldRegistry, "prompt_guidance_rescale", 0)) || 0));
  const negRaw = String(getFieldVal(fieldRegistry, "artists_negative", "") || "").trim();

  const ov = el("div", { class: "db-overlay" });
  const nameIn = el("input", { type: "text", class: "db-search-input", value: defaultName, placeholder: "输入画风预设名称..." });
  const posTa = el("textarea", { rows: 3, class: "ra-save-ta", value: String(promptText || "").trim().replace(/[,，\s]+$/, "") });
  const coverCb = el("input", { type: "checkbox" });
  coverCb.checked = !!imagePath;
  const dualCb = el("input", { type: "checkbox" });
  dualCb.checked = true;

  const close = () => {
    ov.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
  document.addEventListener("keydown", onKey);

  const saveBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "💾 确认保存" });
  saveBtn.addEventListener("click", async () => {
    const finalName = nameIn.value.trim();
    if (!finalName) { toast("请输入画风预设名称", "warning"); nameIn.focus(); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = "⏳ 保存中...";
    try {
      await post("/api/studio-profiles", {
        name: finalName,
        positive: posTa.value.trim(),
        negative: negRaw,
        model: modelRaw,
        sampler: samplerRaw,
        steps: stepsVal,
        guidance: guidanceVal,
        rescale: rescaleVal,
        starred: false,
        dual_model: !!dualCb.checked,
      });
      if (coverCb.checked && imagePath) {
        try {
          await post("/api/studio-profiles/cover", { name: finalName, image_path: imagePath });
        } catch {}
      }
      bus.emit("studio-profiles:updated", { name: finalName });
      toast(`💾 已存为画风预设「${finalName}」${coverCb.checked && imagePath ? "（已绑定封面图）" : ""} ✅`, "success", 3600);
      close();
    } catch (e) {
      toast("保存画风预设失败: " + e.message, "error", 4000);
      saveBtn.disabled = false;
      saveBtn.textContent = "💾 确认保存";
    }
  });

  const dialog = el("div", { class: "ra-save-dialog" }, [
    el("div", { class: "ra-save-head" }, [
      el("span", { text: "💾 存为画风预设" }),
      el("button", { type: "button", class: "db-close-btn", text: "✕", onclick: close }),
    ]),
    el("div", { class: "ra-save-body" }, [
      el("label", { class: "ra-save-field" }, [el("span", { text: "预设名称" }), nameIn]),
      el("label", { class: "ra-save-field" }, [el("span", { text: "固定正面画风串（可微调）" }), posTa]),
      el("div", { class: "ra-save-opts" }, [
        imagePath ? el("label", { class: "db-chk" }, [coverCb, el("span", { text: "同时把这张盲盒图设为画风封面" })]) : null,
        el("label", { class: "db-chk" }, [dualCb, el("span", { text: "4.5 / 5 两版通用" })]),
      ]),
      el("div", { class: "ra-save-meta", text: `参数：${modelRaw} · ${samplerRaw} · ${stepsVal}步 · CFG ${guidanceVal}` }),
    ]),
    el("div", { class: "ra-save-foot" }, [
      el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "取消", onclick: close }),
      saveBtn,
    ]),
  ]);

  ov.append(dialog);
  document.body.append(ov);
  nameIn.focus();
  nameIn.select();
}

/** 在随机画风的 .plugin-preview 卡片内渲染: 本轮前后切换 + 缩略图条 + 交互式画师胶囊 + 一键存画风 */
export function updateRaPreviewTools(box, fieldRegistry, { promptText, imagePath } = {}) {
  if (!box) return;
  if (!Array.isArray(box._raHistory)) {
    box._raHistory = [];
    box._raIndex = -1;
  }
  const hist = box._raHistory;

  if (imagePath) {
    const fallbackP = String(promptText || box.dataset.raPrompt || box.querySelector(".preview-prompt")?.textContent || "");
    const existingIdx = hist.findIndex((x) => x.image === imagePath);
    if (existingIdx >= 0) {
      if (fallbackP) hist[existingIdx].prompt = fallbackP;
      if (box._raIndex < 0 || box._raIndex === hist.length - 1) box._raIndex = existingIdx;
    } else {
      const wasAtLatest = box._raIndex < 0 || box._raIndex === hist.length - 1;
      hist.push({ prompt: fallbackP, image: String(imagePath) });
      if (wasAtLatest) box._raIndex = hist.length - 1;
    }
  } else if (promptText !== undefined && promptText) {
    box.dataset.raPrompt = String(promptText);
  }

  let wrap = box.querySelector(".ra-tools-wrap");
  if (!wrap) {
    wrap = el("div", { class: "ra-tools-wrap" });
    box.append(wrap);
    const rerender = () => {
      if (!wrap.isConnected) {
        listeners.delete(rerender);
        return;
      }
      paint();
    };
    listeners.add(rerender);
    wrap._raPaint = paint;
  }

  function showIndex(idx) {
    if (!hist.length) return;
    const clamped = Math.max(0, Math.min(hist.length - 1, idx));
    box._raIndex = clamped;
    const item = hist[clamped];
    const imgEl = box.querySelector("img.plugin-preview-img");
    if (imgEl && item.image) imgEl.src = imageUrl(item.image);
    const pEl = box.querySelector(".preview-prompt");
    if (pEl) pEl.textContent = item.prompt || "";
    box.dataset.raPrompt = item.prompt || "";
    box.dataset.raImage = item.image || "";
    paint();
  }

  function paint() {
    const active = (box._raIndex >= 0 && box._raIndex < hist.length) ? hist[box._raIndex] : null;
    const curPrompt = active ? active.prompt : (box.dataset.raPrompt || "");
    const curImage = active ? active.image : (box.dataset.raImage || "");
    const artists = parseArtistsFromPrompt(curPrompt);

    // 异步补全词库里有的中文别名/翻译
    if (artists.length) {
      ensureTranslations(artists, () => {
        if (wrap.isConnected) paint();
      });
    }

    clear(wrap);

    // 1) 本轮历史前后切换栏 + 可点缩略图条（哪怕只有 1 张也显示张数进度，用户一眼看到抽了几张）
    if (hist.length > 0) {
      const targetCnt = Number(getFieldVal(fieldRegistry, "generate_count", 4));
      const totalLabel = targetCnt > 0 ? `第 ${box._raIndex + 1} / ${hist.length} 张（目标 ${targetCnt} 张）` : `第 ${box._raIndex + 1} / ${hist.length} 张（无限模式）`;
      const prevBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "◀ 上一张" });
      prevBtn.disabled = box._raIndex <= 0;
      prevBtn.addEventListener("click", () => showIndex(box._raIndex - 1));

      const nextBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "下一张 ▶" });
      nextBtn.disabled = box._raIndex >= hist.length - 1;
      nextBtn.addEventListener("click", () => showIndex(box._raIndex + 1));

      wrap.append(
        el("div", { class: "ra-hist-nav" }, [
          prevBtn,
          el("span", { class: "ra-hist-lbl", text: totalLabel }),
          nextBtn,
        ])
      );

      if (hist.length > 1) {
        const strip = el("div", { class: "ra-thumb-strip" });
        hist.forEach((h, i) => {
          const tb = el("button", {
            type: "button",
            class: "ra-thumb-btn" + (i === box._raIndex ? " active" : ""),
            title: `第 ${i + 1} 张: ${h.prompt}`,
          }, [
            el("img", { src: imageUrl(h.image), alt: `#${i + 1}`, loading: "lazy" }),
            el("span", { class: "ra-thumb-idx", text: String(i + 1) }),
          ]);
          tb.addEventListener("click", () => showIndex(i));
          strip.append(tb);
        });
        wrap.append(strip);
      }
    }

    if (!curPrompt.trim() && !artists.length) return;

    const lockedSet = new Set(getLockedList(fieldRegistry).map(artistKey));
    const bannedSet = new Set(getBannedList(fieldRegistry).map(artistKey));

    if (artists.length) {
      const pillsRow = el("div", { class: "ra-artist-pills" });
      for (const a of artists) {
        const k = artistKey(a);
        const rawZh = zhCache.get(k) || "";
        // 仅当词典返回真正包含中文的译名时才展示，避免出现 "maiqo Maiqo" / "rhasta rhasta" 这种无意义英文重复
        const zh = /[\u4e00-\u9fff]/.test(rawZh) ? rawZh : "";
        const isLocked = lockedSet.has(k);
        const isBanned = bannedSet.has(k);
        const pill = el("span", {
          class: `ra-artist-pill${isLocked ? " locked" : ""}${isBanned ? " banned" : ""}`,
          title: zh ? `${a}（${zh}）` : `${a}（画师英文笔名/ID，看图选喜欢的风格即可）`,
        }, [
          el("span", { class: "ra-artist-name", text: a }),
          zh ? el("span", { class: "ra-artist-zh", text: zh }) : null,
          el("button", {
            type: "button",
            class: `ra-act-ico${isLocked ? " active" : ""}`,
            text: isLocked ? "🔒" : "🔓",
            title: isLocked ? `已锁定「${a}」（点击解锁）` : `锁定「${a}」（下次盲盒必留）`,
            onclick: (e) => { e.stopPropagation(); toggleLockArtist(fieldRegistry, a); },
          }),
          el("button", {
            type: "button",
            class: `ra-act-ico${isBanned ? " active" : ""}`,
            text: "🚫",
            title: isBanned ? `已拉黑「${a}」（点击取消拉黑）` : `拉黑「${a}」（后续永不再抽）`,
            onclick: (e) => { e.stopPropagation(); toggleBanArtist(fieldRegistry, a); },
          }),
        ]);
        pillsRow.append(pill);
      }
      wrap.append(pillsRow);
    }

    const cleanPrompt = curPrompt.trim().replace(/[,，\s]+$/, "");
    const btnRow = el("div", { class: "ra-tool-actions" }, [
      el("button", {
        type: "button",
        class: "btn btn-primary btn-sm",
        text: "💾 一键存为画风预设",
        onclick: () => openSaveProfileDialog({ promptText: cleanPrompt, imagePath: curImage, fieldRegistry }),
      }),
      el("button", {
        type: "button",
        class: "btn btn-sm",
        text: "🎨 送去生图试跑",
        title: "填入「图片生成」页的画风固定正面框并切换过去试跑",
        onclick: () => {
          const negRaw = String(getFieldVal(fieldRegistry, "artists_negative", "") || "").trim();
          bus.emit("studio-profiles:apply-draft", { positive: cleanPrompt, negative: negRaw });
          $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.view === "generate"));
          $$(".view").forEach((v) => { v.style.display = "none"; });
          const genView = document.getElementById("view-generate");
          if (genView) genView.style.display = "block";
          toast("🎨 已将该盲盒画风填入生图页「固定正面提示词」", "success");
        },
      }),
      el("button", {
        type: "button",
        class: "btn btn-sm btn-ghost",
        text: "📋 复制画风串",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(cleanPrompt);
            toast("已复制画风串到剪贴板 ✅", "success", 2000);
          } catch {
            toast("复制失败，请手动选中复制", "warning");
          }
        },
      }),
    ]);
    wrap.append(btnRow);
  }

  // 若当前正在看历史旧图，不强行覆盖预览图；若在看最新图，确保大图与当前项同步
  if (hist.length > 0 && box._raIndex === hist.length - 1) {
    showIndex(box._raIndex);
  } else if (wrap._raPaint) {
    wrap._raPaint();
  } else {
    paint();
  }
}

/** 打开从任意图片（画廊/历史图）提取画风并存为画风预设的弹窗 */
export async function openSaveStyleFromImageDialog(imagePath) {
  if (!imagePath) { toast("请先选择图片", "warning"); return; }
  let info;
  try {
    info = await post("/api/studio-profiles/extract-style", { image_path: imagePath });
  } catch (e) {
    toast("读取图片画风信息失败: " + e.message, "error", 4000);
    return;
  }

  const stylePos = String(info.style_positive || "").trim();
  const fullPos = String(info.full_positive || "").trim();
  const negInit = String(info.negative_prompt || "").trim();
  const matched = Array.isArray(info.matched_artists) ? info.matched_artists : [];
  const defaultName = matched.length
    ? `盲盒画风 · ${matched.slice(0, 3).join(" + ")}${matched.length > 3 ? " 等" : ""}`
    : `图片画风 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;

  const modelRaw = String(info.model || "nai-diffusion-5-full");
  const isV5 = modelRaw.startsWith("nai-diffusion-5");
  const samplerRaw = String(info.sampler || (isV5 ? "k_dpmpp_2m_sde" : "k_euler_ancestral"));
  const stepsVal = Math.max(1, Math.min(50, Math.round(Number(info.steps) || (isV5 ? 23 : 28))));
  const guidanceVal = Math.max(0, Math.min(10, Number(info.guidance) || 6.5));
  const rescaleVal = Math.max(0, Math.min(1, Number(info.rescale) || 0));

  const ov = el("div", { class: "db-overlay", style: "z-index:10050;" });
  const nameIn = el("input", { type: "text", class: "db-search-input", value: defaultName, placeholder: "输入画风预设名称..." });
  const posTa = el("textarea", { rows: 3, class: "ra-save-ta", value: stylePos || fullPos });
  const negTa = el("textarea", { rows: 2, class: "ra-save-ta", value: negInit, placeholder: "固定负面提示词（可留空，不影响官方负面预设）" });

  const modeStyleBtn = el("button", {
    type: "button",
    class: "db-mini-chip" + (stylePos ? " active" : ""),
    text: stylePos ? `🎨 只留画师/画风串（已识别 ${matched.length} 位）` : "🎨 未识别出独立画师",
    onclick: () => {
      if (!stylePos) return;
      posTa.value = stylePos;
      modeStyleBtn.classList.add("active");
      modeFullBtn.classList.remove("active");
    },
  });
  modeStyleBtn.disabled = !stylePos;

  const modeFullBtn = el("button", {
    type: "button",
    class: "db-mini-chip" + (!stylePos ? " active" : ""),
    text: "📝 使用全图正面词",
    onclick: () => {
      posTa.value = fullPos;
      modeFullBtn.classList.add("active");
      modeStyleBtn.classList.remove("active");
    },
  });

  const coverCb = el("input", { type: "checkbox" });
  coverCb.checked = true;
  const dualCb = el("input", { type: "checkbox" });
  dualCb.checked = true;

  const close = () => {
    ov.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
  document.addEventListener("keydown", onKey);

  const saveBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "💾 确认存为画风预设" });
  saveBtn.addEventListener("click", async () => {
    const finalName = nameIn.value.trim();
    if (!finalName) { toast("请输入预设名称", "warning"); nameIn.focus(); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = "⏳ 保存中...";
    try {
      await post("/api/studio-profiles", {
        name: finalName,
        positive: posTa.value.trim(),
        negative: negTa.value.trim(),
        model: modelRaw,
        sampler: samplerRaw,
        steps: stepsVal,
        guidance: guidanceVal,
        rescale: rescaleVal,
        starred: false,
        dual_model: !!dualCb.checked,
      });
      if (coverCb.checked) {
        try { await post("/api/studio-profiles/cover", { name: finalName, image_path: imagePath }); } catch {}
      }
      bus.emit("studio-profiles:updated", { name: finalName });
      toast(`🎨 已将此图画风存为预设「${finalName}」${coverCb.checked ? "（含封面）" : ""} ✅`, "success", 3600);
      close();
    } catch (e) {
      toast("保存失败: " + e.message, "error", 4000);
      saveBtn.disabled = false;
      saveBtn.textContent = "💾 确认存为画风预设";
    }
  });

  const dialog = el("div", { class: "ra-save-dialog" }, [
    el("div", { class: "ra-save-head" }, [
      el("span", { text: "🎨 提取此图画风存为预设" }),
      el("button", { type: "button", class: "db-close-btn", text: "✕", onclick: close }),
    ]),
    el("div", { class: "ra-save-body" }, [
      el("label", { class: "ra-save-field" }, [el("span", { text: "预设名称" }), nameIn]),
      el("div", { class: "db-quick-btns" }, [modeStyleBtn, modeFullBtn]),
      el("label", { class: "ra-save-field" }, [el("span", { text: "固定正面画风串（套给任意角色复用）" }), posTa]),
      el("label", { class: "ra-save-field" }, [el("span", { text: "固定负面提示词（已自动剥离官方负面预设）" }), negTa]),
      el("div", { class: "ra-save-opts" }, [
        el("label", { class: "db-chk" }, [coverCb, el("span", { text: "把这张图设为画风封面" })]),
        el("label", { class: "db-chk" }, [dualCb, el("span", { text: "4.5 / 5 两版通用" })]),
      ]),
      el("div", { class: "ra-save-meta", text: `读取自原图：${modelRaw} · ${samplerRaw} · ${stepsVal}步 · CFG ${guidanceVal}` }),
    ]),
    el("div", { class: "ra-save-foot" }, [
      el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "取消", onclick: close }),
      saveBtn,
    ]),
  ]);
  ov.append(dialog);
  document.body.append(ov);
  nameIn.focus();
  nameIn.select();
}

/** 为「随机画风 → 提示词设置」的正/负面输入框挂载与主页同款的双语胶囊、@ 快捷卡片、Wildcards 与 Danbooru 抄作业 */
export function enhanceRaPromptFields(controls) {
  const syncFns = [];
  const specs = [
    { id: "artists_positive", key: "ra_pos", isPos: true },
    { id: "artists_negative", key: "ra_neg", isPos: false },
  ];
  for (const spec of specs) {
    const ctrl = controls[spec.id];
    if (!ctrl || !ctrl.node) continue;
    const ta = ctrl.node.querySelector("textarea");
    if (!ta || ta.dataset.raPromptEnhanced) continue;
    ta.dataset.raPromptEnhanced = "1";
    ta.placeholder = spec.isPos
      ? "输入固定正面提示词...（输入 @ 可快捷插入 Wildcards 卡片/收藏，英文词自动联想）"
      : "输入固定负面提示词...（输入 @ 可快捷插入 Wildcards 卡片/收藏）";

    // 确保 textarea 包裹在 .ta-box 内，方便 @ 弹窗精准定位
    let taBox = ta.closest(".ta-box");
    if (!taBox) {
      taBox = el("div", { class: "ta-box" });
      ta.parentNode.insertBefore(taBox, ta);
      taBox.append(ta);
    }

    // 在字段标题行右侧补充 Wildcards 与 Danbooru 快捷按钮
    const headRow = ctrl.node.querySelector(".field-label, label, .prompt-head");
    if (headRow) {
      headRow.classList.add("ra-prompt-head");
      const btnGroup = el("span", { class: "ra-prompt-btns" });
      if (spec.isPos) {
        const dbBtn = el("button", {
          type: "button",
          class: "mini-btn",
          title: "Danbooru 站内搜图 & 抄作业",
          onclick: (e) => {
            e.preventDefault();
            openDanbooruModal({
              hasActiveStyle: () => true,
              onAppend: (tags) => {
                const cur = (ta.value || "").trim();
                const norm = (s) => s.trim().toLowerCase().replace(/[_\s]+/g, " ");
                const existing = cur ? cur.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [];
                const seen = new Set(existing.map(norm));
                const added = tags.filter((t) => t && !seen.has(norm(t)));
                if (!added.length) { toast("选中的标签已经在框里了", "info"); return; }
                ta.value = [...existing, ...added].join(", ");
                ta.dispatchEvent(new Event("input", { bubbles: true }));
                ta.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`📋 已追加 ${added.length} 条标签 ✅`, "success");
              },
              onReplace: (tags) => {
                ta.value = tags.join(", ");
                ta.dispatchEvent(new Event("input", { bubbles: true }));
                ta.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`📋 已写入 ${tags.length} 条标签 ✅`, "success");
              },
            });
          },
        }, [el("span", { class: "mini-ico", text: "📋" }), el("span", { class: "mini-lbl", text: "Danbooru" })]);
        const pwBtn = el("button", {
          type: "button",
          class: "mini-btn",
          title: "PoseWear 5700+ 动作/服装/场景可视化图库 + 盲盒搭配",
          onclick: (e) => {
            e.preventDefault();
            openPoseWearModal({
              onAppend: (tags) => {
                const cur = (ta.value || "").trim();
                const addStr = tags.map((s) => String(s || "").trim()).filter(Boolean).join(", ");
                if (!addStr) return;
                ta.value = cur ? `${cur.replace(/[,，\s]+$/, "")}, ${addStr}` : addStr;
                ta.dispatchEvent(new Event("input", { bubbles: true }));
                ta.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`👗 已追加 ${tags.length} 项 PoseWear 词 ✅`, "success");
              },
              onReplace: (tags) => {
                ta.value = tags.map((s) => String(s || "").trim()).filter(Boolean).join(", ");
                ta.dispatchEvent(new Event("input", { bubbles: true }));
                ta.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`👗 已写入 ${tags.length} 项 PoseWear 词 ✅`, "success");
              },
            });
          },
        }, [el("span", { class: "mini-ico", text: "👗" }), el("span", { class: "mini-lbl", text: "搭配词库" })]);
        btnGroup.append(pwBtn, dbBtn);
      }
      btnGroup.append(wildcardsButton(ta, { title: spec.isPos ? "固定正面提示词" : "固定负面提示词", text: "Wildcards" }));
      headRow.append(btnGroup);
    }

    const capsules = attachTagCapsules(ta, { storageKey: spec.key });
    ctrl.node.append(capsules.node);
    wireAtWildcards(ta, taBox);
    syncFns.push(() => capsules.sync());
  }
  return () => { for (const fn of syncFns) { try { fn(); } catch {} } };
}

