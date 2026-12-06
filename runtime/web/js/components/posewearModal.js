// ============================================================
// PoseWear 5700+ 动作/服装/场景可视化图库 + 🎲 完整盲盒搭配弹窗
//   - Tab 1: 12 大类 5700+ 词库看图筛选、中英文搜索、多角度切换、加入搭配篮或直插正面框
//   - Tab 2: 角色/人物(原创人设 + 6100+热门二游动漫角色) + 姿势(标准/景深 + 单双人) +
//            服装 + 表情 + 场景 + 光影 + 发型 + 道具 + 家具 + 人像构图 全套盲盒搭配
// ============================================================
import { el, clear, toast, copyText, lockBodyScroll } from "../ui.js";
import { get } from "../api.js";

const TEXT_CARD_STYLE = {
  characters: { ico: "👤", cls: "" },
  character: { ico: "🎮", cls: "" },
  body_parts: { ico: "🧬", cls: " pw-body-card" },
  camera: { ico: "🎥", cls: " pw-cam-card" },
  accessories: { ico: "🧦", cls: " pw-acc-card" },
  art_style: { ico: "🖌️", cls: " pw-art-card" },
  adult_props: { ico: "🎀", cls: " pw-adult-card" },
  danbooru_dict: { ico: "📖", cls: " pw-dict-card" },
};

const SLOT_DEFS = [
  { key: "character", label: "👤 角色/人物", defaultOn: true },
  { key: "poses", label: "🕺 姿势", defaultOn: true },
  { key: "outfit", label: "👗 服装", defaultOn: true },
  { key: "expressions", label: "😊 表情", defaultOn: true },
  { key: "scenes", label: "🏞️ 场景", defaultOn: false },
  { key: "lights", label: "💡 光影", defaultOn: false },
  { key: "hair", label: "💇 发型", defaultOn: false },
  { key: "body_parts", label: "🧬 身体部位", defaultOn: false },
  { key: "camera", label: "🎥 镜头画幅", defaultOn: false },
  { key: "accessories", label: "🧦 配饰鞋袜", defaultOn: false },
  { key: "art_style", label: "🖌️ 质感媒介", defaultOn: false },
  { key: "props", label: "🎸 道具", defaultOn: false },
  { key: "furniture", label: "🪑 家具", defaultOn: false },
  { key: "adult_props", label: "🎀 情趣道具 (18+)", defaultOn: false, adultOnly: true },
];

const CHAR_SERIES_OPTS = [
  ["all", "全部热门角色 (6100+)"],
  ["blue_archive", "蔚蓝档案 (230+)"],
  ["genshin_impact", "原神 (120+)"],
  ["honkai:_star_rail", "崩坏：星穹铁道 (80+)"],
  ["arknights", "明日方舟 (170+)"],
  ["azur_lane", "碧蓝航线 (90+)"],
  ["umamusume", "赛马娘 (180+)"],
  ["fate", "FGO / Fate (320+)"],
  ["zenless_zone_zero", "绝区零 (30+)"],
  ["wuthering_waves", "鸣潮 (35+)"],
];

