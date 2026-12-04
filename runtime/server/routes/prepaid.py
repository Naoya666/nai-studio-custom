"""Private studio profiles and a separate, native NovelAI image relay."""
import base64
import hmac
import os
from pathlib import Path
from threading import Lock
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request, Response
import hashlib
import re
import time
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from utils.config import BASE_DIR, env, resolve_media_path
from utils.paths import STATE_DIR
from utils.upstream_queue import async_upstream_turn

router = APIRouter()
relay_path = "/ai/generate-image"
profile_dir = STATE_DIR / "studio-profiles"
cover_dir = profile_dir / "covers"
write_lock = Lock()
cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS"}


class Profile(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    positive: str = Field(max_length=32000)
    negative: str = Field(max_length=32000)
    model: str = Field(min_length=1, max_length=100)
    sampler: str = Field(min_length=1, max_length=100)
    steps: int = Field(ge=1, le=50)
    guidance: float = Field(ge=0, le=10)
    rescale: float = Field(ge=0, le=1)
    starred: bool = False
    dual_model: bool = False


class StarPayload(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    starred: bool


class CoverPayload(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    image_path: str = ""
    clear: bool = False


def _profile_key(name: str) -> str:
    return hashlib.sha256(name.encode("utf-8")).hexdigest()


def _cover_meta(key: str) -> tuple[bool, str]:
    cp = cover_dir / f"{key}.webp"
    if cp.is_file():
        try:
            mt = int(cp.stat().st_mtime)
        except OSError:
            mt = 0
        return True, f"/api/studio-profiles/cover/{key}?v={mt}"
    return False, ""


@router.get("/api/studio-profiles")
def profiles():
    rows = []
    if not profile_dir.exists():
        return rows
    for p in sorted(profile_dir.glob("*.json")):
        prof = Profile.model_validate_json(p.read_bytes())
        key = _profile_key(prof.name)
        has_cover, cover_url = _cover_meta(key)
        item = prof.model_dump()
        item["has_cover"] = has_cover
        item["cover_url"] = cover_url
        rows.append(item)
    return rows


@router.post("/api/studio-profiles")
def save(profile: Profile):
    key = _profile_key(profile.name)
    target = profile_dir / (key + ".json")
    with write_lock:
        profile_dir.mkdir(parents=True, exist_ok=True)
        # 保留既有星标状态（前端未显式传入 starred=True 且原文件已星标时）
        if not profile.starred and target.is_file():
            try:
                old = Profile.model_validate_json(target.read_bytes())
                if old.starred:
                    profile = profile.model_copy(update={"starred": True})
            except Exception:
                pass
        tmp = profile_dir / (key + ".tmp")
        tmp.write_text(profile.model_dump_json(), encoding="utf-8")
        tmp.replace(target)
    return {"ok": True}


@router.post("/api/studio-profiles/star")
def toggle_profile_star(payload: StarPayload):
    key = _profile_key(payload.name.strip())
    target = profile_dir / (key + ".json")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="请先保存该画风预设后再收藏")
    with write_lock:
        prof = Profile.model_validate_json(target.read_bytes())
        prof = prof.model_copy(update={"starred": bool(payload.starred)})
        tmp = profile_dir / (key + ".tmp")
        tmp.write_text(prof.model_dump_json(), encoding="utf-8")
        tmp.replace(target)
    return {"ok": True, "name": prof.name, "starred": prof.starred}


@router.post("/api/studio-profiles/cover")
def set_profile_cover(payload: CoverPayload):
    from PIL import Image, ImageOps

    name = payload.name.strip()
    key = _profile_key(name)
    target = profile_dir / (key + ".json")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="请先保存该画风预设，再设置封面图")

    cover_path = cover_dir / f"{key}.webp"
    if payload.clear:
        with write_lock:
            if cover_path.is_file():
                cover_path.unlink()
        return {"ok": True, "has_cover": False, "cover_url": ""}

    raw_path = str(payload.image_path or "").strip()
    if not raw_path:
        raise HTTPException(status_code=400, detail="请先选择一张图片作为封面")
    resolved = Path(resolve_media_path(raw_path)).resolve()
    outputs_root = (BASE_DIR / "outputs").resolve()
    if not resolved.is_file() or not resolved.is_relative_to(outputs_root):
        raise HTTPException(status_code=400, detail="图片不存在或不在输出目录内")

    with write_lock:
        cover_dir.mkdir(parents=True, exist_ok=True)
        tmp = cover_dir / f"{key}.tmp.webp"
        with Image.open(resolved) as img:
            img = ImageOps.exif_transpose(img)
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            img.thumbnail((512, 680), Image.Resampling.LANCZOS)
            img.save(tmp, format="WEBP", quality=85, method=4)
        tmp.replace(cover_path)
    return {"ok": True, "has_cover": True, "cover_url": f"/api/studio-profiles/cover/{key}?v={int(time.time())}"}


@router.get("/api/studio-profiles/cover/{key}")
def get_profile_cover(key: str):
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise HTTPException(status_code=400, detail="无效封面标识")
    cover_path = cover_dir / f"{key}.webp"
    if not cover_path.is_file():
        raise HTTPException(status_code=404, detail="封面不存在")
    return FileResponse(cover_path, media_type="image/webp")


@router.get("/healthz")
def health():
    return {"status": "ok"}


async def guard(request: Request, call_next):
    path = request.scope["path"]
    auth = request.headers.get("authorization", "").encode()
    studio_pw = os.environ.get("STUDIO_PASSWORD", "").strip()
    tavern_key = os.environ.get("TAVERN_KEY", "").strip()
    if path in {relay_path, "/ai/studio-profiles", "/ai/studio-generate"}:
        if request.method == "OPTIONS":
            return Response(status_code=204, headers=cors)
        if not tavern_key:
            return JSONResponse({"detail": "未配置 TAVERN_KEY，已禁用外部中转接口"}, 403, headers=cors)
        expected = b"Bearer " + tavern_key.encode()
        if not hmac.compare_digest(auth, expected):
            return JSONResponse({"detail": "Invalid relay key"}, 401, headers=cors)
    elif path != "/healthz" and studio_pw:
        expected = b"Basic " + base64.b64encode(("studio:" + studio_pw).encode())
        if not hmac.compare_digest(auth, expected):
            return Response(status_code=401, headers={"WWW-Authenticate": 'Basic realm="NAI Studio", charset="UTF-8"'})
        if request.headers.get("sec-fetch-site") == "cross-site":
            return Response(status_code=403)
        origin = request.headers.get("origin")
        if origin and urlsplit(origin).netloc != request.headers.get("host"):
            return Response(status_code=403)
    return await call_next(request)


@router.post(relay_path)
async def relay(request: Request):
    token = env.token
    if not token:
        return JSONResponse({"detail": "请先在工作台配置 NovelAI Token"}, 503, headers=cors)
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        return Response(status_code=415, headers=cors)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 32 * 1024 * 1024:
            return Response(status_code=413, headers=cors)
        body.extend(chunk)
    try:
        async with async_upstream_turn():
            if await request.is_disconnected():
                return Response(status_code=499, headers=cors)
            async with httpx.AsyncClient(timeout=180, trust_env=False) as client:
                upstream = await client.post("https://image.novelai.net/ai/generate-image", content=bytes(body),
                    headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                             "Accept": "application/zip"})
    except httpx.RequestError:
        return JSONResponse({"detail": "NovelAI connection failed"}, 502, headers=cors)
    return Response(content=upstream.content, status_code=upstream.status_code, headers={
        **cors, "Cache-Control": "no-store", "Content-Type": upstream.headers.get("content-type", "application/zip")})


# ---------------- Art Factory / API 调度接口 (复用画风预设 + 固定词微调 + 单线 FIFO 队列) ----------------

class StudioDispatchRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=16000)
    negative: str = Field(default="", max_length=16000)
    profile: str = Field(default="", max_length=160)
    # 固定提示词微调（无损作用于本次，绝不改动原预设文件）
    preset_positive_add: str = Field(default="", max_length=8000)
    preset_positive_remove: list[str] = Field(default_factory=list)
    preset_positive_replace: dict[str, str] = Field(default_factory=dict)
    preset_positive_override: str = Field(default="", max_length=16000)
    preset_negative_add: str = Field(default="", max_length=8000)
    preset_negative_remove: list[str] = Field(default_factory=list)
    preset_negative_replace: dict[str, str] = Field(default_factory=dict)
    preset_negative_override: str = Field(default="", max_length=16000)
    # 可选单次覆盖采样与画幅参数
    model: str = Field(default="", max_length=100)
    sampler: str = Field(default="", max_length=100)
    steps: int | None = Field(default=None, ge=1, le=50)
    scale: float | None = Field(default=None, ge=0, le=10)
    cfg_rescale: float | None = Field(default=None, ge=0, le=1)
    width: int = Field(default=832, ge=256, le=2048)
    height: int = Field(default=1216, ge=256, le=2048)
    seed: str = Field(default="-1", max_length=32)
    noise_schedule: str = Field(default="karras", max_length=40)
    variety: bool = Field(default=False)
    characters: list[dict] = Field(default_factory=list)
    ai_choice: bool = Field(default=True)
    dry_run: bool = Field(default=False)


def _load_all_profiles() -> list[Profile]:
    out: list[Profile] = []
    if not profile_dir.is_dir():
        return out
    for fp in sorted(profile_dir.glob("*.json")):
        try:
            out.append(Profile.model_validate_json(fp.read_bytes()))
        except Exception:
            continue
    return out


def _match_profile(query: str) -> Profile | None:
    q = " ".join(str(query or "").strip().split())
    if not q:
        return None
    rows = _load_all_profiles()
    ql = q.lower()
    # 1. 精确匹配
    for r in rows:
        if r.name.strip().lower() == ql:
            return r
    # 2. 名称包含匹配（优先名称更短更贴合的）
    name_hits = [r for r in rows if ql in r.name.lower()]
    if name_hits:
        name_hits.sort(key=lambda r: (len(r.name), r.name))
        return name_hits[0]
    # 3. 空格分词全部命中 name + positive
    words = [w for w in ql.split() if w]
    if words:
        word_hits = [r for r in rows if all(w in (r.name + " " + r.positive).lower() for w in words)]
        if word_hits:
            word_hits.sort(key=lambda r: (len(r.name), r.name))
            return word_hits[0]
    return None


def _tweak_fixed_prompt(
    base_text: str,
    override: str,
    replace_map: dict[str, str],
    remove_list: list[str],
    add_text: str,
) -> str:
    txt = override.strip() if override.strip() else (base_text or "").strip()
    if replace_map:
        for old, new in replace_map.items():
            if old:
                txt = txt.replace(old, new)
    if remove_list:
        segs = [s.strip() for s in txt.split(",")]
        kept = []
        lowers = [r.strip().lower() for r in remove_list if r and r.strip()]
        for seg in segs:
            if not seg:
                continue
            sl = seg.lower()
            if any(rem in sl for rem in lowers):
                continue
            kept.append(seg)
        txt = ", ".join(kept)
    if add_text and add_text.strip():
        txt = f"{txt}, {add_text.strip()}" if txt else add_text.strip()
    return txt.strip(" ,")


