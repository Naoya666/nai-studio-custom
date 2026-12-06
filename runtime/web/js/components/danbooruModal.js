// ============================================================
// Danbooru 站内搜图 & 贴链接抄作业弹窗
//   - 支持输入中英文关键词联想搜图，或直接粘贴 Danbooru 链接 / 帖子 ID
//   - 图片与标签全部经由服务端代理拉取，免翻墙/无跨域/无 CF 盾卡顿
//   - 自动按 画师 / 角色 / 作品 / 画面与服装 分类并附带中文翻译，支持逐条勾选
// ============================================================
import { el, clear, toast, isCoarsePointer, lockBodyScroll } from "../ui.js";
import { get } from "../api.js";

const HOT_TAGS_STORAGE_KEY = "nai_db_hot_tags_v1";
const DEFAULT_HOT_TAGS = [
  { label: "蔚蓝档案", q: "blue_archive" },
  { label: "原神", q: "genshin_impact" },
  { label: "女仆装", q: "maid" },
  { label: "白丝", q: "white_thighhighs" },
  { label: "水手服", q: "serafuku" },
  { label: "海边蓝天", q: "beach" },
];

function loadCustomHotTags() {
  try {
    const raw = localStorage.getItem(HOT_TAGS_STORAGE_KEY);
    if (!raw) return DEFAULT_HOT_TAGS.map((x) => ({ ...x }));
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return DEFAULT_HOT_TAGS.map((x) => ({ ...x }));
    return arr
      .filter((x) => x && typeof x.q === "string" && x.q.trim())
      .map((x) => ({ label: String(x.label || x.q).trim(), q: x.q.trim() }));
  } catch {
    return DEFAULT_HOT_TAGS.map((x) => ({ ...x }));
  }
}

function saveCustomHotTags(list) {
  try {
    localStorage.setItem(HOT_TAGS_STORAGE_KEY, JSON.stringify(list));
  } catch {}
}

const RATING_LABEL = {
  g: { text: "全年龄", cls: "db-r-g" },
  s: { text: "擦边", cls: "db-r-s" },
  q: { text: "高擦边", cls: "db-r-q" },
  e: { text: "R18", cls: "db-r-e" },
};

function openImageLightbox(src, title) {
  const ov = el("div", {
    class: "db-lightbox",
    style: "position:fixed;inset:0;z-index:10100;background:rgba(15,23,42,0.84);backdrop-filter:blur(4px);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;cursor:zoom-out;",
  });
  const img = el("img", {
    src,
    alt: title || "",
    style: "max-width:92vw;max-height:84vh;object-fit:contain;border-radius:10px;box-shadow:0 20px 60px rgba(0,0,0,0.45);background:rgba(255,255,255,0.04);",
  });
  const cap = el("div", {
    text: (title ? title + " · " : "") + "点击任意处或按 Esc 关闭",
    style: "color:#e2e8f0;font-size:12.5px;font-weight:600;text-shadow:0 1px 4px rgba(0,0,0,0.6);",
  });
  const close = () => {
    ov.remove();
    lockBodyScroll(false);
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  };
  ov.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  ov.append(img, cap);
  lockBodyScroll(true);
  document.body.append(ov);
}

/**
 * 打开 Danbooru 搜图 & 抄作业弹窗
 * @param {object} opts
 * @param {(tags: string[]) => void} opts.onAppend
 * @param {(tags: string[]) => void} opts.onReplace
 * @param {(artistTags: string[]) => void} opts.onSetStyleArtist
 * @param {() => boolean} [opts.hasActiveStyle]
 */
