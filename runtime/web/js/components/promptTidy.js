// ============================================================
// 提示词整理小魔杖 (纯函数工具模块)
//   1) 清洗并去重 (规整中文逗号/多余空格/重复标签)
//   2) 统一权重语法 ({tag} / [tag] / (tag:1.2) -> NAI 标准 1.2::tag::)
//   3) 只提取画师串 (artist: / by ...)
//   4) 剥离画风 (去掉画师、质量词、年代词, 只留人物与场景主体)
//   全程保护自然语言段落 (prose) 与原位屏蔽注释标签
// ============================================================

const QUALITY_BOILERPLATE = new Set([
  "masterpiece",
  "best_quality",
  "high_quality",
  "great_quality",
  "good_quality",
  "amazing_quality",
  "very_aesthetic",
  "aesthetic",
  "absurdres",
  "incredibly_absurdres",
  "highres",
  "ultra_detailed",
  "extremely_detailed",
  "official_art",
  "official_style",
  "newest",
  "recent",
  "latest",
  "early",
  "mid",
  "late",
  "score_9",
  "score_8_up",
  "score_7_up",
  "score_6_up",
  "source_anime",
]);

function normKey(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, "_");
}

/** 判断标签内容是否为画师串 (支持多画师权重块如 artist:a, artist:b) */
export function isArtistContent(content) {
  const c = String(content || "").trim();
  if (!c) return false;
  if (c.includes(",") || c.includes("，")) {
    const parts = c.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    return parts.length > 0 && parts.every((x) => /^(?:artist:|by\s+)/i.test(x));
  }
  return /^(?:artist:|by\s+)/i.test(c);
}

/** 判断标签内容是否为常见质量词 / 年代词 (剥离画风时移除) */
export function isStyleBoilerplate(content) {
  const c = String(content || "").trim();
  if (!c) return false;
  if (isArtistContent(c)) return true;
  const k = normKey(c);
  if (QUALITY_BOILERPLATE.has(k)) return true;
  if (/^year[_\s]+(?:19|20)\d{2}$/i.test(c)) return true;
  if (/^(?:19|20)\d{2}s?$/i.test(c)) return true;
  // 若整个权重块里全是质量/画师/年代词, 一并剥离
  if (c.includes(",")) {
    const parts = c.split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 0 && parts.every((x) => isStyleBoilerplate(x))) return true;
  }
  return false;
}

function collapseBreaks(tokens) {
  const out = [];
  let breakRun = 0;
  for (const item of tokens) {
    if (item.kind === "break") {
      if (!out.length) continue;
      breakRun++;
      if (breakRun <= 2) out.push(item);
    } else {
      breakRun = 0;
      out.push(item);
    }
  }
  while (out.length && out[out.length - 1].kind === "break") out.pop();
  return out;
}

/** 1) 清洗并去重 */
export function tidyCleanDedupe(text, helpers) {
  const { splitPromptTags, joinPromptTags, parseTag, formatTag } = helpers;
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return { text: "", changed: false, message: "提示词为空，无需整理" };

  // 先把非自然语言行里的全角逗号规范成英文逗号 (不碰自然语言段落与中文内容)
  const initialTokens = splitPromptTags(raw);
  const expanded = [];
  let fixedComma = 0;

  for (const tok of initialTokens) {
    if (tok.kind !== "tag") {
      expanded.push(tok);
      continue;
    }
    const p = parseTag(tok.raw);
    if (!p.muted && /[，、；]/.test(tok.raw) && !/[\u4e00-\u9fff]/.test(tok.raw.replace(/[，、；]/g, ""))) {
      const normalized = tok.raw.replace(/[，、；]+/g, ", ");
      fixedComma++;
      expanded.push(...splitPromptTags(normalized));
    } else {
      expanded.push(tok);
    }
  }

  // 清理多余空白并去重 (优先保留未屏蔽 / 带权重的版本)
  const keyToOutIdx = new Map();
  const kept = [];
  let dupRemoved = 0;

  for (const tok of expanded) {
    if (tok.kind !== "tag") {
      kept.push(tok);
      continue;
    }
    const p = parseTag(tok.raw);
    const cleanContent = p.content.replace(/\s{2,}/g, " ").trim();
    if (!cleanContent) continue;

    // 仅规范化内部多余空格, 保留原权重写法 (除非内容本身带多余空格)
    let cleanRaw = tok.raw.trim();
    if (cleanContent !== p.content) {
      cleanRaw = formatTag({ content: cleanContent, weight: p.weight, muted: p.muted });
    }

    const key = normKey(cleanContent);
    if (!keyToOutIdx.has(key)) {
      keyToOutIdx.set(key, kept.length);
      kept.push({ ...tok, raw: cleanRaw });
    } else {
      dupRemoved++;
      const prevIdx = keyToOutIdx.get(key);
      const prevP = parseTag(kept[prevIdx].raw);
      // 如果新出现的版本更优先 (未屏蔽 > 已屏蔽, 或带自定义权重 > 默认权重 1), 覆盖旧位
      const betterMute = prevP.muted && !p.muted;
      const sameMuteBetterWeight = (prevP.muted === p.muted) && prevP.weight === 1 && p.weight !== 1;
      if (betterMute || sameMuteBetterWeight) {
        kept[prevIdx] = { ...tok, raw: cleanRaw };
      }
    }
  }

  const nextText = joinPromptTags(collapseBreaks(kept));
  const changed = nextText !== raw.trim();
  const details = [];
  if (dupRemoved > 0) details.push(`去重 ${dupRemoved} 个`);
  if (fixedComma > 0) details.push(`修正中文标点 ${fixedComma} 处`);
  const message = !changed
    ? "提示词已经很整齐啦 ✅"
    : details.length
      ? `整理完成（${details.join("，")}） ✅`
      : "已规整多余空格与逗号 ✅";
  return { text: nextText, changed, message };
}