@router.get("/ai/studio-profiles")
def api_studio_profiles(q: str = "", limit: int = 40):
    rows = _load_all_profiles()
    ql = " ".join(q.strip().lower().split())
    if ql:
        words = [w for w in ql.split() if w]
        rows = [
            r for r in rows
            if all(
                (r.model.startswith("nai-diffusion-4-5") if w == "4.5" else
                 r.model.startswith("nai-diffusion-5") if w == "5" else
                 w in (r.name + " " + r.positive).lower())
                for w in words
            )
        ]
    rows.sort(key=lambda r: r.name)
    total = len(rows)
    capped = rows[: max(1, min(limit, 500))]
    return {
        "ok": True,
        "total": total,
        "items": [
            {
                "name": r.name,
                "model": r.model,
                "sampler": r.sampler,
                "steps": r.steps,
                "guidance": r.guidance,
                "rescale": r.rescale,
                "positive_preview": r.positive[:180],
                "negative_preview": r.negative[:120],
            }
            for r in capped
        ],
    }


@router.post("/ai/studio-generate")
async def api_studio_generate(req: StudioDispatchRequest):
    import asyncio
    from urllib.parse import quote
    from src.generate_images import generate as run_nai_generate
    from utils.tokens import get_tokens, set_thread_token, pop_thread_token

    if not env.token and not get_tokens():
        return JSONResponse({"detail": "请先在工作台配置 NovelAI Token"}, 503, headers=cors)

    matched = _match_profile(req.profile) if req.profile.strip() else None
    if req.profile.strip() and matched is None:
        return JSONResponse({"detail": f"未找到匹配的 NAI 画风预设: {req.profile}"}, 404, headers=cors)

    fixed_pos = _tweak_fixed_prompt(
        matched.positive if matched else "",
        req.preset_positive_override,
        req.preset_positive_replace,
        req.preset_positive_remove,
        req.preset_positive_add,
    )
    fixed_neg = _tweak_fixed_prompt(
        matched.negative if matched else "",
        req.preset_negative_override,
        req.preset_negative_replace,
        req.preset_negative_remove,
        req.preset_negative_add,
    )

    final_pos = ", ".join(x for x in [fixed_pos, req.prompt.strip()] if x)
    final_neg = ", ".join(x for x in [fixed_neg, req.negative.strip()] if x)

    model = req.model.strip() or (matched.model if matched else "nai-diffusion-5-full")
    sampler = req.sampler.strip() or (matched.sampler if matched else "k_euler_ancestral")
    steps = req.steps if req.steps is not None else (matched.steps if matched else 23)
    scale = req.scale if req.scale is not None else (matched.guidance if matched else 6.5)
    cfg_rescale = req.cfg_rescale if req.cfg_rescale is not None else (matched.rescale if matched else 0.1)
    profile_name = matched.name if matched else ""

    gen_payload = {
        "model": model,
        "positive_prompt": final_pos,
        "negative_prompt": final_neg,
        "quantity": 1,
        "width": req.width,
        "height": req.height,
        "steps": steps,
        "scale": scale,
        "cfg_rescale": cfg_rescale,
        "sampler": sampler,
        "noise_schedule": req.noise_schedule,
        "seed": req.seed,
        "variety": req.variety,
        "characters": req.characters,
        "ai_choice": req.ai_choice,
        "quality_preset": "None",
        "uc_preset": "None",
    }

    if req.dry_run:
        return JSONResponse(
            {
                "ok": True,
                "dry_run": True,
                "profile": profile_name,
                "model": model,
                "sampler": sampler,
                "steps": steps,
                "scale": scale,
                "cfg_rescale": cfg_rescale,
                "width": req.width,
                "height": req.height,
                "positive_prompt": final_pos,
                "negative_prompt": final_neg,
            },
            headers=cors,
        )

    def _exec_sync():
        tokens = get_tokens()
        set_thread_token(tokens[0] if tokens else env.token)
        try:
            paths, msg = run_nai_generate(gen_payload, preview=False)
            if not paths:
                raise RuntimeError(msg or "NAI 生成未返回图片")
            out_path = Path(paths[0])
            data = out_path.read_bytes()
            # Art Factory 会立刻上传图床，删除本地临时副本避免重复占盘
            try:
                out_path.unlink(missing_ok=True)
            except Exception:
                pass
            return data, msg
        finally:
            pop_thread_token()

    try:
        img_bytes, msg = await asyncio.to_thread(_exec_sync)
    except Exception as e:
        return JSONResponse({"detail": f"NAI 调度生图失败: {e}"}, 502, headers=cors)

    return Response(
        content=img_bytes,
        status_code=200,
        media_type="image/png",
        headers={
            **cors,
            "Cache-Control": "no-store",
            "X-NAI-Profile": quote(profile_name, safe=""),
            "X-NAI-Model": model,
            "X-NAI-Message": quote(str(msg or ""), safe=""),
        },
    )


# ==============================================================================
# Danbooru 站内搜图 & 贴链接抄作业代理 (免浏览器翻墙 / 免跨域 / 无 CF 盾卡顿)
# ==============================================================================

_DANBOORU_UA = "NAI-Studio-Custom/1.0"
_DANBOORU_BASE = "https://danbooru.donmai.us"
_DANBOORU_ALLOWED_HOSTS = {"cdn.donmai.us", "danbooru.donmai.us", "safebooru.donmai.us"}
_DANBOORU_JUNK_GENERAL = {
    "watermark", "web_address", "twitter_username", "patreon_username",
    "artist_name", "signature", "dated", "copyright_notice", "text", "logo",
    "english_text", "japanese_text", "chinese_text", "korean_text",
    "commentary", "commentary_request", "translated", "translation_request",
    "speech_bubble", "comic", "4koma", "scan", "photoshop_(medium)",
    "highres", "absurdres", "incredibly_absurdres", "bad_id", "bad_pixiv_id",
    "bad_twitter_id", "tagme", "artist_request", "character_request",
}
_ZH_REVERSE_CACHE = None


def _get_danbooru_zh_map() -> dict:
    try:
        from server.routes.library import _get_zh_map
        return _get_zh_map() or {}
    except Exception:
        return {}


def _lookup_tag_zh(tag_raw: str, zh_map: dict) -> str:
    if not zh_map:
        return ""
    k1 = tag_raw.strip().lower()
    k2 = k1.replace("_", " ")
    k3 = k1.replace(" ", "_")
    return zh_map.get(k1) or zh_map.get(k2) or zh_map.get(k3) or ""


def _search_zh_to_en(query: str, limit: int = 10) -> list[dict]:
    global _ZH_REVERSE_CACHE
    q = query.strip().lower()
    if not q:
        return []
    zh_map = _get_danbooru_zh_map()
    if _ZH_REVERSE_CACHE is None and zh_map:
        # 缓存为 (en_tag_underscored, zh_text, zh_lower) 列表, 去重保留下划线标准名
        seen = set()
        items = []
        for k, v in zh_map.items():
            if not v or not k:
                continue
            raw = str(k).strip().lower().replace(" ", "_")
            if raw in seen:
                continue
            seen.add(raw)
            vs = str(v).strip()
            items.append((raw, vs, vs.lower()))
        _ZH_REVERSE_CACHE = items
    rows = _ZH_REVERSE_CACHE or []
    exact = []
    prefix = []
    contains = []
    for raw, vs, vl in rows:
        if vl == q:
            exact.append((raw, vs))
        elif vl.startswith(q) or (f"/{q}" in vl) or (f"、{q}" in vl) or (f",{q}" in vl):
            prefix.append((raw, vs))
        elif q in vl:
            contains.append((raw, vs))
        if len(exact) + len(prefix) >= limit * 3:
            break
    merged = (exact + prefix + contains)[:limit]
    return [{"value": raw, "label": raw.replace("_", " "), "zh": vs, "count": 0} for raw, vs in merged]


def _format_danbooru_post(post: dict, zh_map: dict) -> dict | None:
    from urllib.parse import quote as _q

    pid = post.get("id")
    preview = post.get("preview_file_url") or ""
    sample = post.get("large_file_url") or post.get("file_url") or preview
    if not pid or not preview:
        return None
    # 过滤视频/动图等无法预览或不适合作参考的格式
    ext = str(post.get("file_ext") or "").lower()
    if ext in {"mp4", "webm", "zip", "swf"}:
        return None

    def _split_tags(field_name: str, check_junk: bool = False):
        raw_str = str(post.get(field_name) or "").strip()
        if not raw_str:
            return []
        out = []
        for tok in raw_str.split():
            clean = tok.replace("_", " ")
            item = {
                "raw": tok,
                "tag": clean,
                "zh": _lookup_tag_zh(tok, zh_map),
            }
            if check_junk:
                item["junk"] = tok.lower() in _DANBOORU_JUNK_GENERAL
            out.append(item)
        return out

    return {
        "id": int(pid),
        "score": int(post.get("score") or 0),
        "rating": str(post.get("rating") or "g"),
        "width": int(post.get("image_width") or 0),
        "height": int(post.get("image_height") or 0),
        "thumb_url": f"/api/danbooru/image?url={_q(preview, safe='')}",
        "sample_url": f"/api/danbooru/image?url={_q(sample, safe='')}",
        "artists": _split_tags("tag_string_artist"),
        "characters": _split_tags("tag_string_character"),
        "copyrights": _split_tags("tag_string_copyright"),
        "general": _split_tags("tag_string_general", check_junk=True),
    }


@router.get("/api/danbooru/autocomplete")
async def danbooru_autocomplete(q: str = "", limit: int = 10):
    query = (q or "").strip()
    limit = max(1, min(20, int(limit or 10)))
    if not query:
        return {"items": []}
    # 中文输入直接走本地 32 万词库反查英文标签
    if re.search(r"[\u4e00-\u9fff]", query):
        return {"items": _search_zh_to_en(query, limit=limit)}

    zh_map = _get_danbooru_zh_map()
    try:
        async with httpx.AsyncClient(timeout=10.0, headers={"User-Agent": _DANBOORU_UA}) as client:
            r = await client.get(
                f"{_DANBOORU_BASE}/autocomplete.json",
                params={"search[query]": query, "search[type]": "tag_query", "limit": limit},
            )
            r.raise_for_status()
            data = r.json()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Danbooru 标签联想失败: {e}")

    items = []
    if isinstance(data, list):
        for row in data[:limit]:
            val = str(row.get("value") or "").strip()
            if not val:
                continue
            items.append({
                "value": val,
                "label": str(row.get("label") or val.replace("_", " ")),
                "zh": _lookup_tag_zh(val, zh_map),
                "count": int(row.get("post_count") or 0),
            })
    return {"items": items}


