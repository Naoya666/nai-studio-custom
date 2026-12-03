import {get, post} from "./api.js";
import {el, clear, toast, bus} from "./ui.js";
import {openLightbox} from "./components/lightbox.js";

const STYLE_STOPWORDS = new Set([
  "masterpiece", "best quality", "high quality", "great quality", "good quality",
  "amazing quality", "very aesthetic", "aesthetic", "absurdres", "highres",
  "incredibly absurdres", "newest", "recent", "latest", "location", "no text",
  "1girl", "solo", "official art", "official style",
]);

/** 去掉预设名前面重复的「NAI 5 |」「NAI 4.5 优先｜」等前缀，仅用于界面展示，不改动存储主键 */
function cleanDisplayName(rawName) {
  const s = String(rawName || "").trim();
  const stripped = s
    .replace(/^\s*(?:NAI\s*(?:4\.5|5)(?:\s*(?:优先|原文标注))?|两版待测)\s*[|｜]\s*/i, "")
    .replace(/\s*[|｜]\s*/g, " · ")
    .trim();
  return stripped || s;
}

/** 提取模型版本信息用于统一徽章展示 */
function modelTagInfo(modelOrProfile) {
  if (modelOrProfile && typeof modelOrProfile === "object") {
    if (modelOrProfile.dual_model) return { text: "4.5 / 5", cls: "sp-m-dual", code: "dual" };
    modelOrProfile = modelOrProfile.model;
  }
  const m = String(modelOrProfile || "");
  if (m.startsWith("nai-diffusion-5")) return { text: "NAI 5", cls: "sp-m-5", code: "5" };
  if (m.startsWith("nai-diffusion-4-5")) return { text: "NAI 4.5", cls: "sp-m-45", code: "4.5" };
  return { text: "其它", cls: "sp-m-other", code: "other" };
}

function makeModelPill(modelOrProfile) {
  const info = modelTagInfo(modelOrProfile);
  return el("span", { class: `sp-model-pill ${info.cls}`, text: info.text });
}