export function openDanbooruModal({ onAppend, onReplace, onSetStyleArtist, hasActiveStyle } = {}) {
  let posts = [];
  let selectedPost = null;
  let page = 1;
  let hasMore = false;
  let rating = "all"; // all | safe
  let filterJunk = true;
  let artistPrefix = true;
  let lastQuery = "";
  let searching = false;
  let acTimer = null;

  // 当前选中帖子的勾选状态: Map<groupKey, Set<tagRaw>>
  const picked = {
    artists: new Set(),
    characters: new Set(),
    copyrights: new Set(),
    general: new Set(),
  };

  const overlay = el("div", { class: "db-overlay" });
  const modal = el("div", { class: "db-modal" });

  function closeModal() {
    overlay.remove();
    lockBodyScroll(false);
    document.removeEventListener("keydown", onKeyDown);
  }
  function onKeyDown(e) {
    if (e.key === "Escape") closeModal();
  }
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeModal();
  });
  document.addEventListener("keydown", onKeyDown);

  // ---- Header ----
  const closeBtn = el("button", { type: "button", class: "db-close-btn", text: "✕", title: "关闭 (Esc)", onclick: closeModal });
  const header = el("div", { class: "db-header" }, [
    el("div", { class: "db-title-wrap" }, [
      el("span", { class: "db-title", text: "📋 Danbooru 搜图 & 抄作业" }),
      el("span", { class: "db-subtitle", text: "支持中英文搜图、直接粘贴帖子链接或 ID（后端代理直连，免跨域）" }),
    ]),
    closeBtn,
  ]);

  // ---- Search Bar + Autocomplete ----
  const searchInput = el("input", {
    type: "text",
    class: "db-search-input",
    placeholder: "输入关键词（如 seia、女仆、blue_archive）或粘贴 Danbooru 链接 / 帖子 ID...",
  });
  const acBox = el("div", { class: "db-ac-box hidden" });
  const searchInputWrap = el("div", { class: "db-search-wrap" }, [searchInput, acBox]);

  const ratingAllBtn = el("button", { type: "button", class: "db-pill-btn active", text: "全部" });
  const ratingSafeBtn = el("button", { type: "button", class: "db-pill-btn", text: "全年龄" });
  const searchBtn = el("button", { type: "button", class: "btn btn-primary btn-sm db-go-btn", text: "🔍 搜索 / 解析" });

  function setRating(next) {
    rating = next;
    ratingAllBtn.classList.toggle("active", rating === "all");
    ratingSafeBtn.classList.toggle("active", rating === "safe");
    doSearch(searchInput.value, 1);
  }
  ratingAllBtn.addEventListener("click", () => setRating("all"));
  ratingSafeBtn.addEventListener("click", () => setRating("safe"));

  let hotTags = loadCustomHotTags();
  let addingHot = false;
  const hotBar = el("div", { class: "db-hot-bar" });
  const hotAddForm = el("div", { class: "db-hot-add-form hidden" });

  const hotLabelInput = el("input", {
    type: "text",
    class: "db-hot-input",
    placeholder: "快捷名称（如 芙宁娜，可留空）",
  });
  const hotQueryInput = el("input", {
    type: "text",
    class: "db-hot-input db-hot-input-q",
    placeholder: "搜索词 / Tag（如 furina_(genshin_impact) 或中文）",
  });

  function closeHotAddForm() {
    addingHot = false;
    hotAddForm.classList.add("hidden");
  }

  function submitHotTag() {
    const q = hotQueryInput.value.trim();
    if (!q) {
      toast("请填写要收藏的搜索词或 Tag", "info", 1800);
      hotQueryInput.focus();
      return;
    }
    const label = hotLabelInput.value.trim() || q;
    const dupIdx = hotTags.findIndex((x) => x.q.toLowerCase() === q.toLowerCase());
    if (dupIdx >= 0) {
      hotTags[dupIdx] = { label, q };
      toast(`已更新快捷「${label}」`, "success", 1800);
    } else {
      hotTags.push({ label, q });
      toast(`已添加快捷「${label}」`, "success", 1800);
    }
    saveCustomHotTags(hotTags);
    closeHotAddForm();
    renderHotBar();
  }

  hotLabelInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitHotTag(); }
    if (e.key === "Escape") { e.stopPropagation(); closeHotAddForm(); }
  });
  hotQueryInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitHotTag(); }
    if (e.key === "Escape") { e.stopPropagation(); closeHotAddForm(); }
  });

  const hotSaveBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "✓ 保存", onclick: submitHotTag });
  const hotCancelBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "取消", onclick: closeHotAddForm });
  const hotResetBtn = el("button", {
    type: "button",
    class: "btn btn-sm btn-ghost",
    text: "↺ 恢复默认",
    title: "还原为初始 6 个默认快捷词",
    onclick: () => {
      hotTags = DEFAULT_HOT_TAGS.map((x) => ({ ...x }));
      saveCustomHotTags(hotTags);
      closeHotAddForm();
      renderHotBar();
      toast("已恢复默认快捷词", "info", 1800);
    },
  });
  hotAddForm.append(
    el("span", { class: "db-hot-lbl", text: "新增快捷:" }),
    hotLabelInput,
    hotQueryInput,
    hotSaveBtn,
    hotCancelBtn,
    hotResetBtn,
  );

  function renderHotBar() {
    clear(hotBar);
    hotBar.append(el("span", { class: "db-hot-lbl", text: "快捷:" }));
    // 固定首项：今日热门
    hotBar.append(
      el("button", {
        type: "button",
        class: "db-hot-chip" + (lastQuery === "" ? " active" : ""),
        text: "🔥 今日热门",
        onclick: () => {
          searchInput.value = "";
          acBox.classList.add("hidden");
          doSearch("", 1);
        },
      })
    );
    hotTags.forEach((h, idx) => {
      const chip = el("span", {
        class: "db-hot-chip db-hot-chip-edit" + (lastQuery.trim().toLowerCase() === h.q.toLowerCase() ? " active" : ""),
        title: `点击搜索: ${h.q}`,
      }, [
        el("button", {
          type: "button",
          class: "db-hot-chip-main",
          text: h.label,
          onclick: () => {
            searchInput.value = h.q;
            acBox.classList.add("hidden");
            doSearch(h.q, 1);
          },
        }),
        el("button", {
          type: "button",
          class: "db-hot-chip-del",
          text: "×",
          title: `移除「${h.label}」`,
          onclick: (e) => {
            e.stopPropagation();
            hotTags.splice(idx, 1);
            saveCustomHotTags(hotTags);
            renderHotBar();
            toast(`已移除快捷「${h.label}」`, "info", 1600);
          },
        }),
      ]);
      hotBar.append(chip);
    });
    const addBtn = el("button", {
      type: "button",
      class: "db-hot-chip db-hot-add-btn" + (addingHot ? " active" : ""),
      text: "＋ 加快捷",
      title: "将当前搜索词或自定义关键词添加到快捷栏",
      onclick: () => {
        addingHot = !addingHot;
        hotAddForm.classList.toggle("hidden", !addingHot);
        if (addingHot) {
          const cur = searchInput.value.trim();
          hotQueryInput.value = cur;
          hotLabelInput.value = "";
          (cur ? hotLabelInput : hotQueryInput).focus();
        }
        renderHotBar();
      },
    });
    hotBar.append(addBtn);
  }
  renderHotBar();

  const searchBar = el("div", { class: "db-search-bar" }, [
    el("div", { class: "db-search-row" }, [
      searchInputWrap,
      el("div", { class: "db-rating-seg" }, [ratingAllBtn, ratingSafeBtn]),
      searchBtn,
    ]),
    hotBar,
    hotAddForm,
  ]);

  // ---- Autocomplete logic ----
  function currentTokenInfo() {
    const val = searchInput.value;
    const parts = val.split(/\s+/);
    const last = parts[parts.length - 1] || "";
    const prefix = parts.slice(0, -1).join(" ");
    return { prefix, last };
  }

  function applySuggestion(tagValue) {
    const { prefix } = currentTokenInfo();
    searchInput.value = prefix ? `${prefix} ${tagValue}` : tagValue;
    acBox.classList.add("hidden");
    searchInput.focus();
  }

  async function fetchAutocomplete(q) {
    if (!q || q.length < 1 || /^https?:\/\//i.test(q) || /^\d+$/.test(q)) {
      acBox.classList.add("hidden");
      return;
    }
    try {
      const res = await get(`/api/danbooru/autocomplete?q=${encodeURIComponent(q)}&limit=10`);
      const items = res?.items || [];
      clear(acBox);
      if (!items.length) {
        acBox.classList.add("hidden");
        return;
      }
      for (const it of items) {
        const row = el("button", { type: "button", class: "db-ac-item" }, [
          el("span", { class: "db-ac-tag", text: it.value }),
          it.zh ? el("span", { class: "db-ac-zh", text: it.zh }) : null,
          it.count ? el("span", { class: "db-ac-cnt", text: it.count >= 1000 ? `${(it.count / 1000).toFixed(1)}k` : String(it.count) }) : null,
        ]);
        let sx = 0, sy = 0, touchDown = false;
        row.addEventListener("pointerdown", (e) => {
          if (e.pointerType === "mouse") {
            e.preventDefault();
            applySuggestion(it.value);
            return;
          }
          touchDown = true;
          sx = e.clientX;
          sy = e.clientY;
        });
        row.addEventListener("pointerup", (e) => {
          if (!touchDown) return;
          touchDown = false;
          if (Math.hypot(e.clientX - sx, e.clientY - sy) < 8) {
            e.preventDefault();
            applySuggestion(it.value);
          }
        });
        row.addEventListener("pointercancel", () => { touchDown = false; });
        acBox.append(row);
      }
      acBox.classList.remove("hidden");
    } catch {
      acBox.classList.add("hidden");
    }
  }

  searchInput.addEventListener("input", () => {
    clearTimeout(acTimer);
    const { last } = currentTokenInfo();
    if (!last || /^https?:\/\//i.test(last) || /^\d+$/.test(last)) {
      acBox.classList.add("hidden");
      return;
    }
    acTimer = setTimeout(() => fetchAutocomplete(last), 240);
  });
  searchInput.addEventListener("blur", () => {
    setTimeout(() => acBox.classList.add("hidden"), 160);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      acBox.classList.add("hidden");
      doSearch(searchInput.value, 1);
    }
  });
  searchBtn.addEventListener("click", () => {
    acBox.classList.add("hidden");
    doSearch(searchInput.value, 1);
  });

  // ---- Main 2-Column Body ----
  const statusEl = el("div", { class: "db-status", text: "正在加载今日热门高赞作品..." });
  const gridEl = el("div", { class: "db-grid" });
  const prevBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "◀ 上一页" });
  const pageSpan = el("span", { class: "db-page-lbl", text: "第 1 页" });
  const nextBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "下一页 ▶" });
  const pagerEl = el("div", { class: "db-pager hidden" }, [prevBtn, pageSpan, nextBtn]);

  prevBtn.addEventListener("click", () => { if (page > 1) doSearch(lastQuery, page - 1); });
  nextBtn.addEventListener("click", () => { if (hasMore) doSearch(lastQuery, page + 1); });

  const leftPane = el("div", { class: "db-left" }, [statusEl, gridEl, pagerEl]);
  const rightPane = el("div", { class: "db-right" });
  const bodyEl = el("div", { class: "db-body" }, [leftPane, rightPane]);

  // ---- Selection Helpers ----
  function initPickedForPost(post) {
    picked.artists.clear();
    picked.characters.clear();
    picked.copyrights.clear();
    picked.general.clear();
    if (!post) return;
    // 若当前已经选了画风预设，默认不勾画师防止串味；没选画风时默认勾画师
    const includeArtist = !(typeof hasActiveStyle === "function" && hasActiveStyle());
    if (includeArtist) (post.artists || []).forEach((t) => picked.artists.add(t.raw));
    (post.characters || []).forEach((t) => picked.characters.add(t.raw));
    (post.copyrights || []).forEach((t) => picked.copyrights.add(t.raw));
    (post.general || []).forEach((t) => {
      if (!filterJunk || !t.junk) picked.general.add(t.raw);
    });
  }

  function collectPickedTags() {
    if (!selectedPost) return [];
    const out = [];
    for (const t of (selectedPost.artists || [])) {
      if (picked.artists.has(t.raw)) {
        out.push(artistPrefix ? `artist:${t.tag}` : t.tag);
      }
    }
    for (const t of (selectedPost.characters || [])) {
      if (picked.characters.has(t.raw)) out.push(t.tag);
    }
    for (const t of (selectedPost.copyrights || [])) {
      if (picked.copyrights.has(t.raw)) out.push(t.tag);
    }
    for (const t of (selectedPost.general || [])) {
      if (picked.general.has(t.raw) && (!filterJunk || !t.junk)) out.push(t.tag);
    }
    return out;
  }

  function collectArtistTags() {
    if (!selectedPost) return [];
    const list = selectedPost.artists || [];
    const chosen = list.filter((t) => picked.artists.has(t.raw));
    const src = chosen.length ? chosen : list;
    return src.map((t) => (artistPrefix ? `artist:${t.tag}` : t.tag));
  }

  // ---- Render Grid ----
  function renderGrid() {
    clear(gridEl);
    if (!posts.length) {
      gridEl.append(el("div", { class: "db-empty", text: "没有搜到匹配的作品，试试换个关键词（匿名搜索最多支持 2 个标签）" }));
      pagerEl.classList.add("hidden");
      return;
    }
    for (const p of posts) {
      const rInfo = RATING_LABEL[p.rating] || { text: p.rating || "?", cls: "db-r-g" };
      const card = el("button", {
        type: "button",
        class: "db-card" + (selectedPost && selectedPost.id === p.id ? " active" : ""),
        title: `#${p.id} · ${p.width}×${p.height} · 评分 ${p.score}`,
      }, [
        el("div", { class: "db-card-img-wrap" }, [
          el("img", { class: "db-card-img", src: p.thumb_url, alt: `#${p.id}`, loading: "lazy", decoding: "async" }),
          el("span", { class: `db-card-rating ${rInfo.cls}`, text: rInfo.text }),
          el("span", { class: "db-card-score", text: `♥ ${p.score}` }),
        ]),
        el("div", { class: "db-card-meta", text: `${p.width}×${p.height}` }),
      ]);
      card.addEventListener("click", () => {
        selectedPost = p;
        initPickedForPost(p);
        renderGrid();
        renderInspector();
      });
      gridEl.append(card);
    }
    pagerEl.classList.remove("hidden");
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = !hasMore;
    pageSpan.textContent = `第 ${page} 页`;
  }

  // ---- Render Right Inspector ----
  function renderInspector() {
    clear(rightPane);
    if (!selectedPost) {
      rightPane.append(
        el("div", { class: "db-inspector-empty" }, [
          el("div", { style: "font-size:28px;margin-bottom:8px;", text: "👈" }),
          el("div", { text: "点击左侧任意一张图片" }),
          el("div", { class: "muted", style: "margin-top:4px;font-size:12px;", text: "即可拆出精准的画师、角色、服装与画面标签并翻译成中文" }),
        ])
      );
      return;
    }

    const p = selectedPost;
    const rInfo = RATING_LABEL[p.rating] || { text: p.rating || "?", cls: "db-r-g" };
    const previewImg = el("img", {
      class: "db-preview-img",
      src: p.sample_url || p.thumb_url,
      alt: `#${p.id}`,
      title: "点击放大看大图",
      decoding: "async",
    });
    previewImg.addEventListener("click", () => openImageLightbox(p.sample_url || p.thumb_url, `Danbooru #${p.id} (${p.width}×${p.height})`));

    const topCard = el("div", { class: "db-insp-top" }, [
      previewImg,
      el("div", { class: "db-insp-info" }, [
        el("div", { class: "db-insp-id-row" }, [
          el("span", { class: "db-insp-id", text: `Post #${p.id}` }),
          el("span", { class: `db-card-rating ${rInfo.cls}`, text: rInfo.text }),
        ]),
        el("div", { class: "db-insp-sub", text: `📐 ${p.width} × ${p.height}  ·  ♥ 评分 ${p.score}` }),
        el("div", { class: "db-quick-btns" }, [
          el("button", {
            type: "button",
            class: "db-mini-chip",
            text: "✨ 只抄服装/画面",
            onclick: () => {
              picked.artists.clear();
              picked.characters.clear();
              picked.copyrights.clear();
              picked.general.clear();
              (p.general || []).forEach((t) => { if (!filterJunk || !t.junk) picked.general.add(t.raw); });
              renderInspector();
            },
          }),
          el("button", {
            type: "button",
            class: "db-mini-chip",
            text: "👤 角色+画面(无画师)",
            onclick: () => {
              picked.artists.clear();
              picked.characters.clear();
              picked.copyrights.clear();
              picked.general.clear();
              (p.characters || []).forEach((t) => picked.characters.add(t.raw));
              (p.copyrights || []).forEach((t) => picked.copyrights.add(t.raw));
              (p.general || []).forEach((t) => { if (!filterJunk || !t.junk) picked.general.add(t.raw); });
              renderInspector();
            },
          }),
          el("button", {
            type: "button",
            class: "db-mini-chip",
            text: "✅ 全选(含画师)",
            onclick: () => {
              (p.artists || []).forEach((t) => picked.artists.add(t.raw));
              (p.characters || []).forEach((t) => picked.characters.add(t.raw));
              (p.copyrights || []).forEach((t) => picked.copyrights.add(t.raw));
              (p.general || []).forEach((t) => { if (!filterJunk || !t.junk) picked.general.add(t.raw); });
              renderInspector();
            },
          }),
          el("button", {
            type: "button",
            class: "db-mini-chip",
            text: "清空",
            onclick: () => {
              picked.artists.clear();
              picked.characters.clear();
              picked.copyrights.clear();
              picked.general.clear();
              renderInspector();
            },
          }),
        ]),
      ]),
    ]);

    // Options row
    const junkCb = el("input", { type: "checkbox" });
    junkCb.checked = filterJunk;
    junkCb.addEventListener("change", () => {
      filterJunk = junkCb.checked;
      if (!filterJunk) {
        // 取消过滤时保持用户勾选不变；重新过滤时隐藏杂项
      }
      renderInspector();
    });
    const prefixCb = el("input", { type: "checkbox" });
    prefixCb.checked = artistPrefix;
    prefixCb.addEventListener("change", () => {
      artistPrefix = prefixCb.checked;
      renderInspector();
    });
    const optRow = el("div", { class: "db-opt-row" }, [
      el("label", { class: "db-chk" }, [junkCb, el("span", { text: "过滤水印/文字等杂项词" })]),
      el("label", { class: "db-chk" }, [prefixCb, el("span", { text: "画师自动加 artist: 前缀" })]),
    ]);

    // Tag groups scroll area
    const groupsWrap = el("div", { class: "db-groups" });
    const groupDefs = [
      { key: "artists", title: "🎨 画师", cls: "db-g-artist", items: p.artists || [] },
      { key: "characters", title: "👤 角色", cls: "db-g-char", items: p.characters || [] },
      { key: "copyrights", title: "📚 作品", cls: "db-g-copy", items: p.copyrights || [] },
      { key: "general", title: "✨ 画面与服装", cls: "db-g-gen", items: (p.general || []).filter((t) => !filterJunk || !t.junk) },
    ];

    for (const g of groupDefs) {
      if (!g.items.length) continue;
      const set = picked[g.key];
      const selectedCount = g.items.filter((t) => set.has(t.raw)).length;
      const allOn = selectedCount === g.items.length;

      const gCb = el("input", { type: "checkbox" });
      gCb.checked = allOn;
      gCb.indeterminate = selectedCount > 0 && !allOn;
      gCb.addEventListener("change", () => {
        if (gCb.checked) g.items.forEach((t) => set.add(t.raw));
        else g.items.forEach((t) => set.delete(t.raw));
        renderInspector();
      });

      const pills = el("div", { class: "db-tag-list" });
      for (const t of g.items) {
        const isOn = set.has(t.raw);
        const displayTag = g.key === "artists" && artistPrefix ? `artist:${t.tag}` : t.tag;
        const pill = el("button", {
          type: "button",
          class: `db-tag-pill ${g.cls}${isOn ? " on" : ""}`,
          title: t.zh ? `${displayTag} (${t.zh})` : displayTag,
        }, [
          el("span", { class: "db-tag-en", text: displayTag }),
          t.zh ? el("span", { class: "db-tag-zh", text: t.zh }) : null,
        ]);
        pill.addEventListener("click", () => {
          if (set.has(t.raw)) set.delete(t.raw);
          else set.add(t.raw);
          renderInspector();
        });
        pills.append(pill);
      }

      groupsWrap.append(
        el("div", { class: "db-group" }, [
          el("label", { class: "db-group-head" }, [
            gCb,
            el("span", { class: "db-group-title", text: g.title }),
            el("span", { class: "db-group-cnt", text: `${selectedCount} / ${g.items.length}` }),
          ]),
          pills,
        ])
      );
    }

    const totalPicked = collectPickedTags().length;
    const artistCount = (p.artists || []).length;

    const appendBtn = el("button", {
      type: "button",
      class: "btn btn-primary btn-sm",
      text: `➕ 追加到正面框 (${totalPicked})`,
      onclick: () => {
        const tags = collectPickedTags();
        if (!tags.length) return;
        if (typeof onAppend === "function") onAppend(tags);
        closeModal();
      },
    });
    appendBtn.disabled = totalPicked === 0;
    const replaceBtn = el("button", {
      type: "button",
      class: "btn btn-sm",
      text: "🔁 覆盖正面框",
      onclick: () => {
        const tags = collectPickedTags();
        if (!tags.length) return;
        if (typeof onReplace === "function") onReplace(tags);
        closeModal();
      },
    });
    replaceBtn.disabled = totalPicked === 0;
    const styleArtistBtn = el("button", {
      type: "button",
      class: "btn btn-sm btn-ghost",
      text: "🎨 画师填入画风",
      title: artistCount ? "把该图的画师标签填入左侧「画风预设 → 固定正面提示词」" : "该图未标注画师",
      onclick: () => {
        const aTags = collectArtistTags();
        if (!aTags.length) return;
        if (typeof onSetStyleArtist === "function") onSetStyleArtist(aTags);
        closeModal();
      },
    });
    styleArtistBtn.disabled = artistCount === 0;

    const footer = el("div", { class: "db-insp-footer" }, [appendBtn, replaceBtn, styleArtistBtn]);
    rightPane.append(topCard, optRow, groupsWrap, footer);
  }

  // ---- Search Execution ----
  async function doSearch(rawQ, targetPage = 1) {
    if (searching) return;
    searching = true;
    lastQuery = String(rawQ || "").trim();
    page = Math.max(1, targetPage);
    searchBtn.disabled = true;
    statusEl.textContent = lastQuery ? `⏳ 正在搜索「${lastQuery}」...` : "⏳ 正在拉取 Danbooru 今日热门作品...";
    try {
      const qs = new URLSearchParams({
        q: lastQuery,
        rating,
        page: String(page),
        limit: "18",
      });
      const res = await get(`/api/danbooru/search?${qs.toString()}`);
      posts = res?.posts || [];
      hasMore = !!res?.has_more;
      const note = res?.note ? `（${res.note}）` : "";
      statusEl.textContent = posts.length
        ? (res?.mode === "post"
          ? `已解析单帖${note}`
          : `第 ${page} 页 · 本页 ${posts.length} 张${note}${hasMore ? " · 点底部「下一页」继续翻" : ""}`)
        : `未找到匹配结果${note}`;
      if (posts.length) {
        // 贴链接/ID 或当前未选图时自动选中第一张
        if (res?.mode === "post" || !selectedPost || !posts.some((x) => x.id === selectedPost.id)) {
          selectedPost = posts[0];
          initPickedForPost(selectedPost);
        }
      } else {
        selectedPost = null;
      }
      renderGrid();
      renderInspector();
    } catch (e) {
      statusEl.textContent = "❌ 搜索失败: " + e.message;
      toast("Danbooru 拉取失败: " + e.message, "error", 4000);
    } finally {
      searching = false;
      searchBtn.disabled = false;
    }
  }

  modal.append(header, searchBar, bodyEl);
  overlay.append(modal);
  lockBodyScroll(true);
  document.body.append(overlay);
  // 触控设备打开弹窗时不自动唤起软键盘, 避免直接遮住热门结果列表
  if (!isCoarsePointer()) searchInput.focus();

  // 打开弹窗即自动拉取今日热门作品，开箱即看
  doSearch("", 1);
}