function openPwLightbox(src, title, fallbackSrc = "") {
  if (!src && !fallbackSrc) return;
  const ov = el("div", {
    class: "db-lightbox",
    style: "position:fixed;inset:0;z-index:10150;background:rgba(15,23,42,0.84);backdrop-filter:blur(4px);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;cursor:zoom-out;",
  });
  const img = el("img", {
    src: src || fallbackSrc,
    alt: title || "",
    style: "max-width:92vw;max-height:84vh;object-fit:contain;border-radius:10px;box-shadow:0 20px 60px rgba(0,0,0,0.45);background:rgba(255,255,255,0.04);",
  });
  if (fallbackSrc && fallbackSrc !== src) {
    img.onerror = () => { img.onerror = null; img.src = fallbackSrc; };
  }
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
 * 打开 PoseWear 搭配词库图库 & 完整盲盒搭配弹窗
 * @param {object} opts
 * @param {(tags: string[]) => void} opts.onAppend
 * @param {(tags: string[]) => void} opts.onReplace
 */
export function openPoseWearModal({ onAppend, onReplace } = {}) {
  let activeTab = "browse"; // browse | draw
  let metaList = [];
  let currentCatalog = "poses";
  let currentSubCat = "";
  let currentQuery = "";
  let adultMode = "all"; // all | safe | adult_only
  let page = 1;
  let totalPages = 1;
  let totalItems = 0;
  let items = [];
  let selectedItem = null;
  let selectedAngleIdx = 0;
  let loadingBrowse = false;

  // 共享搭配篮: [{ uid, label, prompt }]
  const basket = [];

  // 盲盒模式状态
  let charMode = "anime_char"; // anime_char | oc
  let charSeries = "all";
  let poseLib = "poses"; // poses | depths
  let peopleMode = "solo"; // solo | couple | all
  let outfitPool = "anime"; // anime | costumes | dynasties
  let drawAdultMode = "all"; // all | safe | adult_only
  let drawLoading = false;
  const slotEnabled = new Map(SLOT_DEFS.map((s) => [s.key, s.defaultOn]));
  const slotLocked = new Map(SLOT_DEFS.map((s) => [s.key, false]));
  const slotData = new Map();

  const overlay = el("div", { class: "db-overlay" });
  const modal = el("div", { class: "db-modal pw-modal" });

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

  // ---- Header with 2 Mode Tabs ----
  const tabBrowseBtn = el("button", { type: "button", class: "pw-tab-btn active", text: "🖼️ 分类词库挑 (2.8万+)" });
  const tabDrawBtn = el("button", { type: "button", class: "pw-tab-btn", text: "🎲 盲盒搭套装" });
  const closeBtn = el("button", { type: "button", class: "db-close-btn", text: "✕", title: "关闭 (Esc)", onclick: closeModal });
  const header = el("div", { class: "db-header pw-header" }, [
    el("div", { class: "db-title-wrap" }, [
      el("span", { class: "db-title", text: "🧩 角色·姿势·服装·场景搭配词库" }),
      el("div", { class: "pw-tabs" }, [tabBrowseBtn, tabDrawBtn]),
    ]),
    closeBtn,
  ]);

  // ---- Tab 1: Browse ----
  const catTabsEl = el("div", { class: "pw-cat-tabs" });
  const searchInput = el("input", {
    type: "text",
    class: "db-search-input",
    placeholder: "搜索角色名/姿势/服装/场景（如 芙宁娜、白子、坐姿、女仆、泳装，空格=且，|=或）...",
  });
  const subCatSel = el("select", { class: "pw-subcat-sel" });
  const adultAllBtn = el("button", { type: "button", class: "db-pill-btn active", text: "全部" });
  const adultSafeBtn = el("button", { type: "button", class: "db-pill-btn", text: "全年龄" });
  const adultOnlyBtn = el("button", { type: "button", class: "db-pill-btn", text: "仅性感/R18" });
  const searchGoBtn = el("button", { type: "button", class: "btn btn-primary btn-sm db-go-btn", text: "🔍 搜索" });

  function setBrowseAdult(mode) {
    adultMode = mode;
    adultAllBtn.classList.toggle("active", mode === "all");
    adultSafeBtn.classList.toggle("active", mode === "safe");
    adultOnlyBtn.classList.toggle("active", mode === "adult_only");
    loadBrowseList(1);
  }
  adultAllBtn.addEventListener("click", () => setBrowseAdult("all"));
  adultSafeBtn.addEventListener("click", () => setBrowseAdult("safe"));
  adultOnlyBtn.addEventListener("click", () => setBrowseAdult("adult_only"));
  searchGoBtn.addEventListener("click", () => {
    currentQuery = searchInput.value.trim();
    loadBrowseList(1);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      currentQuery = searchInput.value.trim();
      loadBrowseList(1);
    }
  });
  subCatSel.addEventListener("change", () => {
    currentSubCat = subCatSel.value;
    loadBrowseList(1);
  });

  const browseToolbar = el("div", { class: "db-search-bar pw-toolbar" }, [
    catTabsEl,
    el("div", { class: "db-search-row" }, [
      el("div", { class: "db-search-wrap" }, [searchInput]),
      subCatSel,
      el("div", { class: "db-rating-seg" }, [adultAllBtn, adultSafeBtn, adultOnlyBtn]),
      searchGoBtn,
    ]),
  ]);

  const statusEl = el("div", { class: "db-status", text: "正在加载 PoseWear 词库..." });
  const gridEl = el("div", { class: "db-grid pw-grid" });
  const prevBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "◀ 上一页" });
  const pageSpan = el("span", { class: "db-page-lbl", text: "第 1 / 1 页" });
  const nextBtn = el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "下一页 ▶" });
  const pagerEl = el("div", { class: "db-pager hidden" }, [prevBtn, pageSpan, nextBtn]);
  prevBtn.addEventListener("click", () => { if (page > 1) loadBrowseList(page - 1); });
  nextBtn.addEventListener("click", () => { if (page < totalPages) loadBrowseList(page + 1); });

  const browseLeft = el("div", { class: "db-left pw-left" }, [statusEl, gridEl, pagerEl]);
  const browseRight = el("div", { class: "db-right pw-right" });
  const browsePane = el("div", { class: "pw-tab-pane" }, [
    browseToolbar,
    el("div", { class: "db-body pw-body" }, [browseLeft, browseRight]),
  ]);

  // ---- Tab 2: Blind-Box Combo Drawer ----
  const charAnimeBtn = el("button", { type: "button", class: "db-pill-btn active", text: "🎮 热门角色" });
  const charOcBtn = el("button", { type: "button", class: "db-pill-btn", text: "✨ 原创人设" });
  const charSeriesSel = el("select", { class: "pw-subcat-sel pw-series-sel" });
  for (const [val, lbl] of CHAR_SERIES_OPTS) {
    charSeriesSel.append(el("option", { value: val, text: lbl }));
  }

  const poseStdBtn = el("button", { type: "button", class: "db-pill-btn active", text: "🕺 标准姿势" });
  const poseDepthBtn = el("button", { type: "button", class: "db-pill-btn", text: "📐 景深姿势" });

  const pplSoloBtn = el("button", { type: "button", class: "db-pill-btn active", text: "单人" });
  const pplCoupleBtn = el("button", { type: "button", class: "db-pill-btn", text: "双人" });
  const pplAllBtn = el("button", { type: "button", class: "db-pill-btn", text: "不限" });

  const outfitAnimeBtn = el("button", { type: "button", class: "db-pill-btn active", text: "👗 二次元" });
  const outfitCostumeBtn = el("button", { type: "button", class: "db-pill-btn", text: "👔 常规" });
  const outfitDynBtn = el("button", { type: "button", class: "db-pill-btn", text: "🏮 古风" });

  const dAdultAllBtn = el("button", { type: "button", class: "db-pill-btn active", text: "全部" });
  const dAdultSafeBtn = el("button", { type: "button", class: "db-pill-btn", text: "全年龄" });
  const dAdultOnlyBtn = el("button", { type: "button", class: "db-pill-btn", text: "仅性感/R18" });
  const rollAllBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "🎲 随机抽一套搭配" });

  function setCharMode(m) {
    charMode = m;
    charAnimeBtn.classList.toggle("active", m === "anime_char");
    charOcBtn.classList.toggle("active", m === "oc");
    charSeriesSel.classList.toggle("hidden", m !== "anime_char");
    if (slotEnabled.get("character") && !slotLocked.get("character")) rollSlots(["character"]);
  }
  charAnimeBtn.addEventListener("click", () => setCharMode("anime_char"));
  charOcBtn.addEventListener("click", () => setCharMode("oc"));
  charSeriesSel.addEventListener("change", () => {
    charSeries = charSeriesSel.value;
    if (slotEnabled.get("character") && !slotLocked.get("character")) rollSlots(["character"]);
  });

  function setPoseLib(lib) {
    poseLib = lib;
    poseStdBtn.classList.toggle("active", lib === "poses");
    poseDepthBtn.classList.toggle("active", lib === "depths");
    if (slotEnabled.get("poses") && !slotLocked.get("poses")) rollSlots(["poses"]);
  }
  poseStdBtn.addEventListener("click", () => setPoseLib("poses"));
  poseDepthBtn.addEventListener("click", () => setPoseLib("depths"));

  function setPeopleMode(pm) {
    peopleMode = pm;
    pplSoloBtn.classList.toggle("active", pm === "solo");
    pplCoupleBtn.classList.toggle("active", pm === "couple");
    pplAllBtn.classList.toggle("active", pm === "all");
    const toRoll = [];
    if (slotEnabled.get("poses") && !slotLocked.get("poses")) toRoll.push("poses");
    if (slotEnabled.get("character") && !slotLocked.get("character")) toRoll.push("character");
    if (toRoll.length) rollSlots(toRoll);
  }
  pplSoloBtn.addEventListener("click", () => setPeopleMode("solo"));
  pplCoupleBtn.addEventListener("click", () => setPeopleMode("couple"));
  pplAllBtn.addEventListener("click", () => setPeopleMode("all"));

  function setOutfitPool(p) {
    outfitPool = p;
    outfitAnimeBtn.classList.toggle("active", p === "anime");
    outfitCostumeBtn.classList.toggle("active", p === "costumes");
    outfitDynBtn.classList.toggle("active", p === "dynasties");
    if (slotEnabled.get("outfit") && !slotLocked.get("outfit")) rollSlots(["outfit"]);
  }
  function setDrawAdult(m) {
    drawAdultMode = m;
    dAdultAllBtn.classList.toggle("active", m === "all");
    dAdultSafeBtn.classList.toggle("active", m === "safe");
    dAdultOnlyBtn.classList.toggle("active", m === "adult_only");
    if (m === "safe" && slotEnabled.get("adult_props")) {
      slotEnabled.set("adult_props", false);
      renderSlotToggles();
      renderDrawGrid();
    }
  }
  outfitAnimeBtn.addEventListener("click", () => setOutfitPool("anime"));
  outfitCostumeBtn.addEventListener("click", () => setOutfitPool("costumes"));
  outfitDynBtn.addEventListener("click", () => setOutfitPool("dynasties"));
  dAdultAllBtn.addEventListener("click", () => setDrawAdult("all"));
  dAdultSafeBtn.addEventListener("click", () => setDrawAdult("safe"));
  dAdultOnlyBtn.addEventListener("click", () => setDrawAdult("adult_only"));
  rollAllBtn.addEventListener("click", () => {
    const keys = SLOT_DEFS.filter((s) => slotEnabled.get(s.key) && !slotLocked.get(s.key)).map((s) => s.key);
    if (!keys.length) { toast("所有启用槽位都已锁定，先解锁再重抽", "info"); return; }
    rollSlots(keys);
  });

  const drawControlsBar = el("div", { class: "pw-draw-bar" }, [
    el("div", { class: "pw-draw-group" }, [
      el("span", { class: "pw-draw-lbl", text: "人物:" }),
      el("div", { class: "db-rating-seg" }, [charAnimeBtn, charOcBtn]),
      charSeriesSel,
    ]),
    el("div", { class: "pw-draw-group" }, [
      el("span", { class: "pw-draw-lbl", text: "人数:" }),
      el("div", { class: "db-rating-seg" }, [pplSoloBtn, pplCoupleBtn, pplAllBtn]),
    ]),
    el("div", { class: "pw-draw-group" }, [
      el("span", { class: "pw-draw-lbl", text: "姿势:" }),
      el("div", { class: "db-rating-seg" }, [poseStdBtn, poseDepthBtn]),
    ]),
    el("div", { class: "pw-draw-group" }, [
      el("span", { class: "pw-draw-lbl", text: "服装:" }),
      el("div", { class: "db-rating-seg" }, [outfitAnimeBtn, outfitCostumeBtn, outfitDynBtn]),
    ]),
    el("div", { class: "pw-draw-group" }, [
      el("span", { class: "pw-draw-lbl", text: "分级:" }),
      el("div", { class: "db-rating-seg" }, [dAdultAllBtn, dAdultSafeBtn, dAdultOnlyBtn]),
    ]),
    rollAllBtn,
  ]);
  const slotTogglesRow = el("div", { class: "pw-slot-toggles" });
  const drawGridEl = el("div", { class: "pw-draw-grid" });
  const drawFooterEl = el("div", { class: "pw-draw-footer" });
  const drawPane = el("div", { class: "pw-tab-pane hidden" }, [
    drawControlsBar,
    slotTogglesRow,
    drawGridEl,
    drawFooterEl,
  ]);

  // ---- Shared Bottom Basket Bar (for Browse mode) ----
  const basketBar = el("div", { class: "pw-basket-bar" });

  function addToBasket({ uid, label, prompt }) {
    const cleanP = String(prompt || "").trim();
    if (!cleanP) return;
    const idx = basket.findIndex((b) => b.uid === uid);
    if (idx >= 0) {
      basket[idx] = { uid, label, prompt: cleanP };
      toast(`已更新搭配篮中的「${label}」`, "info", 1800);
    } else {
      basket.push({ uid, label, prompt: cleanP });
      toast(`🛒 已加入搭配篮：${label}`, "success", 1800);
    }
    renderBasket();
  }

  function renderBasket() {
    clear(basketBar);
    const chips = el("div", { class: "pw-basket-chips" });
    if (!basket.length) {
      chips.append(el("span", { class: "pw-basket-empty", text: "🛒 搭配篮为空：可在上方看图点「加入搭配篮」自由拼装姿势 + 服装 + 场景，或直接点「直插正面框」" }));
    } else {
      for (let i = 0; i < basket.length; i++) {
        const b = basket[i];
        const chip = el("span", { class: "pw-basket-chip", title: b.prompt }, [
          el("span", { text: b.label }),
          el("button", {
            type: "button",
            class: "pw-basket-x",
            text: "×",
            onclick: () => {
              basket.splice(i, 1);
              renderBasket();
            },
          }),
        ]);
        chips.append(chip);
      }
    }

    const appendBasketBtn = el("button", {
      type: "button",
      class: "btn btn-primary btn-sm",
      text: `➕ 追加搭配篮 (${basket.length})`,
      onclick: () => {
        if (!basket.length) return;
        const prompts = basket.map((b) => b.prompt);
        if (typeof onAppend === "function") onAppend(prompts);
        closeModal();
      },
    });
    appendBasketBtn.disabled = basket.length === 0;

    const replaceBasketBtn = el("button", {
      type: "button",
      class: "btn btn-sm",
      text: "🔁 覆盖正面框",
      onclick: () => {
        if (!basket.length) return;
        const prompts = basket.map((b) => b.prompt);
        if (typeof onReplace === "function") onReplace(prompts);
        closeModal();
      },
    });
    replaceBasketBtn.disabled = basket.length === 0;

    const clearBasketBtn = el("button", {
      type: "button",
      class: "btn btn-sm btn-ghost",
      text: "清空",
      onclick: () => {
        basket.length = 0;
        renderBasket();
      },
    });
    clearBasketBtn.disabled = basket.length === 0;

    basketBar.append(chips, el("div", { class: "pw-basket-acts" }, [clearBasketBtn, replaceBasketBtn, appendBasketBtn]));
  }

  // ---- Tab Switching ----
  function switchTab(next) {
    activeTab = next;
    tabBrowseBtn.classList.toggle("active", next === "browse");
    tabDrawBtn.classList.toggle("active", next === "draw");
    browsePane.classList.toggle("hidden", next !== "browse");
    basketBar.classList.toggle("hidden", next !== "browse");
    drawPane.classList.toggle("hidden", next !== "draw");
    if (next === "draw" && slotData.size === 0) {
      const initKeys = SLOT_DEFS.filter((s) => slotEnabled.get(s.key)).map((s) => s.key);
      rollSlots(initKeys);
    }
  }
  tabBrowseBtn.addEventListener("click", () => switchTab("browse"));
  tabDrawBtn.addEventListener("click", () => switchTab("draw"));

  // ---- Helper: Build effective prompt for selected browse item + angle ----
  function getSelectedItemPrompt(item, angleIdx) {
    if (!item) return "";
    const parts = [];
    if (item.prompt) parts.push(item.prompt);
    const angles = Array.isArray(item.angles) ? item.angles : [];
    const ang = angles[angleIdx];
    if (ang && ang.en) {
      const low = parts.join(", ").toLowerCase();
      if (!low.includes(ang.en.toLowerCase())) parts.push(ang.en);
    }
    return parts.filter(Boolean).join(", ");
  }

  function renderCatTabs() {
    clear(catTabsEl);
    for (const m of metaList) {
      const btn = el("button", {
        type: "button",
        class: "pw-cat-btn" + (m.key === currentCatalog ? " active" : ""),
        text: `${m.icon} ${m.label} (${m.total})`,
        onclick: () => {
          if (currentCatalog === m.key) return;
          currentCatalog = m.key;
          currentSubCat = "";
          renderCatTabs();
          renderSubCats();
          loadBrowseList(1);
        },
      });
      catTabsEl.append(btn);
    }
  }

  function renderSubCats() {
    clear(subCatSel);
    subCatSel.append(el("option", { value: "", text: "全部子分类" }));
    const meta = metaList.find((m) => m.key === currentCatalog);
    for (const c of (meta?.cats || [])) {
      subCatSel.append(el("option", { value: c, text: c }));
    }
    subCatSel.value = currentSubCat;
  }

  function renderBrowseGrid() {
    clear(gridEl);
    if (!items.length) {
      gridEl.append(el("div", { class: "db-empty", text: "没有搜到匹配的条目，试试换个关键词或放宽分级" }));
      pagerEl.classList.add("hidden");
      return;
    }
    for (const it of items) {
      const card = el("button", {
        type: "button",
        class: "db-card pw-card" + (selectedItem && selectedItem.id === it.id ? " active" : ""),
        title: `${it.title_zh}${it.cat ? " · " + it.cat : ""}`,
      }, [
        el("div", { class: "db-card-img-wrap pw-card-img-wrap" + (TEXT_CARD_STYLE[it.catalog] ? " pw-char-thumb" : "") }, [
          it.thumb_url
            ? el("img", { class: "db-card-img", src: it.thumb_url, alt: it.title_zh, loading: "lazy", decoding: "async" })
            : (TEXT_CARD_STYLE[it.catalog]
                ? el("div", { class: "pw-char-card pw-char-card-sm" + TEXT_CARD_STYLE[it.catalog].cls }, [
                    el("div", { class: "pw-char-ico", text: TEXT_CARD_STYLE[it.catalog].ico }),
                    el("div", { class: "pw-char-main", text: it.title_zh || it.id }),
                    it.desc_zh ? el("div", { class: "pw-char-sub", text: it.desc_zh }) : null,
                    (it.line && (it.catalog === "characters" || it.catalog === "danbooru_dict")) ? el("span", { class: "pw-char-badge", text: it.line }) : null,
                  ])
                : el("div", { class: "pw-no-img", text: "🖼️" })),
          it.adult ? el("span", { class: "db-card-rating db-r-e", text: "18+" }) : null,
          it.cat ? el("span", { class: "db-card-score", text: it.cat }) : null,
        ]),
        el("div", { class: "pw-card-title", text: it.title_zh || it.id }),
      ]);
      card.addEventListener("click", () => {
        selectedItem = it;
        selectedAngleIdx = 0;
        renderBrowseGrid();
        renderBrowseInspector();
      });
      gridEl.append(card);
    }
    pagerEl.classList.remove("hidden");
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = page >= totalPages;
    pageSpan.textContent = `第 ${page} / ${totalPages} 页`;
  }

  function renderBrowseInspector() {
    clear(browseRight);
    if (!selectedItem) {
      browseRight.append(
        el("div", { class: "db-inspector-empty" }, [
          el("div", { style: "font-size:28px;margin-bottom:8px;", text: "👈" }),
          el("div", { text: "点击左侧任意一张动作/服装卡片" }),
          el("div", { class: "muted", style: "margin-top:4px;font-size:12px;", text: "可看高清预览、切换拍摄角度，并一键加入搭配篮或写入正面框" }),
        ])
      );
      return;
    }

    const it = selectedItem;
    const angles = Array.isArray(it.angles) ? it.angles : [];
    const activeAng = angles[selectedAngleIdx] || null;
    const curThumb = activeAng?.thumb_url || it.thumb_url || activeAng?.full_url || it.full_url || "";
    const curFull = activeAng?.full_url || it.full_url || curThumb;
    const curPrompt = getSelectedItemPrompt(it, selectedAngleIdx);
    const labelWithAng = activeAng?.zh ? `${it.title_zh} (${activeAng.zh})` : it.title_zh;

    const previewImg = el("img", {
      class: "pw-insp-img",
      src: curThumb,
      alt: it.title_zh,
      title: "点击放大看大图",
      decoding: "async",
    });
    previewImg.addEventListener("click", () => openPwLightbox(curFull, labelWithAng, curThumb));

    const tStyle = TEXT_CARD_STYLE[it.catalog];
    const charAvatar = (!curThumb && tStyle)
      ? el("div", { class: "pw-insp-img pw-char-card pw-char-card-sm" + tStyle.cls, style: "cursor:default;" }, [
          el("div", { class: "pw-char-ico", text: tStyle.ico }),
          it.line ? el("span", { class: "pw-char-badge", text: it.line }) : null,
        ])
      : null;

    const headerInfo = el("div", { class: "pw-insp-head" }, [
      curThumb ? previewImg : charAvatar,
      el("div", { class: "pw-insp-meta" }, [
        el("div", { class: "pw-insp-title-row" }, [
          el("span", { class: "pw-insp-title", text: it.title_zh }),
          it.adult ? el("span", { class: "db-card-rating db-r-e", style: "position:static;", text: "18+" }) : null,
        ]),
        el("div", { class: "pw-insp-sub", text: [it.line, it.cat, it.id].filter(Boolean).join(" · ") }),
        it.desc_zh && it.desc_zh !== it.title_zh ? el("div", { class: "pw-insp-desc", text: it.desc_zh }) : null,
      ]),
    ]);

    let angleBlock = null;
    if (angles.length > 1) {
      const angBtns = el("div", { class: "pw-angle-btns" });
      angles.forEach((a, idx) => {
        angBtns.append(
          el("button", {
            type: "button",
            class: "db-mini-chip" + (idx === selectedAngleIdx ? " active" : ""),
            text: a.zh || a.en || `变体 ${idx + 1}`,
            onclick: () => {
              selectedAngleIdx = idx;
              renderBrowseInspector();
            },
          })
        );
      });
      angleBlock = el("div", { class: "pw-insp-sec" }, [
        el("div", { class: "pw-sec-lbl", text: `📐 选择角度 / 变体 (${angles.length})` }),
        angBtns,
      ]);
    }

    const promptBox = el("div", { class: "pw-insp-sec" }, [
      el("div", { class: "pw-sec-lbl", text: "✨ 清洗后的 NovelAI 英文提示词（已去占位测试词）" }),
      el("div", { class: "pw-prompt-preview", text: curPrompt }),
    ]);

    const addBasketBtn = el("button", {
      type: "button",
      class: "btn btn-sm",
      text: "🛒 加入下方搭配篮",
      onclick: () => addToBasket({ uid: `${currentCatalog}:${it.id}`, label: labelWithAng, prompt: curPrompt }),
    });
    const directAppendBtn = el("button", {
      type: "button",
      class: "btn btn-primary btn-sm",
      text: "⚡ 直接追加到正面框",
      onclick: () => {
        if (!curPrompt) return;
        if (typeof onAppend === "function") onAppend([curPrompt]);
        closeModal();
      },
    });
    const copyBtn = el("button", {
      type: "button",
      class: "btn btn-sm btn-ghost",
      text: "📋 复制词",
      onclick: async () => {
        if (await copyText(curPrompt)) toast("已复制提示词 ✅", "success", 1800);
        else toast("复制失败", "error", 1800);
      },
    });

    browseRight.append(
      headerInfo,
      angleBlock || "",
      promptBox,
      el("div", { class: "db-insp-footer" }, [directAppendBtn, addBasketBtn, copyBtn]),
    );
  }

  async function loadBrowseList(targetPage = 1) {
    if (loadingBrowse) return;
    loadingBrowse = true;
    page = Math.max(1, targetPage);
    statusEl.textContent = "⏳ 正在检索词库...";
    try {
      const qs = new URLSearchParams({
        catalog: currentCatalog,
        cat: currentSubCat,
        q: currentQuery,
        adult: adultMode,
        page: String(page),
        limit: "20",
      });
      const res = await get(`/api/posewear/list?${qs.toString()}`);
      items = res?.items || [];
      totalItems = res?.total || 0;
      totalPages = Math.max(1, res?.total_pages || 1);
      statusEl.textContent = `共匹配 ${totalItems} 条 · 第 ${page} / ${totalPages} 页`;
      if (items.length && (!selectedItem || !items.some((x) => x.id === selectedItem.id))) {
        selectedItem = items[0];
        selectedAngleIdx = 0;
      } else if (!items.length) {
        selectedItem = null;
      }
      renderBrowseGrid();
      renderBrowseInspector();
    } catch (e) {
      statusEl.textContent = "❌ 加载失败: " + e.message;
      toast("读取 PoseWear 失败: " + e.message, "error");
    } finally {
      loadingBrowse = false;
    }
  }

  // ---- Tab 2: Blind-Box Render & Roll ----
  function renderSlotToggles() {
    clear(slotTogglesRow);
    slotTogglesRow.append(el("span", { class: "pw-draw-lbl", text: "启用槽位:" }));
    for (const s of SLOT_DEFS) {
      const on = !!slotEnabled.get(s.key);
      const b = el("button", {
        type: "button",
        class: "db-mini-chip" + (on ? " active" : ""),
        text: `${on ? "✓ " : "+ "}${s.label}`,
        onclick: () => {
          const next = !slotEnabled.get(s.key);
          if (next && s.adultOnly && drawAdultMode === "safe") {
            setDrawAdult("all");
            toast("已自动切换分级为「全部」以启用 18+ 道具槽位", "info", 2400);
          }
          slotEnabled.set(s.key, next);
          renderSlotToggles();
          if (next && !slotData.has(s.key)) {
            rollSlots([s.key]);
          } else {
            renderDrawGrid();
          }
        },
      });
      slotTogglesRow.append(b);
    }
  }

  async function rollSlots(keys) {
    if (drawLoading || !keys.length) return;
    drawLoading = true;
    rollAllBtn.disabled = true;
    try {
      const exclude = [];
      for (const k of keys) {
        const prev = slotData.get(k);
        if (prev?.id) exclude.push(prev.id);
      }
      const qs = new URLSearchParams({
        slots: keys.join(","),
        char_mode: charMode,
        char_series: charSeries,
        pose_lib: poseLib,
        people: peopleMode,
        outfit: outfitPool,
        adult: drawAdultMode,
        exclude: exclude.join(","),
      });
      const res = await get(`/api/posewear/draw?${qs.toString()}`);
      const drawn = res?.slots || {};
      for (const k of keys) {
        if (drawn[k]) slotData.set(k, drawn[k]);
      }
      renderDrawGrid();
    } catch (e) {
      toast("盲盒抽取失败: " + e.message, "error");
    } finally {
      drawLoading = false;
      rollAllBtn.disabled = false;
    }
  }

  function renderDrawGrid() {
    clear(drawGridEl);
    const activeSlots = SLOT_DEFS.filter((s) => slotEnabled.get(s.key));
    if (!activeSlots.length) {
      drawGridEl.append(el("div", { class: "db-empty", text: "请在上方至少勾选 1 个槽位" }));
    } else {
      for (const s of activeSlots) {
        const it = slotData.get(s.key);
        const locked = !!slotLocked.get(s.key);
        const imgSrc = it?.thumb_url || "";
        const fullSrc = it?.full_url || imgSrc;

        let visualBox;
        if (TEXT_CARD_STYLE[s.key] && !imgSrc) {
          // 专属精美文字卡（角色 / 身体部位 / 镜头画幅 / 配饰鞋袜 / 质感媒介 / 情趣道具）
          const tSt = TEXT_CARD_STYLE[s.key];
          const badges = Array.isArray(it?.badges) ? it.badges : [];
          const cardIco = s.key === "character" ? (it?.mode === "oc" ? "✨" : "🎮") : tSt.ico;
          visualBox = el("div", { class: "pw-slot-img-box pw-char-card" + tSt.cls }, [
            it?.adult ? el("span", { class: "db-card-rating db-r-e", text: "18+" }) : null,
            el("div", { class: "pw-char-ico", text: cardIco }),
            el("div", { class: "pw-char-main", text: it?.title_zh || "抽取中..." }),
            it?.sub_zh ? el("div", { class: "pw-char-sub", text: it.sub_zh }) : null,
            badges.length
              ? el("div", { class: "pw-char-badges" }, badges.map((b) => el("span", { class: "pw-char-badge", text: b })))
              : null,
          ]);
        } else {
          const thumbNode = imgSrc
            ? el("img", {
                class: "pw-slot-img",
                src: imgSrc,
                alt: it?.title_zh || "",
                title: "点击放大预览",
                onclick: () => openPwLightbox(fullSrc, `${s.label} · ${it?.title_zh || ""}`, imgSrc),
              })
            : el("div", { class: "pw-slot-img pw-no-img", text: "🎲" });
          visualBox = el("div", { class: "pw-slot-img-box" }, [
            thumbNode,
            it?.adult ? el("span", { class: "db-card-rating db-r-e", text: "18+" }) : null,
          ]);
        }

        const lockBtn = el("button", {
          type: "button",
          class: "ra-act-ico" + (locked ? " active" : ""),
          text: locked ? "🔒" : "🔓",
          title: locked ? "已锁定（点此解锁）" : "锁定此槽位（全部重抽时保留）",
          onclick: () => {
            slotLocked.set(s.key, !locked);
            renderDrawGrid();
          },
        });
        const rerollBtn = el("button", {
          type: "button",
          class: "ra-act-ico",
          text: "🎲",
          title: `单独重抽「${s.label}」`,
          onclick: () => rollSlots([s.key]),
        });

        const card = el("div", { class: "pw-slot-card" + (locked ? " locked" : "") }, [
          el("div", { class: "pw-slot-head" }, [
            el("span", { class: "pw-slot-name", text: s.label }),
            el("div", { class: "pw-slot-ops" }, [lockBtn, rerollBtn]),
          ]),
          visualBox,
          el("div", { class: "pw-slot-title", text: it ? (it.angle_zh ? `${it.title_zh} (${it.angle_zh})` : it.title_zh) : "抽取中..." }),
          el("div", { class: "pw-slot-en", text: it?.prompt || "", title: it?.prompt || "" }),
        ]);
        drawGridEl.append(card);
      }
    }

    // Footer actions
    clear(drawFooterEl);
    const activePrompts = activeSlots.map((s) => slotData.get(s.key)?.prompt).filter(Boolean);
    const appendBtn = el("button", {
      type: "button",
      class: "btn btn-primary btn-sm",
      text: `➕ 将这 ${activePrompts.length} 项追加到正面框`,
      onclick: () => {
        if (!activePrompts.length) return;
        if (typeof onAppend === "function") onAppend(activePrompts);
        closeModal();
      },
    });
    appendBtn.disabled = activePrompts.length === 0;

    const replaceBtn = el("button", {
      type: "button",
      class: "btn btn-sm",
      text: "🔁 覆盖正面框",
      onclick: () => {
        if (!activePrompts.length) return;
        if (typeof onReplace === "function") onReplace(activePrompts);
        closeModal();
      },
    });
    replaceBtn.disabled = activePrompts.length === 0;

    const toBasketBtn = el("button", {
      type: "button",
      class: "btn btn-sm btn-ghost",
      text: "🛒 送入搭配篮去微调",
      onclick: () => {
        for (const s of activeSlots) {
          const it = slotData.get(s.key);
          if (!it?.prompt) continue;
          const lbl = it.angle_zh ? `${it.title_zh} (${it.angle_zh})` : it.title_zh;
          const uid = `draw:${s.key}`;
          const idx = basket.findIndex((b) => b.uid === uid);
          if (idx >= 0) basket[idx] = { uid, label: lbl, prompt: it.prompt };
          else basket.push({ uid, label: lbl, prompt: it.prompt });
        }
        renderBasket();
        switchTab("browse");
        toast("🛒 已送入搭配篮，可继续挑图增删", "success", 2200);
      },
    });
    toBasketBtn.disabled = activePrompts.length === 0;

    drawFooterEl.append(appendBtn, replaceBtn, toBasketBtn);
  }

  // ---- Init ----
  modal.append(header, browsePane, basketBar, drawPane);
  overlay.append(modal);
  lockBodyScroll(true);
  document.body.append(overlay);
  renderBasket();
  renderSlotToggles();

  (async () => {
    try {
      const res = await get("/api/posewear/meta");
      metaList = res?.catalogs || [];
      renderCatTabs();
      renderSubCats();
      await loadBrowseList(1);
    } catch (e) {
      statusEl.textContent = "❌ 初始化词库失败: " + e.message;
      toast("加载 PoseWear 词库失败: " + e.message, "error");
    }
  })();
}