/** 从画风固定正面提示词提取归一化画师集合 (无画师词时退回一般风格词) */
function extractStyleTokens(positive) {
  const s = String(positive || "").replace(/\/\*[\s\S]*?\*\//g, "");
  const rawParts = s
    .replace(/-?\d*\.?\d+::/g, ",")
    .replace(/::/g, ",")
    .replace(/[{}[\]()]/g, "")
    .split(/[,\n]+/)
    .map((x) => x.replace(/:\s*-?\d*\.?\d+$/, "").trim())
    .filter(Boolean);

  const artists = new Set();
  const general = new Set();
  for (const part of rawParts) {
    const low = part.toLowerCase().replace(/\s+/g, " ").trim();
    if (!low) continue;
    const m = /^(?:artist:\s*|by\s+)(.+)$/i.exec(low);
    if (m) {
      const a = m[1].trim().replaceAll("_", " ");
      if (a) artists.add(a);
    } else {
      const g = low.replaceAll("_", " ");
      if (g.length >= 2 && !STYLE_STOPWORDS.has(g) && !/^year\s+\d{4}$/.test(g)) {
        general.add(g);
      }
    }
  }
  return artists.size ? { mode: "artist", set: artists } : { mode: "tag", set: general };
}

/** 离线计算与 target 最相似的画风 (Jaccard 相似度 + 重合词列表) */
function findSimilarProfiles(target, allEntries, limit = 8) {
  if (!target) return [];
  const base = extractStyleTokens(target.positive);
  if (!base.set.size) return [];
  const scored = [];
  for (const item of allEntries) {
    if (item.name === target.name) continue;
    const other = extractStyleTokens(item.positive);
    if (!other.set.size) continue;
    if (base.mode === "artist" && other.mode !== "artist") continue;
    const shared = [];
    for (const tok of base.set) {
      if (other.set.has(tok)) shared.push(tok);
    }
    if (!shared.length) continue;
    const unionSize = base.set.size + other.set.size - shared.length;
    const jaccard = shared.length / unionSize;
    scored.push({
      profile: item,
      score: Math.round(jaccard * 100),
      shared,
      mode: base.mode,
    });
  }
  scored.sort((a, b) => (b.score - a.score) || (b.shared.length - a.shared.length));
  return scored.slice(0, limit);
}

export function profilePanel(controls, applyModel, estimate) {
  const panel = el("details", {class: "card sp-card"});
  panel.open = true;
  const summaryCount = el("span", {class: "sp-sum-meta", text: ""});
  panel.append(el("summary", {class: "sp-summary"}, [el("span", {text: "🎨 画风预设"}), summaryCount]));

  const search = el("input", {type: "search", placeholder: "搜名称、画师或关键词，例如 水彩", autocomplete: "off"});

  // 快捷模型筛选: 全部 / NAI 5 / NAI 4.5 + ⭐ 收藏
  let modelFilter = "all"; // "all" | "5" | "4.5"
  let onlyStarred = false;
  const modelBtns = new Map();
  const modelSeg = el("div", {class: "sp-seg"});
  for (const [id, label] of [["all", "全部"], ["5", "NAI 5"], ["4.5", "NAI 4.5"]]) {
    const b = el("button", {
      type: "button",
      class: "sp-seg-btn" + (id === modelFilter ? " active" : ""),
      text: label,
    });
    b.addEventListener("click", () => {
      modelFilter = id;
      for (const [k, btn] of modelBtns) btn.classList.toggle("active", k === modelFilter);
      fill();
    });
    modelBtns.set(id, b);
    modelSeg.append(b);
  }
  const starFilterBtn = el("button", {
    type: "button",
    class: "sp-mini-btn",
    text: "⭐ 收藏 (0)",
    title: "仅显示已星标收藏的常用画风",
  });
  const filterRow = el("div", {class: "sp-filter-row"}, [modelSeg, starFilterBtn]);

  // ---- 美观对齐的自定义画风下拉选择器 (.sp-picker) ----
  const pickerWrap = el("div", {class: "sp-picker"});
  const triggerBody = el("span", {class: "sp-trigger-body"});
  const triggerCount = el("span", {class: "sp-trigger-count"});
  const triggerCaret = el("span", {class: "sp-trigger-caret", text: "▾"});
  const triggerBtn = el("button", {type: "button", class: "sp-trigger"}, [
    triggerBody,
    triggerCount,
    triggerCaret,
  ]);
  const dropdown = el("div", {class: "sp-dropdown hidden"});
  const dropdownList = el("div", {class: "sp-dropdown-list"});
  dropdown.append(dropdownList);
  pickerWrap.append(triggerBtn, dropdown);

  const collator = new Intl.Collator("zh-CN", {numeric: true});
  const normalize = value => value.normalize("NFKC").toLowerCase().replaceAll("_", " ");

  const starBtn = el("button", {
    type: "button",
    class: "sp-mini-btn",
    text: "☆ 收藏置顶",
    title: "星标后该画风自动排在下拉列表最前面",
    disabled: true,
  });
  const similarBtn = el("button", {
    type: "button",
    class: "sp-mini-btn",
    text: "🔎 找相似",
    title: "离线对比 500 套预设的画师重合度，找出最像的画风",
    disabled: true,
  });
  const clearCoverBtn = el("button", {
    type: "button",
    class: "sp-mini-btn sp-mini-danger hidden",
    text: "🖼️ 清封面",
    title: "清除当前画风的预览封面图",
  });
  const deleteProfileBtn = el("button", {
    type: "button",
    class: "sp-mini-btn sp-mini-danger",
    text: "🗑️ 删除预设",
    title: "永久删除当前选中的画风预设（含绑定封面）",
  });
  deleteProfileBtn.disabled = true;
  const actionRow = el("div", {class: "sp-actions"}, [starBtn, similarBtn, clearCoverBtn, deleteProfileBtn]);

  const coverBox = el("div", {class: "sp-cover-box hidden"});
  const similarBox = el("div", {class: "sp-similar-box hidden"});

  const name = el("input", {placeholder: "预设名称"});
  const positive = el("textarea", {placeholder: "固定正面提示词"});
  const negative = el("textarea", {placeholder: "固定负面提示词"});
  const dualCb = el("input", {type: "checkbox"});
  const dualLabel = el("label", {class: "sp-dual-check", title: "勾选后该画风在 NAI 5 和 NAI 4.5 两个分类下都能选，并自动匹配当前模型推荐采样参数"}, [
    dualCb,
    el("span", {text: "4.5 / 5 两版通用"}),
  ]);
  const save = el("button", {type: "button", class: "btn btn-primary btn-sm", style: "width:auto;", text: "💾 保存画风与当前采样参数"});
  const saveRow = el("div", {class: "sp-save-row"}, [dualLabel, save]);
  const fields = {model:"model", steps:"steps", sampler:"sampler", guidance:"scale", rescale:"cfgRescale"};

  let entries = [];
  let activeName = "";
  let matches = [];
  let similarOpen = false;
  let dropdownOpen = false;
  let renderedCount = 0;
  const CHUNK_SIZE = 80;

  function sortEntries(rows) {
    return [...rows].sort((a, b) => {
      const sDiff = (b.starred ? 1 : 0) - (a.starred ? 1 : 0);
      if (sDiff) return sDiff;
      return collator.compare(cleanDisplayName(a.name), cleanDisplayName(b.name));
    });
  }

  function setEntries(rows) {
    entries = sortEntries(rows);
    const starCount = entries.filter(p => p.starred).length;
    const coverCount = entries.filter(p => p.has_cover).length;
    starFilterBtn.textContent = `⭐ 收藏 (${starCount})`;
    summaryCount.textContent = `共 ${entries.length} 套${starCount ? ` · ⭐${starCount}` : ""}${coverCount ? ` · 🖼️${coverCount}` : ""}`;
  }

  function currentProfile() {
    return entries.find(item => item.name === activeName) || null;
  }

  function closeDropdown() {
    if (!dropdownOpen) return;
    dropdownOpen = false;
    dropdown.classList.add("hidden");
    triggerBtn.classList.remove("open");
  }

  function renderOptionRow(p) {
    const clean = cleanDisplayName(p.name);
    const rightNodes = [];
    if (p.starred) rightNodes.push(el("span", {class: "sp-opt-star", text: "⭐", title: "已收藏置顶"}));
    if (p.has_cover && p.cover_url) {
      rightNodes.push(el("img", {
        class: "sp-opt-thumb",
        src: p.cover_url,
        alt: "",
        loading: "lazy",
        decoding: "async",
      }));
    }
    const row = el("button", {
      type: "button",
      class: "sp-opt" + (p.name === activeName ? " active" : ""),
      title: clean,
    }, [
      makeModelPill(p),
      el("span", {class: "sp-opt-name", text: clean}),
      rightNodes.length ? el("span", {class: "sp-opt-right"}, rightNodes) : null,
    ]);
    row.addEventListener("click", (e) => {
      e.stopPropagation();
      closeDropdown();
      selectProfile(p.name);
    });
    return row;
  }

  function appendMoreOptions() {
    if (renderedCount >= matches.length) return;
    const end = Math.min(matches.length, renderedCount + CHUNK_SIZE);
    const frag = document.createDocumentFragment();
    for (let i = renderedCount; i < end; i++) {
      frag.append(renderOptionRow(matches[i]));
    }
    dropdownList.append(frag);
    renderedCount = end;
  }

  function renderDropdownList() {
    clear(dropdownList);
    renderedCount = 0;
    if (!matches.length) {
      dropdownList.append(
        el("div", {
          class: "sp-opt-empty",
          text: onlyStarred ? "还没有收藏的画风，选中任意画风后点「☆ 收藏置顶」" : "没有匹配的画风预设",
        })
      );
      return;
    }
    // 顶部放一个「取消选择」选项, 方便回到空白自由绘制
    if (activeName) {
      const clearRow = el("button", {type: "button", class: "sp-opt sp-opt-clear"}, [
        el("span", {class: "sp-model-pill sp-m-clear", text: "自由"}),
        el("span", {class: "sp-opt-name", text: "不使用画风预设（清空固定词）"}),
      ]);
      clearRow.addEventListener("click", (e) => {
        e.stopPropagation();
        closeDropdown();
        selectProfile("");
      });
      dropdownList.append(clearRow);
    }
    appendMoreOptions();
  }

  dropdownList.addEventListener("scroll", () => {
    if (dropdownList.scrollTop + dropdownList.clientHeight >= dropdownList.scrollHeight - 120) {
      appendMoreOptions();
    }
  }, {passive: true});

  function renderTrigger() {
    clear(triggerBody);
    const p = matches.some(item => item.name === activeName) ? currentProfile() : null;
    if (p) {
      triggerBody.append(
        makeModelPill(p),
        el("span", {class: "sp-trigger-name", text: (p.starred ? "⭐ " : "") + cleanDisplayName(p.name)}),
      );
    } else {
      let placeholder = "选择画风预设";
      if (onlyStarred && !matches.length) placeholder = "暂无收藏画风";
      else if (!matches.length) placeholder = "没有匹配的画风";
      triggerBody.append(el("span", {class: "sp-trigger-placeholder", text: placeholder}));
    }
    triggerCount.textContent = matches.length ? `${matches.length} 套` : "0";
    triggerBtn.disabled = !matches.length && !activeName;
  }

  triggerBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (dropdownOpen) {
      closeDropdown();
    } else {
      dropdownOpen = true;
      renderDropdownList();
      dropdown.classList.remove("hidden");
      triggerBtn.classList.add("open");
      const activeEl = dropdownList.querySelector(".sp-opt.active");
      if (activeEl) activeEl.scrollIntoView({block: "nearest"});
    }
  });
  document.addEventListener("click", (e) => {
    if (dropdownOpen && !pickerWrap.contains(e.target)) closeDropdown();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dropdownOpen) closeDropdown();
  });

  function renderProfileExtras() {
    const p = currentProfile();
    starBtn.disabled = !p;
    similarBtn.disabled = !p;
    deleteProfileBtn.disabled = !p;
    if (!p) {
      starBtn.textContent = "☆ 收藏置顶";
      starBtn.classList.remove("active");
      clearCoverBtn.classList.add("hidden");
      coverBox.classList.add("hidden");
      similarBox.classList.add("hidden");
      similarOpen = false;
      similarBtn.classList.remove("active");
      return;
    }

    starBtn.textContent = p.starred ? "⭐ 已收藏" : "☆ 收藏置顶";
    starBtn.classList.toggle("active", !!p.starred);
    clearCoverBtn.classList.toggle("hidden", !p.has_cover);

    clear(coverBox);
    coverBox.classList.remove("hidden");
    if (p.has_cover && p.cover_url) {
      const thumb = el("img", {
        class: "sp-cover-img",
        src: p.cover_url,
        alt: p.name,
        title: "点击查看大图预览",
        decoding: "async",
      });
      thumb.addEventListener("click", () => openLightbox(p.cover_url, `画风封面 · ${cleanDisplayName(p.name)}`));
      const tokInfo = extractStyleTokens(p.positive);
      const subText = tokInfo.mode === "artist"
        ? `含 ${tokInfo.set.size} 位画师 · 点击封面可放大`
        : "点击封面可放大预览";
      coverBox.append(
        thumb,
        el("div", {class: "sp-cover-meta"}, [
          el("div", {class: "sp-cover-title-row"}, [
            makeModelPill(p),
            el("span", {class: "sp-cover-name", text: cleanDisplayName(p.name)}),
          ]),
          el("div", {class: "sp-cover-sub", text: subText}),
        ]),
      );
    } else {
      coverBox.append(
        el("div", {class: "sp-cover-hint", text: "💡 画完图后点右侧「🖼️ 设为画风封面」即可绑定效果图预览"}),
      );
    }

    if (similarOpen) renderSimilar();
  }

  function renderSimilar() {
    const p = currentProfile();
    clear(similarBox);
    if (!p || !similarOpen) {
      similarBox.classList.add("hidden");
      return;
    }
    similarBox.classList.remove("hidden");
    const results = findSimilarProfiles(p, entries, 8);
    const head = el("div", {class: "sp-sim-head"}, [
      el("span", {text: results.length ? `🔎 与当前画风最相似（Top ${results.length}）` : "🔎 相似画风"}),
      el("button", {
        type: "button",
        class: "sp-sim-close",
        text: "收起",
        onclick: () => {
          similarOpen = false;
          similarBtn.classList.remove("active");
          similarBox.classList.add("hidden");
        },
      }),
    ]);
    similarBox.append(head);

    if (!results.length) {
      similarBox.append(el("div", {class: "sp-sim-empty", text: "暂未在其余画风中发现明显画师重合（该画风较独特）"}));
      return;
    }

    const listEl = el("div", {class: "sp-sim-list"});
    for (const r of results) {
      const item = r.profile;
      const thumbNode = item.has_cover && item.cover_url
        ? el("img", {class: "sp-sim-thumb", src: item.cover_url, alt: item.name, decoding: "async"})
        : el("span", {class: "sp-sim-thumb sp-sim-thumb-empty", text: "🎨"});
      const sharedPreview = r.shared.slice(0, 4).join(", ") + (r.shared.length > 4 ? ` 等${r.shared.length}项` : "");
      const clean = cleanDisplayName(item.name);
      const row = el("button", {type: "button", class: "sp-sim-item", title: `点击切换到「${clean}」`}, [
        thumbNode,
        el("div", {class: "sp-sim-info"}, [
          el("div", {class: "sp-sim-top"}, [
            makeModelPill(item),
            el("span", {class: "sp-sim-name", text: (item.starred ? "⭐ " : "") + clean}),
            el("span", {class: "sp-sim-score", text: `${r.score}%`}),
          ]),
          el("div", {class: "sp-sim-shared", text: `重合 ${r.shared.length} ${r.mode === "artist" ? "位画师" : "个词"}: ${sharedPreview}`}),
        ]),
      ]);
      row.addEventListener("click", () => {
        if (onlyStarred && !item.starred) {
          onlyStarred = false;
          starFilterBtn.classList.remove("active");
        }
        if (modelFilter !== "all" && !item.dual_model && modelTagInfo(item).code !== modelFilter) {
          modelFilter = "all";
          for (const [k, btn] of modelBtns) btn.classList.toggle("active", k === "all");
        }
        search.value = "";
        selectProfile(item.name);
        toast(`已切换至相似画风「${clean}」`, "info", 2200);
      });
      listEl.append(row);
    }
    similarBox.append(listEl);
  }

  function fill() {
    const query = normalize(search.value).trim().replace(/(?:nai|v)\s*(4\.5|5)(?=\s|$)/g, "$1");
    const words = query.split(/\s+/).filter(Boolean);
    matches = entries.filter(p => {
      if (onlyStarred && !p.starred) return false;
      if (modelFilter === "5" && !p.dual_model && !p.model.startsWith("nai-diffusion-5")) return false;
      if (modelFilter === "4.5" && !p.dual_model && !p.model.startsWith("nai-diffusion-4-5")) return false;
      const text = normalize(p.name + " " + p.positive);
      return words.every(word => {
        if (word === "4.5") return p.dual_model || p.model.startsWith("nai-diffusion-4-5");
        if (word === "5") return p.dual_model || p.model.startsWith("nai-diffusion-5");
        return text.includes(word);
      });
    });
    renderTrigger();
    if (dropdownOpen) renderDropdownList();
    renderProfileExtras();
  }

  starFilterBtn.addEventListener("click", () => {
    onlyStarred = !onlyStarred;
    starFilterBtn.classList.toggle("active", onlyStarred);
    fill();
  });

  search.oninput = fill;
  search.onkeydown = event => {
    if (event.isComposing || event.key !== "Enter" || matches.length !== 1) return;
    event.preventDefault();
    selectProfile(matches[0].name);
  };

  async function selectProfile(profileName) {
    activeName = profileName || "";
    const p = currentProfile();
    name.value = p?.name ?? "";
    positive.value = p?.positive ?? "";
    negative.value = p?.negative ?? "";
    dualCb.checked = !!p?.dual_model;
    renderTrigger();
    renderProfileExtras();
    if (!p) return;
    try {
      if (p.dual_model) {
        // 两版通用画风: 优先跟随当前筛选标签 (NAI 5 / NAI 4.5); 若在「全部」下则沿用顶部已选模型
        const curModel = String(controls.model.get() || "");
        const useV5 = modelFilter === "5"
          ? true
          : modelFilter === "4.5"
            ? false
            : curModel.startsWith("nai-diffusion-5");
        const targetModel = useV5 ? "nai-diffusion-5-full" : "nai-diffusion-4-5-full";
        const presetParams = useV5
          ? { sampler: "k_dpmpp_2m_sde", steps: 23, guidance: 7.5, rescale: 0.0 }
          : { sampler: "k_euler_ancestral", steps: 28, guidance: 6.5, rescale: 0.0 };
        controls.model.set(targetModel);
        await applyModel();
        controls.sampler.set(presetParams.sampler);
        controls.steps.set(presetParams.steps);
        controls.scale.set(presetParams.guidance);
        controls.cfgRescale.set(presetParams.rescale);
        estimate();
        toast(`已按 ${useV5 ? "NAI 5 (23步)" : "NAI 4.5 (28步)"} 最佳参数加载「${cleanDisplayName(p.name)}」`, "info", 2600);
      } else {
        controls.model.set(p.model);
        await applyModel();
        for (const [k, field] of Object.entries(fields)) controls[field].set(p[k]);
        estimate();
      }
    } catch (e) {
      toast(e.message, "error");
    }
  }

  starBtn.addEventListener("click", async () => {
    const p = currentProfile();
    if (!p) return;
    const nextStar = !p.starred;
    try {
      await post("/api/studio-profiles/star", {name: p.name, starred: nextStar});
      p.starred = nextStar;
      setEntries(entries);
      fill();
      toast(nextStar ? `已星标置顶「${cleanDisplayName(p.name)}」 ⭐` : `已取消收藏「${cleanDisplayName(p.name)}」`, "success", 2400);
    } catch (e) {
      toast(e.message, "error");
    }
  });

  similarBtn.addEventListener("click", () => {
    if (!currentProfile()) return;
    similarOpen = !similarOpen;
    similarBtn.classList.toggle("active", similarOpen);
    renderSimilar();
  });

  deleteProfileBtn.addEventListener("click", async () => {
    const p = currentProfile();
    if (!p) return;
    const label = cleanDisplayName(p.name);
    if (!window.confirm(`确定要永久删除画风预设「${label}」吗？\n（同时会删除它的封面图，操作不可撤销）`)) return;
    try {
      await post("/api/studio-profiles/delete", {name: p.name});
      activeName = "";
      name.value = "";
      positive.value = "";
      negative.value = "";
      dualCb.checked = false;
      entries = entries.filter(item => item.name !== p.name);
      setEntries(entries);
      fill();
      toast(`🗑️ 已删除画风预设「${label}」`, "success", 2800);
    } catch (e) {
      toast("删除预设失败: " + e.message, "error", 3500);
    }
  });

  clearCoverBtn.addEventListener("click", async () => {
    const p = currentProfile();
    if (!p || !p.has_cover) return;
    try {
      await post("/api/studio-profiles/cover", {name: p.name, clear: true});
      p.has_cover = false;
      p.cover_url = "";
      setEntries(entries);
      fill();
      toast(`已清除「${cleanDisplayName(p.name)}」的封面图`, "info", 2200);
    } catch (e) {
      toast(e.message, "error");
    }
  });

  async function refreshList() {
    const rows = await get("/api/studio-profiles?_t=" + Date.now());
    setEntries(rows);
    fill();
  }

  async function setCoverFromPath(imagePath) {
    const targetName = (name.value || activeName || "").trim();
    if (!targetName) {
      toast("请先在左侧选择一个画风预设，再设置封面图", "warning", 3500);
      return;
    }
    if (!imagePath) {
      toast("当前没有可设为封面的输出图片", "warning");
      return;
    }
    try {
      const res = await post("/api/studio-profiles/cover", {name: targetName, image_path: imagePath});
      const existing = entries.find(item => item.name === targetName);
      if (existing) {
        existing.has_cover = true;
        existing.cover_url = res.cover_url;
        activeName = targetName;
        setEntries(entries);
        fill();
      } else {
        await refreshList();
      }
      toast(`已设为「${cleanDisplayName(targetName)}」的画风封面 🖼️`, "success", 3200);
    } catch (e) {
      toast("设置封面失败: " + e.message, "error", 4000);
    }
  }

  save.onclick = async () => {
    try {
      if (!name.value.trim()) throw Error("请输入预设名称");
      const trimmed = name.value.trim();
      const existing = entries.find(item => item.name === trimmed);
      const p = {
        name: trimmed,
        positive: positive.value,
        negative: negative.value,
        starred: !!existing?.starred,
        dual_model: !!dualCb.checked,
      };
      for (const [k, field] of Object.entries(fields)) p[k] = controls[field].get();
      await post("/api/studio-profiles", p);
      activeName = p.name;
      search.value = "";
      await refreshList();
      toast("已保存画风和采样参数", "success");
    } catch (e) { toast(e.message, "error"); }
  };

  const body = el("div", {style: "display:grid;gap:.55rem;margin-top:.6rem"});
  body.append(
    el("label", {style: "display:grid;gap:.25rem"}, ["搜索画风", search]),
    filterRow,
    el("div", {style: "display:grid;gap:.25rem"}, [el("span", {class: "sp-field-lbl", text: "已存画风"}), pickerWrap]),
    actionRow,
    coverBox,
    similarBox,
    el("label", {style: "display:grid;gap:.25rem"}, ["预设名称", name]),
    el("label", {style: "display:grid;gap:.25rem"}, ["固定正面提示词", positive]),
    el("label", {style: "display:grid;gap:.25rem"}, ["固定负面提示词", negative]),
    saveRow,
  );
  panel.append(body);
  bus.on("studio-profiles:updated", () => {
    refreshList().catch(() => {});
  });
  bus.on("studio-profiles:apply-draft", (ev) => {
    if (!ev) return;
    activeName = "";
    name.value = "";
    positive.value = ev.positive || "";
    if (ev.negative !== undefined) negative.value = ev.negative || "";
    dualCb.checked = false;
    fill();
  });
  refreshList().catch(e => toast(e.message, "error"));

  function stripPresetPrefix(fullText, presetText) {
    const cleanPreset = String(presetText || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const pToks = cleanPreset
      .split(/[,，\n]+/)
      .map(t => t.trim().replace(/\s+/g, " ").toLowerCase())
      .filter(Boolean);
    if (!pToks.length) return {matched: false, remainder: String(fullText || ""), matchedChars: 0, tokenCount: 0};
    const raw = String(fullText || "");
    const re = /[^,，\n]+/g;
    let idx = 0;
    let lastEnd = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const tok = m[0].trim().replace(/\s+/g, " ").toLowerCase();
      if (!tok) continue;
      if (tok !== pToks[idx]) return {matched: false, remainder: raw, matchedChars: 0, tokenCount: 0};
      lastEnd = m.index + m[0].length;
      idx++;
      if (idx === pToks.length) {
        const remainder = raw.slice(lastEnd).replace(/^[\s,，\n]+/, "");
        return {matched: true, remainder, matchedChars: pToks.join(", ").length, tokenCount: pToks.length};
      }
    }
    return {matched: false, remainder: raw, matchedChars: 0, tokenCount: 0};
  }

  function matchAndApplyFromMetadata(posText, negText, modelName = "") {
    const rawPos = String(posText || "");
    const rawNeg = String(negText || "");
    let best = null;
    for (const p of entries) {
      const hasPos = !!(p.positive && p.positive.trim());
      const hasNeg = !!(p.negative && p.negative.trim());
      if (!hasPos && !hasNeg) continue;
      const posHit = hasPos ? stripPresetPrefix(rawPos, p.positive) : {matched: true, remainder: rawPos, matchedChars: 0, tokenCount: 0};
      if (hasPos && !posHit.matched) continue;
      const negHit = hasNeg ? stripPresetPrefix(rawNeg, p.negative) : {matched: true, remainder: rawNeg, matchedChars: 0, tokenCount: 0};
      if (!hasPos && !negHit.matched) continue;
      let score = posHit.matchedChars * 10 + posHit.tokenCount * 20;
      if (hasNeg) {
        score += negHit.matched ? (500 + negHit.matchedChars * 2) : -80;
      }
      if (modelName) {
        if (p.model === modelName) score += 200;
        else if (p.dual_model) score += 120;
      }
      if (p.starred) score += 10;
      if (!best || score > best.score) {
        best = {
          score,
          profile: p,
          positive: posHit.remainder,
          negative: (hasNeg && negHit.matched) ? negHit.remainder : rawNeg,
        };
      }
    }

    if (best) {
      const p = best.profile;
      // 确保匹配的预设在当前筛选视图可见
      if (onlyStarred && !p.starred) {
        onlyStarred = false;
        starFilterBtn.classList.remove("active");
      }
      if (modelFilter !== "all" && !p.dual_model) {
        const code = modelTagInfo(p).code;
        if (code !== modelFilter) {
          modelFilter = "all";
          for (const [k, btn] of modelBtns) btn.classList.toggle("active", k === "all");
        }
      }
      search.value = "";
      activeName = p.name;
      name.value = p.name;
      positive.value = p.positive || "";
      negative.value = p.negative || "";
      dualCb.checked = !!p.dual_model;
      fill();
      return {
        matched: true,
        profileName: p.name,
        displayName: cleanDisplayName(p.name),
        positive: best.positive,
        negative: best.negative,
      };
    }

    const hadActive = !!(activeName || name.value.trim() || positive.value.trim() || negative.value.trim());
    if (hadActive) {
      activeName = "";
      name.value = "";
      positive.value = "";
      negative.value = "";
      dualCb.checked = false;
      fill();
    }
    return {matched: false, cleared: hadActive, positive: rawPos, negative: rawNeg};
  }

  function setDraftStyle(posStr, negStr) {
    activeName = "";
    name.value = "";
    positive.value = posStr || "";
    if (negStr !== undefined) negative.value = negStr || "";
    dualCb.checked = false;
    fill();
  }

  return {panel, positive, negative, name, setCoverFromPath, matchAndApplyFromMetadata, setDraftStyle, refresh: refreshList};
}