@router.get("/api/danbooru/search")
async def danbooru_search(q: str = "", rating: str = "all", page: int = 1, limit: int = 18):
    raw_q = (q or "").strip()
    page = max(1, min(100, int(page or 1)))
    limit = max(1, min(24, int(limit or 18)))
    safe_only = (rating or "").lower() in {"safe", "g", "general"}
    zh_map = _get_danbooru_zh_map()

    # 1) 判断是否为 Danbooru/Safebooru 链接或纯帖子 ID
    m_url = re.search(r"(?:danbooru|safebooru)\.donmai\.us/posts/(\d+)", raw_q, re.I)
    m_id = re.fullmatch(r"(\d{4,10})", raw_q)
    post_id = (m_url.group(1) if m_url else (m_id.group(1) if m_id else None))

    if post_id:
        try:
            async with httpx.AsyncClient(timeout=12.0, headers={"User-Agent": _DANBOORU_UA}) as client:
                r = await client.get(f"{_DANBOORU_BASE}/posts/{post_id}.json")
                if r.status_code == 404:
                    return {"mode": "post", "posts": [], "page": 1, "has_more": False, "note": f"未找到帖子 #{post_id}"}
                r.raise_for_status()
                post = r.json()
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"拉取 Danbooru 帖子 #{post_id} 失败: {e}")
        formatted = _format_danbooru_post(post, zh_map) if isinstance(post, dict) else None
        if not formatted:
            return {"mode": "post", "posts": [], "page": 1, "has_more": False, "note": f"帖子 #{post_id} 为动图/受限图，无法预览"}
        return {"mode": "post", "posts": [formatted], "page": 1, "has_more": False, "note": f"已精准解析帖子 #{post_id}"}

    # 2) 按关键词搜索 (兼容中文自动转英文 + 严格遵守匿名 2 标签上限)
    norm_q = re.sub(r"[,，]+", " ", raw_q).strip()
    raw_tokens = [t.strip() for t in norm_q.split() if t.strip()]
    tokens = []
    notes = []
    for tok in raw_tokens[:2]:
        if re.search(r"[\u4e00-\u9fff]", tok):
            hits = _search_zh_to_en(tok, limit=1)
            if hits:
                en = hits[0]["value"]
                tokens.append(en)
                notes.append(f"「{tok}」→ {en}")
            else:
                notes.append(f"未在词库找到「{tok}」，建议点联想词或输英文")
        else:
            tokens.append(tok)

    if len(raw_tokens) > 2:
        notes.append("Danbooru 匿名搜索最多 2 个标签，已取前 2 个")

    if len(tokens) == 0:
        if raw_tokens:
            return {"mode": "search", "posts": [], "page": page, "has_more": False, "note": "；".join(notes)}
        query_tags = "order:rank rating:g" if safe_only else "order:rank"
        notes.append("今日热门全年龄" if safe_only else "今日热门高赞")
    elif len(tokens) == 1:
        query_tags = f"{tokens[0]} rating:g" if safe_only else f"{tokens[0]} order:score"
    else:
        query_tags = " ".join(tokens[:2])

    fetch_limit = min(80, max(limit * 3, 60))
    try:
        async with httpx.AsyncClient(timeout=14.0, headers={"User-Agent": _DANBOORU_UA}) as client:
            r = await client.get(
                f"{_DANBOORU_BASE}/posts.json",
                params={"tags": query_tags, "page": page, "limit": fetch_limit},
            )
            r.raise_for_status()
            rows = r.json()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Danbooru 搜索失败: {e}")

    posts = []
    if isinstance(rows, list):
        for row in rows:
            if safe_only and str(row.get("rating") or "") != "g":
                continue
            item = _format_danbooru_post(row, zh_map)
            if item:
                posts.append(item)
            if len(posts) > limit:
                break

    raw_len = len(rows) if isinstance(rows, list) else 0
    has_more = (len(posts) > limit) or (raw_len >= fetch_limit)
    posts = posts[:limit]
    return {
        "mode": "search",
        "posts": posts,
        "page": page,
        "has_more": has_more,
        "note": " · ".join(notes),
    }


@router.get("/api/danbooru/image")
async def danbooru_image_proxy(url: str = ""):
    u = (url or "").strip()
    parts = urlsplit(u)
    if parts.scheme != "https" or (parts.hostname or "").lower() not in _DANBOORU_ALLOWED_HOSTS:
        raise HTTPException(status_code=400, detail="不允许的图片来源地址")
    try:
        async with httpx.AsyncClient(
            timeout=15.0,
            follow_redirects=False,
            headers={"User-Agent": _DANBOORU_UA, "Referer": f"{_DANBOORU_BASE}/"},
        ) as client:
            r = await client.get(u)
            if r.status_code != 200:
                raise HTTPException(status_code=502, detail=f"上游图片返回 {r.status_code}")
            ctype = r.headers.get("content-type", "image/jpeg").split(";")[0].strip()
            if not ctype.startswith("image/"):
                raise HTTPException(status_code=502, detail="上游响应非图片")
            return Response(
                content=r.content,
                status_code=200,
                media_type=ctype,
                headers={"Cache-Control": "public, max-age=86400"},
            )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"代理图片失败: {e}")


_KNOWN_ARTISTS_CACHE = None


def _get_known_artists() -> set[str]:
    global _KNOWN_ARTISTS_CACHE
    if _KNOWN_ARTISTS_CACHE is not None:
        return _KNOWN_ARTISTS_CACHE
    known = set()
    for fname in ("artists.txt", "artists_backup.txt"):
        fp = BASE_DIR / "plugins" / "anr_plugin_random_artists" / fname
        if fp.is_file():
            for line in fp.read_text(encoding="utf-8", errors="ignore").splitlines():
                s = line.strip()
                if s.lower().startswith("artist:"):
                    s = s[7:].strip()
                if s:
                    known.add(" ".join(s.lower().replace("_", " ").split()))
                    known.add(" ".join(s.lower().split()))
    _KNOWN_ARTISTS_CACHE = known
    return known


