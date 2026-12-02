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