/** 2) 统一权重语法为 NAI 4.5 / 5 标准格式 1.2::tag:: */
export function tidyNormalizeWeights(text, helpers) {
  const { splitPromptTags, joinPromptTags, parseTag, formatTag } = helpers;
  const raw = String(text ?? "");
  if (!raw.trim()) return { text: "", changed: false, message: "提示词为空，无需转换" };

  const tokens = splitPromptTags(raw);
  let converted = 0;
  const next = tokens.map((tok) => {
    if (tok.kind !== "tag") return tok;
    const p = parseTag(tok.raw);
    const canonical = formatTag({ content: p.content, weight: p.weight, muted: p.muted });
    if (p.syntax === "brace" || p.syntax === "bracket" || p.syntax === "paren" || (p.syntax === "nai" && canonical !== tok.raw.trim())) {
      if (canonical !== tok.raw.trim()) {
        converted++;
        return { ...tok, raw: canonical };
      }
    }
    return tok;
  });

  const nextText = joinPromptTags(collapseBreaks(next));
  const changed = converted > 0 && nextText !== raw;
  return {
    text: changed ? nextText : raw,
    changed,
    message: changed
      ? `已将 ${converted} 处权重统一为 NAI 标准格式 (1.2::词::) ✅`
      : "未发现需要转换的旧权重语法 ({} / [] / (:))",
  };
}

/** 3) 只提取画师串 */
export function tidyArtistsOnly(text, helpers) {
  const { splitPromptTags, joinPromptTags, parseTag } = helpers;
  const raw = String(text ?? "");
  if (!raw.trim()) return { text: "", changed: false, message: "提示词为空" };

  const tokens = splitPromptTags(raw);
  const artists = tokens.filter((tok) => tok.kind === "tag" && isArtistContent(parseTag(tok.raw).content));
  if (!artists.length) {
    return {
      text: raw,
      changed: false,
      message: "未检测到画师标签（如 artist:xxx 或 by xxx），未做改动",
    };
  }
  const nextText = joinPromptTags(artists);
  const changed = nextText !== raw.trim();
  return {
    text: nextText,
    changed,
    message: `已提取 ${artists.length} 条画师标签（点错可点「↩️ 撤销」恢复） 🎨`,
  };
}

/** 4) 剥离画风 (去掉画师、质量词、年代词, 只留人物与场景主体) */
export function tidyStripStyle(text, helpers) {
  const { splitPromptTags, joinPromptTags, parseTag } = helpers;
  const raw = String(text ?? "");
  if (!raw.trim()) return { text: "", changed: false, message: "提示词为空" };

  const tokens = splitPromptTags(raw);
  let removed = 0;
  const kept = [];
  for (const tok of tokens) {
    if (tok.kind === "tag" && isStyleBoilerplate(parseTag(tok.raw).content)) {
      removed++;
      continue;
    }
    kept.push(tok);
  }
  if (!removed) {
    return {
      text: raw,
      changed: false,
      message: "未检测到画师词、质量词或年代词，画面主体已经很干净 ✅",
    };
  }
  const nextText = joinPromptTags(collapseBreaks(kept));
  return {
    text: nextText,
    changed: nextText !== raw.trim(),
    message: `已剥离 ${removed} 条画风/质量/年代词，只保留画面主体 🖼️`,
  };
}