@router.post("/api/studio-profiles/extract-style")
async def extract_style_from_image(payload: dict):
    """从任意含 NAI 元数据的图片中自动剥离官方质量/负面预设并提取画师/画风串，供画廊一键存为画风预设。"""
    from utils.services import pnginfo as pnginfo_service
    from utils.variable import return_quality_tags, return_undesired_contentc_preset

    image_path = str(payload.get("image_path") or "").strip()
    if not image_path:
        raise HTTPException(status_code=400, detail="请先指定图片路径")
    try:
        meta = pnginfo_service.pnginfo_to_generate(image_path)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"该图片不含可解析的 NAI 元数据: {e}")

    model = str(meta.get("model") or "nai-diffusion-5-full")
    raw_pos = str(meta.get("positive_prompt") or "").strip()
    raw_neg = str(meta.get("negative_prompt") or "").strip()

    # 剥离官方质量预设尾巴
    for qp in ("Standard", "Light"):
        try:
            qtags = return_quality_tags(model, qp)
            if qtags and raw_pos.lower().endswith(qtags.lower()):
                raw_pos = raw_pos[:-len(qtags)].rstrip(" ,，")
                break
        except Exception:
            pass
    # 剥离官方 UC 预设开头
    for ucp in ("Heavy", "Light", "Furry Focus", "Human Focus"):
        try:
            utags = return_undesired_contentc_preset(model, ucp)
            if utags and raw_neg.lower().startswith(utags.lower()):
                raw_neg = raw_neg[len(utags):].lstrip(" ,，")
                break
        except Exception:
            pass

    known = _get_known_artists()
    style_tokens = []
    matched_artists = []

    def _core(tok: str) -> str:
        s = tok.strip()
        s = re.sub(r"^[+-]?\d+(?:\.\d+)?::", "", s)
        s = re.sub(r"::$", "", s).strip()
        while (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
            s = s[1:-1].strip()
        s = s.strip(" ,，")
        if s.lower().startswith("artist:"):
            s = s[7:].strip()
        return s

    # 按逗号拆分 (保留带 N::...:: 的权重块)
    parts = re.split(r"(?<!::),\s*", raw_pos)
    for part in parts:
        p = part.strip()
        if not p:
            continue
        core = _core(p)
        if not core:
            continue
        low = " ".join(core.lower().split())
        low_sp = low.replace("_", " ")
        is_artist = (
            "artist:" in p.lower()
            or low in known
            or low_sp in known
            or bool(re.fullmatch(r"year[ _]?202\d", low))
        )
        if is_artist:
            style_tokens.append(p)
            if not re.fullmatch(r"year[ _]?202\d", low) and core not in matched_artists:
                matched_artists.append(core)

    return {
        "style_positive": ", ".join(style_tokens),
        "full_positive": raw_pos,
        "negative_prompt": raw_neg,
        "matched_artists": matched_artists,
        "model": model,
        "sampler": meta.get("sampler") or "",
        "steps": meta.get("steps") or 23,
        "guidance": meta.get("scale") if meta.get("scale") is not None else 6.5,
        "rescale": meta.get("cfg_rescale") if meta.get("cfg_rescale") is not None else 0.0,
    }


class DeleteProfilePayload(BaseModel):
    name: str = Field(min_length=1, max_length=100)


@router.post("/api/studio-profiles/delete")
def delete_profile(payload: DeleteProfilePayload):
    target_name = payload.name.strip()
    key = _profile_key(target_name)
    target = profile_dir / (key + ".json")
    cover = cover_dir / (key + ".webp")
    if not target.is_file():
        raise HTTPException(status_code=404, detail=f"未找到画风预设: {target_name}")
    with write_lock:
        target.unlink(missing_ok=True)
        cover.unlink(missing_ok=True)
    return {"ok": True, "name": target_name}


def _split_style_and_subject(raw_pos: str) -> tuple[str, str, list[str]]:
    known = _get_known_artists()
    style_tokens = []
    subject_tokens = []
    matched_artists = []

    def _core(tok: str) -> str:
        s = tok.strip()
        s = re.sub(r"^[+-]?\d+(?:\.\d+)?::", "", s)
        s = re.sub(r"::$", "", s).strip()
        while (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
            s = s[1:-1].strip()
        s = s.strip(" ,，")
        if s.lower().startswith("artist:"):
            s = s[7:].strip()
        return s

    parts = re.split(r"(?<!::),\s*", str(raw_pos or "").strip())
    for part in parts:
        p = part.strip()
        if not p:
            continue
        core = _core(p)
        if not core:
            subject_tokens.append(p)
            continue
        low = " ".join(core.lower().split())
        low_sp = low.replace("_", " ")
        is_artist = (
            "artist:" in p.lower()
            or low in known
            or low_sp in known
            or bool(re.fullmatch(r"year[ _]?202\d", low))
        )
        if is_artist:
            style_tokens.append(p)
            if not re.fullmatch(r"year[ _]?202\d", low) and core not in matched_artists:
                matched_artists.append(core)
        else:
            subject_tokens.append(p)

    return ", ".join(style_tokens), ", ".join(subject_tokens), matched_artists


@router.post("/api/studio-profiles/split-artists")
async def split_artists_endpoint(payload: dict):
    raw_pos = str(payload.get("positive_prompt") or "").strip()
    style_pos, subject_pos, matched = _split_style_and_subject(raw_pos)
    return {
        "style_positive": style_pos,
        "subject_positive": subject_pos,
        "matched_artists": matched,
    }


# ==============================================================================
# PoseWear 5700+ 本地动作/服装/场景可视化词库 & 盲盒搭配 API
# ==============================================================================

_POSEWEAR_DIR = BASE_DIR / "data" / "posewear"
_POSEWEAR_IMG_HOSTS = {"pwimg.0vo.pro", "charadb-2fi.pages.dev", "posewear.pages.dev"}
_POSEWEAR_CATALOG_META = [
    ("characters", "角色", "👤"),
    ("poses", "姿势", "🕺"),
    ("anime", "二次元服装", "👗"),
    ("costumes", "常规服装", "👔"),
    ("expressions", "表情", "😊"),
    ("hair", "发型", "💇"),
    ("body_parts", "身体部位", "🧬"),
    ("camera", "镜头画幅", "🎥"),
    ("accessories", "配饰鞋袜", "🧦"),
    ("art_style", "质感媒介", "🖌️"),
    ("dynasties", "古风服饰", "🏮"),
    ("scenes", "场景", "🏞️"),
    ("lights", "光影", "💡"),
    ("props", "道具", "🎸"),
    ("furniture", "家具", "🪑"),
    ("depths", "景深姿势", "📐"),
    ("portraits", "人像构图", "📷"),
    ("adult_props", "情趣道具", "🎀"),
    ("danbooru_dict", "全量词典", "📖"),
]
_POSEWEAR_CACHE: dict[str, list[dict]] = {}


def _pw_img_url(raw_rel: str) -> str:
    from urllib.parse import quote as _q

    s = str(raw_rel or "").strip()
    if not s:
        return ""
    if s.startswith("http://") or s.startswith("https://"):
        full = s
    else:
        full = "https://pwimg.0vo.pro/" + s.lstrip("/")
    return f"/api/posewear/image?url={_q(full, safe='')}"


def _clean_pw_prompt(en_text: str, line_en: str = "") -> str:
    """清洗 PoseWear 原始测试参考词（mannequin / the sphere / neutral studio 等），直接适配 NAI 4.5 / 5。"""
    s = str(en_text or "").strip()
    # 移除常见参考图测试词句
    s = re.sub(r"\b(?:a\s+|the\s+)?(?:neutral\s+|white\s+|wooden\s+|blank\s+)?mannequin(?:'s)?\b", "", s, flags=re.I)
    s = re.sub(r"\bthe\s+sphere\b", "", s, flags=re.I)
    s = re.sub(r"\bas\s+a\s+character\s+reference[^.,;]*[.,;]?", "", s, flags=re.I)
    s = re.sub(r"\bkeep(?:ing)?\s+facial\s+features[^.,;]*[.,;]?", "", s, flags=re.I)
    s = re.sub(r"\s{2,}", " ", s)
    s = re.sub(r"\s*,\s*,+", ", ", s)
    s = s.strip(" ,;.")
    if line_en:
        le = str(line_en).strip()
        # 仅在姿势类补上简短画幅提示 (full body / upper body) 且避免重复
        if le and le.lower() in {"full body, solo", "upper body, solo", "full body, solo, sexy"}:
            if le.split(",")[0].strip().lower() not in s.lower():
                s = f"{le.split(',')[0].strip()}, {s}" if s else le
    return s


_CHAR_SERIES_RULES = [
    ("蔚蓝档案", "blue_archive"),
    ("原神", "genshin_impact"),
    ("崩坏：星穹铁道", "honkai:_star_rail"),
    ("明日方舟", "arknights"),
    ("碧蓝航线", "azur_lane"),
    ("赛马娘", "umamusume"),
    ("FGO / Fate", "fate"),
    ("绝区零", "zenless_zone_zero"),
    ("鸣潮", "wuthering_waves"),
    ("东方Project", "touhou"),
    ("Vocaloid", "vocaloid"),
    ("Hololive", "hololive"),
    ("偶像大师", "idolmaster"),
]


_DICT_SUBCAT_ORDER = [
    "超热门通用 (≥5万)",
    "高频通用 (1万-5万)",
    "常用通用 (2千-1万)",
    "细分通用 (500-2千)",
    "作品 / 版权",
    "画质 / 元信息",
]


def _load_pw_danbooru_dict_catalog() -> list[dict]:
    import csv

    csv_path = BASE_DIR / "assets" / "danbooru_tags_full_zh.csv"
    if not csv_path.is_file():
        return []
    rows = []
    with csv_path.open("r", encoding="utf-8", errors="ignore") as f:
        for row in csv.reader(f):
            if len(row) < 5:
                continue
            cat_code = row[1]
            if cat_code not in {"0", "3", "5"}:
                continue
            try:
                cnt = int(row[2])
            except Exception:
                continue
            if cnt < 500:
                continue
            raw_tag = row[0].strip()
            if not raw_tag:
                continue
            zh = row[4].strip()
            clean_en = raw_tag.replace("_", " ")
            display_zh = zh if re.search(r"[\u4e00-\u9fff]", zh) else clean_en
            if cat_code == "3":
                subcat = "作品 / 版权"
            elif cat_code == "5":
                subcat = "画质 / 元信息"
            elif cnt >= 50000:
                subcat = "超热门通用 (≥5万)"
            elif cnt >= 10000:
                subcat = "高频通用 (1万-5万)"
            elif cnt >= 2000:
                subcat = "常用通用 (2千-1万)"
            else:
                subcat = "细分通用 (500-2千)"
            rows.append((cnt, raw_tag, clean_en, display_zh, subcat))

    rows.sort(key=lambda x: -x[0])
    parsed = []
    for cnt, raw_tag, clean_en, display_zh, subcat in rows:
        cnt_k = f"{cnt/1000:.1f}k 图" if cnt >= 1000 else f"{cnt} 图"
        parsed.append({
            "id": f"db:{raw_tag}",
            "catalog": "danbooru_dict",
            "title_zh": display_zh[:48] + ("…" if len(display_zh) > 48 else ""),
            "desc_zh": clean_en,
            "cat": subcat,
            "line": f"🔥 {cnt_k}",
            "adult": False,
            "prompt": clean_en,
            "thumb_url": "",
            "full_url": "",
            "angles": [],
            "_blob": f"{display_zh} {clean_en} {raw_tag} {subcat}".lower(),
        })
    return parsed


def _load_pw_characters_catalog() -> list[dict]:
    pool = _get_popular_characters()
    ordered = sorted(pool, key=lambda x: -int(x.get("count") or 0))
    parsed = []
    for c in ordered:
        raw_l = c["raw"].lower()
        series_cat = "其他热门"
        for label, needle in _CHAR_SERIES_RULES:
            if needle in raw_l:
                series_cat = label
                break
        cnt = int(c.get("count") or 0)
        cnt_k = f"{cnt/1000:.1f}k 图" if cnt >= 1000 else f"{cnt} 图"
        blob = f"{c['zh']} {c['en']} {c['raw']} {series_cat}".lower()
        parsed.append({
            "id": c["id"],
            "catalog": "characters",
            "title_zh": c["zh"][:48] + ("…" if len(c["zh"]) > 48 else ""),
            "desc_zh": c["en"],
            "cat": series_cat,
            "line": f"🔥 {cnt_k}",
            "adult": False,
            "prompt": c["en"],
            "thumb_url": "",
            "full_url": "",
            "angles": [],
            "_blob": blob,
        })
    return parsed


_BODY_PARTS = [
    # 基础部位（从头到脚精确位置）
    ("loc_head_top", "头顶 / 发旋", "top of head, head", "基础部位"),
    ("loc_forehead", "额头", "forehead", "基础部位"),
    ("loc_temples", "太阳穴 / 鬓角", "temples, sideburns", "基础部位"),
    ("loc_eyebrows", "眉毛", "eyebrows", "基础部位"),
    ("loc_eyes", "眼睛 / 眼眸", "eyes", "基础部位"),
    ("loc_eyelids", "眼睑 / 双眼皮", "eyelids, double eyelids", "基础部位"),
    ("loc_nose", "鼻子 / 鼻梁", "nose, nose bridge", "基础部位"),
    ("loc_cheeks", "脸颊 / 苹果肌", "cheeks", "基础部位"),
    ("loc_ears", "耳朵 / 耳垂", "ears, earlobes", "基础部位"),
    ("loc_lips", "嘴唇", "lips", "基础部位"),
    ("loc_mouth", "口腔 / 嘴角", "mouth, open mouth", "基础部位"),
    ("loc_tongue", "舌头", "tongue, tongue out", "基础部位"),
    ("loc_chin", "下巴 / 下颌线", "chin, jawline", "基础部位"),
    ("loc_neck", "脖子 / 颈部", "neck", "基础部位"),
    ("loc_nape", "后颈 / 颈背", "nape, back of neck", "基础部位"),
    ("loc_throat", "喉咙 / 颈窝", "throat, hollow of throat", "基础部位"),
    ("loc_collarbone", "锁骨（部位）", "collarbone", "基础部位"),
    ("loc_shoulders", "肩膀", "shoulders", "基础部位"),
    ("loc_armpits", "腋下 / 腋窝", "armpits", "基础部位"),
    ("loc_chest", "胸口 / 胸前", "chest, upper chest", "基础部位"),
    ("loc_cleavage", "锁骨下方 / 事业线", "cleavage", "基础部位"),
    ("loc_ribs", "肋骨 / 侧胸线条", "ribs, side torso", "基础部位"),
    ("loc_upper_back", "上背 / 肩胛骨", "upper back, shoulder blades", "基础部位"),
    ("loc_lower_back", "后腰 / 腰窝", "lower back, back dimples", "基础部位"),
    ("loc_waist", "腰部 / 侧腰", "waist, side waist", "基础部位"),
    ("loc_stomach", "腹部 / 小腹", "stomach, belly, abdomen", "基础部位"),
    ("loc_navel", "肚脐", "navel, belly button", "基础部位"),
    ("loc_hips", "胯部 / 髋骨", "hips, hip bones", "基础部位"),
    ("loc_pelvic_curtain", "人鱼线 / 骨盆线", "pelvic lines, hip bones, iliac crest", "基础部位"),
    ("loc_buttocks", "臀部 / 臀线", "ass, buttocks, glutes", "基础部位"),
    ("loc_upper_arms", "上臂 / 大臂", "upper arms, arms", "基础部位"),
    ("loc_elbows", "手肘 / 肘窝", "elbows", "基础部位"),
    ("loc_forearms", "前臂 / 小臂", "forearms", "基础部位"),
    ("loc_wrists", "手腕", "wrists", "基础部位"),
    ("loc_hands", "手背 / 手掌", "hands, palms", "基础部位"),
    ("loc_fingers", "手指 / 指尖", "fingers, fingertips", "基础部位"),
    ("loc_thighs", "大腿", "thighs", "基础部位"),
    ("loc_inner_thighs", "大腿内侧", "inner thighs, between thighs", "基础部位"),
    ("loc_thigh_gap", "大腿缝", "thigh gap", "基础部位"),
    ("loc_knees", "膝盖 / 膝窝", "knees, back of knees", "基础部位"),
    ("loc_calves", "小腿 / 腿肚", "calves, lower legs", "基础部位"),
    ("loc_ankles", "脚踝 / 踝骨", "ankles", "基础部位"),
    ("loc_instep", "脚背 / 足弓", "instep, arched foot, top of feet", "基础部位"),
    ("loc_soles", "脚底 / 足底", "soles, foot soles", "基础部位"),
    ("loc_heels", "脚后跟", "heels, foot heels", "基础部位"),
    ("loc_toes", "脚趾", "toes", "基础部位"),
    # 眼部与瞳孔 (15)
    ("heterochromia", "异色瞳", "heterochromia, multicolored eyes", "眼部瞳孔"),
    ("glowing_eyes", "发光瞳", "glowing eyes, luminous eyes", "眼部瞳孔"),
    ("star_pupils", "星辰瞳 / 星星眼", "symbol-shaped pupils, star-shaped pupils, sparkling eyes", "眼部瞳孔"),
    ("heart_pupils", "爱心瞳", "heart-shaped pupils, detailed eyes", "眼部瞳孔"),
    ("slit_pupils", "猫眼 / 竖瞳", "slit pupils, cat eyes", "眼部瞳孔"),
    ("ringed_eyes", "环状瞳 / 同心圆瞳", "ringed eyes, concentric pupils", "眼部瞳孔"),
    ("tareme", "下垂眼 / 狗狗眼", "tareme, gentle eyes, soft gaze", "眼部瞳孔"),
    ("tsurime", "上挑眼 / 猫系眼", "tsurime, sharp eyes", "眼部瞳孔"),
    ("long_eyelashes", "长睫毛", "long eyelashes, detailed eyes", "眼部瞳孔"),
    ("aegyo_sal", "卧蚕 / 桃花眼", "aegyo sal, lower eyelashes, charming eyes", "眼部瞳孔"),
    ("half_closed_eyes", "半眯眼 / 慵懒眼神", "half-closed eyes, lidded eyes", "眼部瞳孔"),
    ("empty_eyes", "无高光空洞眼 / 病娇眼", "empty eyes, dull eyes, lifeless eyes", "眼部瞳孔"),
    ("black_sclera", "黑巩膜 / 异色眼白", "black sclera, colored sclera", "眼部瞳孔"),
    ("eyebags", "微黑眼圈 / 倦怠感", "bags under eyes, tired eyes", "眼部瞳孔"),
    ("gradient_eyes", "渐变宝石瞳", "gradient eyes, jewel-like eyes, glossy eyes", "眼部瞳孔"),
    # 面部与五官 (15)
    ("mole_under_eye", "泪痣", "mole under eye, beauty mark", "面部五官"),
    ("mole_under_mouth", "唇边痣 / 美人痣", "mole under mouth, beauty mark", "面部五官"),
    ("freckles", "雀斑", "freckles, nose freckles", "面部五官"),
    ("dimples", "甜美酒窝", "dimples, charming smile", "面部五官"),
    ("fang", "小虎牙", "fang, cute fang", "面部五官"),
    ("sharp_teeth", "鲨鱼齿", "sharp teeth, grin", "面部五官"),
    ("parted_lips", "微张双唇 / 水润唇妆", "parted lips, glossy lips", "面部五官"),
    ("plump_lips", "饱满嘟嘟唇", "plump lips, soft lips, lip gloss", "面部五官"),
    ("biting_lip", "轻咬下唇", "biting own lip, expressive lips", "面部五官"),
    ("pointy_ears", "精灵尖耳", "pointy ears, elf ears", "面部五官"),
    ("long_pointy_ears", "超长精灵耳", "long pointy ears, slender elf ears", "面部五官"),
    ("blush_cheeks", "微醺红晕", "light blush, rosy cheeks", "面部五官"),
    ("ear_blush", "耳尖泛红", "ear blush, red ears, shy flush", "面部五官"),
    ("thick_eyebrows", "英气粗眉 / 剑眉", "thick eyebrows, expressive eyebrows", "面部五官"),
    ("thin_eyebrows", "纤细弯眉", "thin eyebrows, delicate eyebrows", "面部五官"),
    # 身材与比例 (14)
    ("petite", "娇小玲珑", "petite, small frame, slender", "身材比例"),
    ("slender", "纤细修长", "slender, slim body, graceful proportions", "身材比例"),
    ("tall_model", "高挑模特身材", "tall female, long limbs, model proportions", "身材比例"),
    ("flat_chest", "纤瘦平胸 / 少年感", "flat chest, slender torso, petite", "身材比例"),
    ("small_breasts", "小巧匀称上围", "small breasts, delicate frame", "身材比例"),
    ("medium_breasts", "标准匀称身材", "medium breasts, balanced proportions", "身材比例"),
    ("large_breasts", "丰满傲人曲线", "large breasts, curvy, hourglass figure", "身材比例"),
    ("curvy_hips", "圆润宽胯 / 沙漏曲线", "wide hips, curvy, hourglass figure", "身材比例"),
    ("athletic", "运动紧致 / 马甲线", "athletic, toned body, abs, defined midriff", "身材比例"),
    ("muscular_female", "力量感肌肉线条", "muscular female, toned muscles, athletic build", "身材比例"),
    ("soft_belly", "柔美腰腹曲线", "soft belly, slender waist, gentle curves", "身材比例"),
    ("narrow_waist", "纤细蚂蚁腰", "narrow waist, slender waist", "身材比例"),
    ("long_legs", "修长大长腿", "long legs, slender legs", "身材比例"),
    ("thick_thighs", "肉感大腿 / 勒肉感", "thick thighs, soft thighs, skindentation", "身材比例"),
    # 肩颈与腰背 (10)
    ("swan_neck", "修长天鹅颈", "long neck, slender neck", "肩颈腰背"),
    ("collarbone", "精致锁骨", "collarbone, hollow of throat, delicate neck", "肩颈腰背"),
    ("neck_mole", "颈侧痣 / 锁骨痣", "mole on neck, mole on collarbone", "肩颈腰背"),
    ("bare_shoulders", "香肩 / 露肩线条", "bare shoulders, delicate shoulders", "肩颈腰背"),
    ("bare_back", "修长美背 / 蝴蝶骨", "bare back, shoulder blades, back view", "肩颈腰背"),
    ("spinal_line", "背部脊柱沟线条", "back, slender back, graceful posture", "肩颈腰背"),
    ("midriff_navel", "小蛮腰与肚脐", "midriff, navel, slim waist", "肩颈腰背"),
    ("neck_blush", "颈肩泛红微晕", "neck blush, shoulder blush", "肩颈腰背"),
    ("broad_shoulders", "挺拔宽肩（男/御姐）", "broad shoulders, strong silhouette", "肩颈腰背"),
    ("slender_arms", "纤细手臂与腕线", "slender arms, delicate wrists", "肩颈腰背"),
    # 手足与局部细节 (11)
    ("slender_hands", "纤长玉手 / 钢琴手", "delicate hands, slender fingers, graceful hands", "手足细节"),
    ("nail_polish", "精致美甲 / 涂指甲油", "nail polish, manicured nails, fingernails", "手足细节"),
    ("long_nails", "修长尖美甲", "long fingernails, ornate nail art", "手足细节"),
    ("hand_focus", "手部特写构图", "hand focus, detailed fingers", "手足细节"),
    ("bare_legs", "光滑修长美腿", "bare legs, smooth legs", "手足细节"),
    ("slender_calves", "纤细小腿与脚踝", "slender calves, delicate ankles", "手足细节"),
    ("leg_focus", "腿部线条特写", "leg focus, long legs", "手足细节"),
    ("barefoot", "赤足 / 脚踝细节", "barefoot, delicate ankles, bare feet", "手足细节"),
    ("arched_feet", "脚背弓起与脚趾细节", "feet, arched foot, delicate toes", "手足细节"),
    ("foot_focus", "足部特写构图", "foot focus, soles, barefoot", "手足细节"),
    ("paw_hands", "毛绒兽爪 / 肉球手", "animal hands, paws, paw pads", "手足细节"),
    # 兽耳、角、翼与幻想种族 (15)
    ("cat_ears_tail", "猫耳 + 猫尾", "cat ears, cat tail, animal ears", "兽耳幻想"),
    ("fox_ears_tail", "狐耳 + 蓬松狐尾", "fox ears, fluffy fox tail, animal ears", "兽耳幻想"),
    ("nine_tails", "九尾狐 / 多尾", "multiple tails, nine tails, fluffy fox tails", "兽耳幻想"),
    ("rabbit_ears", "长兔耳 + 毛球尾", "rabbit ears, rabbit tail", "兽耳幻想"),
    ("floppy_ears", "垂耳（兔耳/犬耳）", "floppy ears, droopy animal ears", "兽耳幻想"),
    ("wolf_ears_tail", "狼耳 + 狼尾", "wolf ears, wolf tail", "兽耳幻想"),
    ("demon_horns", "恶魔弯角", "demon horns, curved horns", "兽耳幻想"),
    ("ram_horns", "盘旋羊角", "ram horns, curled horns", "兽耳幻想"),
    ("oni_horns", "鬼族单角 / 双角", "oni horns, forehead horns", "兽耳幻想"),
    ("dragon_horns_tail", "龙角 + 龙尾 + 龙鳞", "dragon horns, dragon tail, dragon scales", "兽耳幻想"),
    ("angel_wings_halo", "天使羽翼 + 光环", "angel wings, feathered wings, halo", "兽耳幻想"),
    ("demon_wings_tail", "恶魔蝠翼 + 尖尾", "demon wings, bat wings, demon tail", "兽耳幻想"),
    ("fairy_wings", "半透明妖精翅", "fairy wings, translucent wings, iridescent", "兽耳幻想"),
    ("energy_wings", "光翼 / 晶化能量翼", "luminous wings, crystal wings, glowing wings", "兽耳幻想"),
    ("mermaid_tail", "人鱼鱼尾与珠光鳞片", "mermaid tail, iridescent scales, fish fins", "兽耳幻想"),
    # 机械与人偶特征 (6)
    ("doll_joints", "球形人偶关节 (BJD)", "ball-jointed doll, doll joints, porcelain limbs", "机械人偶"),
    ("cyber_arms", "赛博机械义肢手臂", "mechanical arms, cybernetic limbs, futuristic joints", "机械人偶"),
    ("cyber_legs", "机械义腿 / 仿生腿", "mechanical legs, prosthetic legs, cybernetic", "机械人偶"),
    ("android_seams", "仿生人面板接缝", "android, cybernetic face seams, subtle mechanical lines", "机械人偶"),
    ("crystal_body", "晶化 / 半透明琉璃肢体", "translucent body, crystal limbs, ethereal glow", "机械人偶"),
    ("halo_tech", "科幻悬浮光环（二游风）", "geometric halo, glowing tech halo, floating halo", "机械人偶"),
    # 肤色与皮肤印记 (13)
    ("pale_skin", "冷白皮 / 雪白瓷肌", "pale skin, porcelain skin", "肤色印记"),
    ("fair_skin", "粉白通透肌", "fair skin, soft glowing skin", "肤色印记"),
    ("tan_skin", "小麦色健康肌", "tanned skin, sun-kissed skin", "肤色印记"),
    ("tanlines", "阳光晒痕", "tanlines, tanned skin", "肤色印记"),
    ("dark_skin", "深色魅惑肌", "dark skin, dark-skinned female", "肤色印记"),
    ("albino_look", "白化美学（雪肤白睫）", "albino aesthetic, white eyelashes, pale complexion", "肤色印记"),
    ("glossy_skin", "水润光泽肌", "glossy skin, shiny skin, luminous highlights", "肤色印记"),
    ("wet_skin", "水珠湿润肌肤", "wet skin, water droplets on skin", "肤色印记"),
    ("sweat_glow", "运动微汗光泽", "light sweat, glistening skin, sweatdrop", "肤色印记"),
    ("tattoo_mark", "艺术纹身 / 花臂印记", "tattoo, intricate body markings", "肤色印记"),
    ("glowing_runes", "发光魔法符文印记", "glowing tattoo, luminous runes on skin", "肤色印记"),
    ("battle_scar", "战损伤疤 / 划痕", "scar, facial scar, subtle battle scar", "肤色印记"),
    ("bandages_wrap", "创可贴 / 绷带缠绕", "bandaid on face, bandages, wrapped limbs", "肤色印记"),
]


_CAMERA_TAGS = [
    # 画幅景别
    ("face_closeup", "面部特写", "close-up, face focus, portrait", "画幅景别"),
    ("portrait", "大头胸像", "portrait, head and shoulders", "画幅景别"),
    ("upper_body", "半身像", "upper body, medium shot", "画幅景别"),
    ("cowboy_shot", "牛仔镜头（大腿以上）", "cowboy shot, three-quarter view", "画幅景别"),
    ("full_body", "全身完整入画", "full body, feet in frame", "画幅景别"),
    ("wide_shot", "大远景 / 人物融景", "wide shot, very wide shot, scenery focus", "画幅景别"),
    ("extreme_closeup", "极近特写（眼唇局部）", "extreme close-up, eye focus", "画幅景别"),
    ("cropped_torso", "半身裁切艺术感", "cropped torso, stylish framing", "画幅景别"),
    # 拍摄视角
    ("from_above", "俯拍 / 高机位", "from above, high angle", "拍摄视角"),
    ("from_below", "仰拍 / 低机位（显腿长）", "from below, low angle", "拍摄视角"),
    ("straight_on", "平视正机位", "straight-on, eye-level shot", "拍摄视角"),
    ("from_side", "侧面轮廓视角", "from side, profile", "拍摄视角"),
    ("from_behind", "背影视角", "from behind, back view", "拍摄视角"),
    ("over_shoulder", "过肩回眸视角", "over the shoulder, looking back", "拍摄视角"),
    ("pov", "第一人称主观视角 (POV)", "pov, first-person view", "拍摄视角"),
    ("pov_hands", "第一人称牵手/互动视角", "pov hands, reaching towards viewer", "拍摄视角"),
    ("birds_eye", "上帝视角 / 顶拍", "top-down, bird's-eye view, overhead shot", "拍摄视角"),
    ("worms_eye", "超低贴地仰拍", "worm's-eye view, dramatic low angle", "拍摄视角"),
    # 镜头与构图
    ("dutch_angle", "倾斜镜头（动感）", "dutch angle, tilted frame, dynamic angle", "镜头构图"),
    ("fisheye", "鱼眼超广角镜头", "fisheye, wide-angle lens, foreshortening", "镜头构图"),
    ("foreshortening", "强透视 / 伸手出屏感", "foreshortening, intense perspective", "镜头构图"),
    ("depth_of_field", "浅景深 / 背景虚化", "depth of field, blurry background, bokeh", "镜头构图"),
    ("foreground_blur", "前景虚化层次感", "blurry foreground, depth of field", "镜头构图"),
    ("cinematic_comp", "电影宽画幅构图", "cinematic composition, rule of thirds, letterboxed", "镜头构图"),
    ("symmetrical", "对称构图", "symmetrical composition, centered", "镜头构图"),
    ("framing_border", "画框 / 窗框套景构图", "frame within a frame, window framing", "镜头构图"),
    ("reflection", "镜面 / 水面倒影构图", "reflection, mirror reflection", "镜头构图"),
    ("motion_blur", "动态模糊 / 速度感", "motion blur, dynamic motion", "镜头构图"),
    # 视线交互
    ("looking_at_viewer", "直视镜头", "looking at viewer, eye contact", "视线交互"),
    ("looking_away", "看向画面外（故事感）", "looking away, candid shot", "视线交互"),
    ("looking_back", "回头看镜头", "looking back, looking at viewer", "视线交互"),
    ("looking_up", "仰头望向镜头", "looking up, upturned eyes", "视线交互"),
    ("looking_down", "低头俯视镜头", "looking down, looking down at viewer", "视线交互"),
    ("looking_to_side", "侧目瞥视", "looking to the side, sidelong glance", "视线交互"),
]

_ACCESSORIES_TAGS = [
    # 丝袜与腿饰
    ("white_thighhighs", "纯白过膝袜 / 白丝", "white thighhighs, zettai ryouiki", "丝袜腿饰"),
    ("black_thighhighs", "黑丝过膝袜", "black thighhighs, sheer thighhighs", "丝袜腿饰"),
    ("black_pantyhose", "黑色连裤袜 / 黑丝", "black pantyhose, sheer legwear", "丝袜腿饰"),
    ("white_pantyhose", "白色连裤袜 / 白丝", "white pantyhose, translucent legwear", "丝袜腿饰"),
    ("fishnets", "渔网袜", "fishnet thighhighs, fishnets", "丝袜腿饰"),
    ("lace_thighhighs", "蕾丝花边过膝袜", "lace-trimmed legwear, thighhighs", "丝袜腿饰"),
    ("garter_straps", "吊袜带 / 腿环", "garter straps, thigh strap, garter belt", "丝袜腿饰"),
    ("loose_socks", "JK 泡泡袜", "loose socks, white socks", "丝袜腿饰"),
    ("kneehighs", "中筒小腿袜", "kneehighs, striped socks", "丝袜腿饰"),
    ("bare_legs_anklet", "光腿 + 脚链", "bare legs, anklet", "丝袜腿饰"),
    # 头饰与发饰
    ("hair_ribbon", "大蝴蝶结发带", "hair ribbon, hair bow", "头饰发饰"),
    ("hairclip", "精致发卡 / 侧边夹", "hairclip, hair ornament", "头饰发饰"),
    ("beret", "贝雷帽", "beret, stylish hat", "头饰发饰"),
    ("witch_hat", "尖顶魔女帽", "witch hat, wide-brimmed hat", "头饰发饰"),
    ("maid_headdress", "蕾丝女仆发箍", "maid headdress, frilled hairband", "头饰发饰"),
    ("flower_hair", "鲜花发饰 / 花环", "hair flower, floral hair ornament", "头饰发饰"),
    ("tiara_crown", "皇冠 / 宝石头冠", "tiara, mini crown, jeweled ornament", "头饰发饰"),
    ("headphones", "头戴式耳机", "headphones, headphones around neck", "头饰发饰"),
    ("hairpin_chinese", "古风发簪 / 步摇", "hairpin, tassel hair ornament", "头饰发饰"),
    # 眼镜与首饰
    ("round_glasses", "细框圆眼镜", "round eyewear, thin-framed glasses", "眼镜首饰"),
    ("under_rim_glasses", "半框 / 下框眼镜", "under-rim eyewear, glasses", "眼镜首饰"),
    ("sunglasses", "墨镜 / 架在头顶", "sunglasses, eyewear on head", "眼镜首饰"),
    ("black_choker", "黑色项圈 / Choker", "black choker, neck ribbon", "眼镜首饰"),
    ("lace_choker", "蕾丝颈链", "lace choker, pendant choker", "眼镜首饰"),
    ("pearl_necklace", "珍珠项链", "pearl necklace, jewelry", "眼镜首饰"),
    ("drop_earrings", "长款流苏/宝石耳环", "drop earrings, crystal earrings", "眼镜首饰"),
    ("piercings", "潮流耳钉 / 耳骨夹", "ear piercing, multiple earrings", "眼镜首饰"),
    # 手套与袖饰
    ("fingerless_gloves", "露指手套", "fingerless gloves, black gloves", "手套袖饰"),
    ("elbow_gloves", "过肘礼服长手套", "elbow gloves, satin gloves", "手套袖饰"),
    ("lace_gloves", "蕾丝短手套", "lace gloves, bridal gloves", "手套袖饰"),
    ("detached_sleeves", "分离式袖套", "detached sleeves, wide sleeves", "手套袖饰"),
    ("arm_warmers", "针织袖套 / 暖袖", "arm warmers, wrist cuffs", "手套袖饰"),
    ("bracelet_rings", "手链与戒指叠戴", "bracelet, rings, delicate jewelry", "手套袖饰"),
    # 鞋靴与包袋
    ("mary_janes", "玛丽珍漆皮小皮鞋", "mary janes, glossy shoes", "鞋靴包袋"),
    ("loafers", "JK 乐福鞋", "loafers, brown loafers", "鞋靴包袋"),
    ("knee_boots", "及膝长靴 / 骑士靴", "knee boots, leather boots", "鞋靴包袋"),
    ("high_heels", "细高跟鞋 / 绑带跟", "high heels, strappy heels", "鞋靴包袋"),
    ("sneakers", "潮流运动板鞋", "sneakers, casual shoes", "鞋靴包袋"),
    ("crossbody_bag", "精致斜挎小包", "shoulder bag, crossbody bag", "鞋靴包袋"),
    ("school_bag", "日系手提书包", "school bag, bag charm", "鞋靴包袋"),
]

_ART_STYLE_TAGS = [
    # 涂色与笔触质感
    ("impasto", "厚涂油画质感", "impasto, painterly, visible brushstrokes, rich texture", "涂色笔触"),
    ("cel_shading", "赛璐璐动画平涂", "cel shading, crisp lineart, anime coloring, clean colors", "涂色笔触"),
    ("semi_impasto", "日系半厚涂（赛璐璐融合）", "semi-impasto, soft shading, detailed anime coloring", "涂色笔触"),
    ("flat_color", "扁平插画 / 潮酷平涂", "flat color, graphic illustration, bold shapes", "涂色笔触"),
    ("glossy_render", "高光果冻 / 晶莹质感", "glossy, luminous highlights, polished rendering, translucent", "涂色笔触"),
    ("delicate_lineart", "精致细线稿 + 轻上色", "fine lineart, delicate lines, light shading, airy feel", "涂色笔触"),
    ("bold_outline", "粗描边漫画感", "thick outline, bold lineart, pop art vibe", "涂色笔触"),
    ("soft_pastel", "粉彩柔和奶油风", "pastel colors, soft rendering, gentle gradients", "涂色笔触"),
    # 传统媒介模拟
    ("watercolor", "透明水彩晕染", "watercolor (medium), wet on wet, watercolor paper texture", "传统媒介"),
    ("oil_painting", "古典油画画布质感", "oil painting (medium), canvas texture, classical aesthetic", "传统媒介"),
    ("acrylic_gouache", "水粉 / 丙烯哑光质感", "gouache (medium), matte finish, opaque brushstrokes", "传统媒介"),
    ("colored_pencil", "彩铅手绘质感", "colored pencil (medium), sketchy shading, warm texture", "传统媒介"),
    ("pencil_sketch", "铅笔素描 / 速写感", "graphite (medium), pencil sketch, hatching, monochrome", "传统媒介"),
    ("ink_wash", "水墨国风晕染", "ink wash painting, sumi-e, flowing ink, rice paper texture", "传统媒介"),
    ("stained_glass", "彩色玻璃 / 华丽镶嵌", "stained glass, jewel tones, ornate linework", "传统媒介"),
    ("ukiyo_e", "浮世绘木版画风", "ukiyo-e, woodblock print texture, traditional Japanese art", "传统媒介"),
    # 时代与镜头后期
    ("retro_90s", "90年代复古赛璐璐动画", "1990s (style), retro artstyle, vintage anime aesthetic", "时代后期"),
    ("film_grain", "胶片颗粒 / 空气感", "film grain, analog film aesthetic, subtle vignette", "时代后期"),
    ("chromatic_aberration", "色散 / 赛博光学边缘", "chromatic aberration, optical aberration, glowing edges", "时代后期"),
    ("soft_focus", "柔焦梦幻 / 雾面滤镜", "soft focus, dreamy atmosphere, blooming highlights", "时代后期"),
    ("bloom_glow", "高光溢出 / 圣光柔晕", "bloom, halation, glowing light, ethereal", "时代后期"),
    ("halftone_manga", "网点纸黑白漫画感", "manga (style), screentone, halftone, crisp ink", "时代后期"),
    ("pixel_art", "精致像素艺术", "pixel art, crisp pixels, retro game aesthetic", "时代后期"),
    # 明暗与色彩倾向
    ("chiaroscuro", "强明暗对比 / 伦勃朗光感", "chiaroscuro, dramatic shadows, high contrast", "明暗色调"),
    ("high_key", "高明度通透日系小清新", "high key, bright airy lighting, pure whites, clean aesthetic", "明暗色调"),
    ("low_key", "低调暗黑深邃氛围", "low key, dark aesthetic, moody shadows, dramatic", "明暗色调"),
    ("muted_morandi", "莫兰迪低饱和高级灰", "muted colors, desaturated palette, understated elegance", "明暗色调"),
    ("vivid_pop", "高饱和霓虹撞色", "vibrant colors, vivid palette, colorful contrast", "明暗色调"),
    ("limited_palette", "限定双色 / 少色系高级感", "limited palette, selective color, artistic restraint", "明暗色调"),
    ("warm_cinematic", "电影暖橙青色调", "teal and orange, cinematic color grading, atmospheric", "明暗色调"),
]

_EXTRA_TEXT_CATALOGS = {
    "camera": ("cam", _CAMERA_TAGS),
    "accessories": ("acc", _ACCESSORIES_TAGS),
    "art_style": ("art", _ART_STYLE_TAGS),
}


def _load_pw_extra_text_catalog(key: str) -> list[dict]:
    prefix, rows = _EXTRA_TEXT_CATALOGS[key]
    parsed = []
    for k, zh, en, cat in rows:
        parsed.append({
            "id": f"{prefix}:{k}",
            "catalog": key,
            "title_zh": zh,
            "desc_zh": en,
            "cat": cat,
            "line": cat,
            "adult": False,
            "prompt": en,
            "thumb_url": "",
            "full_url": "",
            "angles": [],
            "_blob": f"{k} {zh} {en} {cat}".lower(),
        })
    return parsed


def _draw_extra_text_slot(key: str, excl: set[str], rng) -> dict:
    prefix, rows = _EXTRA_TEXT_CATALOGS[key]
    cand = [x for x in rows if f"{prefix}:{x[0]}" not in excl] or rows
    k, zh, en, cat = rng.choice(cand)
    return {
        "id": f"{prefix}:{k}",
        "catalog": key,
        "title_zh": zh,
        "sub_zh": cat,
        "badges": [cat],
        "adult": False,
        "prompt": en,
        "thumb_url": "",
        "full_url": "",
    }


def _load_pw_body_parts_catalog() -> list[dict]:
    parsed = []
    for k, zh, en, cat in _BODY_PARTS:
        parsed.append({
            "id": f"bp:{k}",
            "catalog": "body_parts",
            "title_zh": zh,
            "desc_zh": en,
            "cat": cat,
            "line": cat,
            "adult": False,
            "prompt": en,
            "thumb_url": "",
            "full_url": "",
            "angles": [],
            "_blob": f"{k} {zh} {en} {cat}".lower(),
        })
    return parsed


def _draw_body_part_slot(excl: set[str], rng) -> dict:
    cand = [x for x in _BODY_PARTS if f"bp:{x[0]}" not in excl] or _BODY_PARTS
    k, zh, en, cat = rng.choice(cand)
    return {
        "id": f"bp:{k}",
        "catalog": "body_parts",
        "title_zh": zh,
        "sub_zh": cat,
        "badges": [cat],
        "adult": False,
        "prompt": en,
        "thumb_url": "",
        "full_url": "",
    }


def _load_pw_adult_props_catalog() -> list[dict]:
    parsed = []
    for k, zh, en, cat in _ADULT_PROPS:
        parsed.append({
            "id": f"ap:{k}",
            "catalog": "adult_props",
            "title_zh": zh,
            "desc_zh": en,
            "cat": cat,
            "line": "18+",
            "adult": True,
            "prompt": en,
            "thumb_url": "",
            "full_url": "",
            "angles": [],
            "_blob": f"{k} {zh} {en} {cat}".lower(),
        })
    return parsed


def _load_pw_catalog(key: str) -> list[dict]:
    if key in _POSEWEAR_CACHE:
        return _POSEWEAR_CACHE[key]
    if key == "characters":
        parsed = _load_pw_characters_catalog()
        _POSEWEAR_CACHE[key] = parsed
        return parsed
    if key == "danbooru_dict":
        parsed = _load_pw_danbooru_dict_catalog()
        _POSEWEAR_CACHE[key] = parsed
        return parsed
    if key == "adult_props":
        parsed = _load_pw_adult_props_catalog()
        _POSEWEAR_CACHE[key] = parsed
        return parsed
    if key == "body_parts":
        parsed = _load_pw_body_parts_catalog()
        _POSEWEAR_CACHE[key] = parsed
        return parsed
    if key in _EXTRA_TEXT_CATALOGS:
        parsed = _load_pw_extra_text_catalog(key)
        _POSEWEAR_CACHE[key] = parsed
        return parsed
    fp = _POSEWEAR_DIR / f"{key}.json"
    if not fp.is_file():
        return []
    import json as _json

    raw = _json.loads(fp.read_text(encoding="utf-8"))
    rows = raw.get("items") if isinstance(raw, dict) else raw
    parsed = []
    for it in (rows or []):
        if not isinstance(it, dict):
            continue
        item_id = str(it.get("id") or "")
        title_zh = str(it.get("ti") or it.get("zh") or item_id).strip()
        desc_zh = str(it.get("zh") or "").strip()
        cat = str(it.get("cat") or it.get("sec") or "").strip()
        line = str(it.get("line") or "").strip()
        is_adult = bool(it.get("a")) or ("性感" in line) or ("sexy" in str(it.get("lineEn") or "").lower())
        prompt = _clean_pw_prompt(it.get("en") or it.get("kw") or "", it.get("lineEn") or "")

        angles_out = []
        raw_angles = it.get("angles")
        if isinstance(raw_angles, list):
            for a in raw_angles:
                if not isinstance(a, dict):
                    continue
                at = _pw_img_url(a.get("t") or a.get("o") or "")
                af = _pw_img_url(a.get("o") or a.get("t") or "")
                angles_out.append({
                    "zh": str(a.get("zh") or "").strip(),
                    "en": _clean_pw_prompt(a.get("en") or ""),
                    "thumb_url": at,
                    "full_url": af or at,
                })

        thumb = _pw_img_url(it.get("t") or it.get("o") or "")
        full = _pw_img_url(it.get("o") or it.get("t") or "")
        if not thumb and angles_out:
            thumb = angles_out[0]["thumb_url"]
            full = angles_out[0]["full_url"]

        blob = " ".join([
            item_id, title_zh, desc_zh, cat, line,
            str(it.get("catEn") or ""), str(it.get("lineEn") or ""),
            str(it.get("en") or ""), str(it.get("kw") or ""), str(it.get("ja") or ""),
        ]).lower()

        parsed.append({
            "id": item_id,
            "catalog": key,
            "title_zh": title_zh[:48] + ("…" if len(title_zh) > 48 else ""),
            "desc_zh": desc_zh,
            "cat": cat,
            "line": line,
            "adult": is_adult,
            "prompt": prompt,
            "thumb_url": thumb,
            "full_url": full or thumb,
            "angles": angles_out,
            "_blob": blob,
        })
    _POSEWEAR_CACHE[key] = parsed
    return parsed


def _filter_pw_items(rows: list[dict], *, cat: str = "", q: str = "", adult: str = "all") -> list[dict]:
    out = rows
    if adult == "safe":
        out = [r for r in out if not r["adult"]]
    elif adult == "adult_only":
        out = [r for r in out if r["adult"]]
    if cat:
        out = [r for r in out if r["cat"] == cat]
    if q and q.strip():
        qs = q.strip()
        toks = [t.strip().lower() for t in re.split(r"[\s,|/]+", qs) if t.strip()]
        if toks:
            if "|" in qs:
                out = [r for r in out if any(t in r["_blob"] for t in toks)]
            else:
                out = [r for r in out if all(t in r["_blob"] for t in toks)]
    return out


def _strip_pw_internal(it: dict) -> dict:
    return {k: v for k, v in it.items() if not k.startswith("_")}


@router.get("/api/posewear/meta")
def posewear_meta():
    catalogs = []
    for key, label, icon in _POSEWEAR_CATALOG_META:
        rows = _load_pw_catalog(key)
        cats = []
        seen = set()
        for r in rows:
            c = r["cat"]
            if c and c not in seen:
                seen.add(c)
                cats.append(c)
        if key == "danbooru_dict":
            present = set(cats)
            cats = [lbl for lbl in _DICT_SUBCAT_ORDER if lbl in present]
        catalogs.append({
            "key": key,
            "label": label,
            "icon": icon,
            "total": len(rows),
            "adult_count": sum(1 for r in rows if r["adult"]),
            "cats": cats,
        })
    return {"catalogs": catalogs}


@router.get("/api/posewear/list")
def posewear_list(catalog: str = "poses", cat: str = "", q: str = "", adult: str = "all", page: int = 1, limit: int = 20):
    valid = {k for k, _, _ in _POSEWEAR_CATALOG_META}
    key = catalog if catalog in valid else "poses"
    page = max(1, int(page or 1))
    limit = max(1, min(40, int(limit or 20)))
    filtered = _filter_pw_items(_load_pw_catalog(key), cat=cat.strip(), q=q, adult=(adult or "all").lower())
    total = len(filtered)
    total_pages = max(1, (total + limit - 1) // limit)
    page = min(page, total_pages)
    start = (page - 1) * limit
    slice_items = [_strip_pw_internal(r) for r in filtered[start:start + limit]]
    return {
        "catalog": key,
        "total": total,
        "page": page,
        "total_pages": total_pages,
        "items": slice_items,
    }


_CHAR_POOL_CACHE = None

_OC_SPECIES = [
    ("人类少女", "human girl", "少女"),
    ("猫耳娘", "cat girl, cat ears, cat tail", "猫娘"),
    ("狐耳娘", "fox girl, fox ears, fluffy fox tail", "狐娘"),
    ("兔耳娘", "bunny girl, rabbit ears, rabbit tail", "兔娘"),
    ("狼耳娘", "wolf girl, wolf ears, wolf tail", "狼娘"),
    ("精灵少女", "elf, pointy ears", "精灵"),
    ("魅魔少女", "succubus, demon horns, demon tail, demon wings", "魅魔"),
    ("龙娘", "dragon girl, dragon horns, dragon tail", "龙娘"),
    ("天使少女", "angel, halo, white wings", "天使"),
    ("吸血鬼少女", "vampire, sharp fangs, red eyes", "吸血鬼"),
    ("神社巫女", "miko, shrine maiden", "巫女"),
    ("魔法少女", "magical girl", "魔法少女"),
    ("大小姐", "ojou-sama, noble girl", "大小姐"),
    ("赛博少女", "cyberpunk girl, futuristic accessories", "赛博"),
    ("幽灵少女", "ghost girl, translucent hair", "幽灵"),
    ("机械姬", "android girl, mechanical joints", "机械姬"),
]
_OC_HAIR_COLORS = [
    ("银白发", "silver hair"),
    ("金发", "blonde hair"),
    ("黑发", "black hair"),
    ("粉发", "pink hair"),
    ("浅蓝发", "light blue hair"),
    ("淡紫发", "lavender hair"),
    ("酒红发", "red hair"),
    ("亚麻棕发", "light brown hair"),
    ("薄荷绿发", "aqua hair"),
    ("白发挑染", "white hair, multicolored hair"),
]
_OC_EYE_COLORS = [
    ("红瞳", "red eyes"),
    ("金瞳", "golden eyes"),
    ("蓝瞳", "blue eyes"),
    ("紫瞳", "purple eyes"),
    ("翠绿瞳", "green eyes"),
    ("粉瞳", "pink eyes"),
    ("异色瞳", "heterochromia"),
    ("琥珀瞳", "amber eyes"),
]
_OC_VIBES = [
    ("娇小可爱", "petite, cute"),
    ("清纯元气", "cheerful, youthful"),
    ("优雅修长", "slender, elegant"),
    ("温柔御姐", "mature female, gentle"),
    ("高冷美少女", "cool beauty, aloof"),
    ("软萌慵懒", "soft, dreamy"),
]


def _get_popular_characters() -> list[dict]:
    global _CHAR_POOL_CACHE
    if _CHAR_POOL_CACHE is not None:
        return _CHAR_POOL_CACHE
    import csv

    csv_path = BASE_DIR / "assets" / "danbooru_tags_full_zh.csv"
    out = []
    skip_words = (
        "(cosplay)", "costume)", "trainer_(", "producer_(", "sensei_(",
        "doctor_(", "commander_(", "admiral_(", "manjuu_(", "protagonist",
        "master_(", "kanchou", "rover_(",
    )
    if csv_path.is_file():
        with csv_path.open("r", encoding="utf-8", errors="ignore") as f:
            for row in csv.reader(f):
                if len(row) < 5 or row[1] != "4":
                    continue
                try:
                    cnt = int(row[2])
                except Exception:
                    continue
                if cnt < 500:
                    continue
                raw_tag = row[0].strip()
                tl = raw_tag.lower()
                if any(w in tl for w in skip_words):
                    continue
                zh = row[4].strip()
                # 优先展示有中文名的角色；没有中文名则用清理后的英文名
                clean_en = raw_tag.replace("_", " ")
                display_zh = zh if re.search(r"[\u4e00-\u9fff]", zh) else clean_en
                out.append({
                    "id": f"char:{raw_tag}",
                    "raw": raw_tag,
                    "en": clean_en,
                    "zh": display_zh,
                    "count": cnt,
                })
    _CHAR_POOL_CACHE = out
    return out


def _draw_character_slot(char_mode: str, char_series: str, people: str, excl: set[str], rng) -> dict:
    is_couple = (people == "couple")
    prefix = "2girls" if is_couple else "1girl, solo"
    if char_mode == "oc":
        sp_zh, sp_en, sp_tag = rng.choice(_OC_SPECIES)
        hc_zh, hc_en = rng.choice(_OC_HAIR_COLORS)
        ec_zh, ec_en = rng.choice(_OC_EYE_COLORS)
        vb_zh, vb_en = rng.choice(_OC_VIBES)
        title = f"{hc_zh}{ec_zh} · {sp_zh}" + ("（双人）" if is_couple else "")
        prompt = f"{prefix}, {sp_en}, {hc_en}, {ec_en}, {vb_en}"
        return {
            "id": f"oc:{sp_tag}:{hc_zh}:{ec_zh}:{vb_zh}",
            "catalog": "character",
            "mode": "oc",
            "title_zh": title,
            "sub_zh": f"原创人设 · {vb_zh}",
            "badges": [sp_tag, hc_zh, ec_zh, vb_zh],
            "adult": False,
            "prompt": prompt,
            "thumb_url": "",
            "full_url": "",
        }

    pool = _get_popular_characters()
    series_key = (char_series or "all").strip().lower()
    if series_key and series_key != "all":
        filtered = [c for c in pool if series_key in c["raw"].lower()]
        if filtered:
            pool = filtered
    if not pool:
        return _draw_character_slot("oc", "all", people, excl, rng)

    cand = [c for c in pool if c["id"] not in excl] or pool
    if is_couple and len(cand) >= 2:
        c1, c2 = rng.sample(cand, 2)
        title = f"{c1['zh']} & {c2['zh']}"
        prompt = f"2girls, {c1['en']}, {c2['en']}"
        return {
            "id": f"{c1['id']}+{c2['id']}",
            "catalog": "character",
            "mode": "anime_char",
            "title_zh": title,
            "sub_zh": "双人同框 · Danbooru 热门角色",
            "badges": [c1["zh"].split("(")[0].strip(), c2["zh"].split("(")[0].strip()],
            "adult": False,
            "prompt": prompt,
            "thumb_url": "",
            "full_url": "",
        }

    picked = rng.choice(cand)
    cnt_k = f"{picked['count']/1000:.1f}k 图" if picked["count"] >= 1000 else f"{picked['count']} 图"
    return {
        "id": picked["id"],
        "catalog": "character",
        "mode": "anime_char",
        "title_zh": picked["zh"],
        "sub_zh": picked["en"],
        "badges": [f"🔥 {cnt_k}", "双人" if is_couple else "单人"],
        "adult": False,
        "prompt": f"{prefix}, {picked['en']}",
        "thumb_url": "",
        "full_url": "",
    }



_ADULT_PROPS = [
    ("egg_vibrator", "跳蛋", "egg vibrator, vibrator under clothes", "振动类"),
    ("remote_vibrator", "遥控跳蛋", "remote control vibrator, holding remote control", "振动类"),
    ("vibrator", "振动棒", "vibrator, sex toy", "振动类"),
    ("magic_wand", "电动按摩棒", "hitachi magic wand, vibrator", "振动类"),
    ("dildo", "假阳具", "dildo, sex toy", "玩具类"),
    ("suction_dildo", "吸盘玩具", "suction cup dildo, sex toy", "玩具类"),
    ("anal_beads", "拉珠", "anal beads, sex toy", "玩具类"),
    ("tail_plug", "兽尾肛塞", "butt plug, tail plug", "玩具类"),
    ("jewel_plug", "宝石肛塞", "butt plug, jeweled butt plug", "玩具类"),
    ("nipple_clamps", "乳夹 / 链条夹", "nipple clamps, chain", "饰品道具"),
    ("nipple_vibrator", "震动乳贴", "nipple vibrators, sex toy", "振动类"),
    ("collar_leash", "项圈与牵引绳", "collar, leash, bell collar", "束缚配饰"),
    ("handcuffs", "手铐", "handcuffs, wrists bound", "束缚配饰"),
    ("fuzzy_handcuffs", "毛绒手铐", "fuzzy handcuffs, pink handcuffs", "束缚配饰"),
    ("blindfold", "丝绸眼罩", "blindfold, lace blindfold", "束缚配饰"),
    ("ribbon_bondage", "丝带捆绑", "ribbon bondage, tied up, silk ribbon", "束缚配饰"),
    ("shibari", "龟甲缚 / 绳艺", "rope, shibari, bondage", "束缚配饰"),
    ("ball_gag", "口球", "ball gag, gag", "束缚配饰"),
    ("vibrator_panties", "震动内裤", "vibrator in panties, wet panties", "振动类"),
    ("feather_tickle", "羽毛挑逗", "feather, holding feather, teasing", "情趣小物"),
    ("riding_crop", "马鞭 / 小皮鞭", "riding crop, whip", "情趣小物"),
    ("ankle_cuffs", "脚铐", "ankle cuffs, shackles", "束缚配饰"),
]


def _draw_adult_prop_slot(excl: set[str], rng) -> dict:
    cand = [x for x in _ADULT_PROPS if f"ap:{x[0]}" not in excl] or _ADULT_PROPS
    key, zh, en, cat = rng.choice(cand)
    return {
        "id": f"ap:{key}",
        "catalog": "adult_props",
        "title_zh": zh,
        "sub_zh": cat,
        "badges": ["18+", cat],
        "adult": True,
        "prompt": en,
        "thumb_url": "",
        "full_url": "",
    }


def _is_couple_pose(row: dict) -> bool:
    blob = (row.get("line", "") + " " + row.get("title_zh", "") + " " + row.get("prompt", "")).lower()
    return any(k in blob for k in ("双人", "情侣", "2人", "couple", "partner", "2girls", "2boys", "1boy, 1girl", "two people"))


@router.get("/api/posewear/draw")
def posewear_draw(
    slots: str = "character,poses,outfit,expressions",
    char_mode: str = "anime_char",
    char_series: str = "all",
    pose_lib: str = "poses",
    people: str = "solo",
    outfit: str = "anime",
    adult: str = "all",
    exclude: str = "",
):
    import random as _rand

    req_slots = [s.strip() for s in (slots or "").split(",") if s.strip()]
    excl = {x.strip() for x in (exclude or "").split(",") if x.strip()}
    outfit_cat = outfit if outfit in {"anime", "costumes", "dynasties"} else "anime"
    pose_cat = pose_lib if pose_lib in {"poses", "depths"} else "poses"
    people_mode = (people or "solo").lower()
    valid = {k for k, _, _ in _POSEWEAR_CATALOG_META}
    adult_mode = (adult or "all").lower()

    result = {}
    for slot in req_slots:
        if slot == "character":
            result["character"] = _draw_character_slot(char_mode, char_series, people_mode, excl, _rand)
            continue
        if slot == "adult_props":
            if adult_mode != "safe":
                result["adult_props"] = _draw_adult_prop_slot(excl, _rand)
            continue
        if slot == "body_parts":
            result["body_parts"] = _draw_body_part_slot(excl, _rand)
            continue
        if slot in _EXTRA_TEXT_CATALOGS:
            result[slot] = _draw_extra_text_slot(slot, excl, _rand)
            continue
        if slot == "outfit":
            cat_key = outfit_cat
        elif slot == "poses":
            cat_key = pose_cat
        elif slot in valid:
            cat_key = slot
        else:
            continue

        rows = _load_pw_catalog(cat_key)
        pool = _filter_pw_items(rows, adult=adult_mode)
        if not pool and adult_mode == "adult_only":
            pool = rows
        # 单人/双人过滤仅针对姿势库
        if slot == "poses" and people_mode in {"solo", "couple"}:
            p_filtered = [r for r in pool if (_is_couple_pose(r) if people_mode == "couple" else not _is_couple_pose(r))]
            if p_filtered:
                pool = p_filtered
        if not pool:
            continue
        cand = [r for r in pool if r["id"] not in excl] or pool
        picked = _rand.choice(cand)
        item = _strip_pw_internal(picked)
        angles = item.get("angles") or []
        if angles:
            ang = _rand.choice(angles)
            item["angle_zh"] = ang.get("zh") or ""
            item["thumb_url"] = ang.get("thumb_url") or item["thumb_url"]
            item["full_url"] = ang.get("full_url") or item["full_url"]
            ang_en = ang.get("en") or ""
            if ang_en and ang_en.lower() not in item["prompt"].lower():
                item["prompt"] = f"{item['prompt']}, {ang_en}" if item["prompt"] else ang_en
        result[slot] = item
    return {"slots": result}


@router.get("/api/posewear/image")
async def posewear_image_proxy(url: str = ""):
    u = (url or "").strip()
    parts = urlsplit(u)
    if parts.scheme != "https" or (parts.hostname or "").lower() not in _POSEWEAR_IMG_HOSTS:
        raise HTTPException(status_code=400, detail="不允许的 PoseWear 图片来源")
    try:
        async with httpx.AsyncClient(
            timeout=15.0,
            follow_redirects=False,
            headers={"User-Agent": "NAI-Studio-Custom/1.0", "Referer": "https://posewear.pages.dev/"},
        ) as client:
            r = await client.get(u)
            if r.status_code != 200:
                raise HTTPException(status_code=502, detail=f"上游图片返回 {r.status_code}")
            ctype = r.headers.get("content-type", "image/webp").split(";")[0].strip()
            if not ctype.startswith("image/"):
                raise HTTPException(status_code=502, detail="上游响应非图片")
            return Response(
                content=r.content,
                status_code=200,
                media_type=ctype,
                headers={"Cache-Control": "public, max-age=604800"},
            )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"代理 PoseWear 图片失败: {e}")
