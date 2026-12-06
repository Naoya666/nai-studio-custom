// ============================================================
// 图生图画布编辑器: 画笔 / 蒙版 / 裁剪重绘 / 缩放视图
// ============================================================
import {
    el,
    elSvg,
    clear,
    toast,
    sliderRow,
    enableDrop,
    registerPasteImageZone,
    $$,
    isCoarsePointer,
    lockBodyScroll,
} from "../ui.js";
import { imageUrl, uploadFiles, get } from "../api.js";
import {
    CROP_INSET_STEP,
    CROP_MAX_INSET,
    CROP_MIN_INSET,
    cropHandleCenter,
    cropHandleRadius,
    cropRectFromAnchor,
    cropRectFromDrag,
    cropRectFromMove,
    cropVisibleRect,
    expandCropRect,
    hitCropHandle,
    hitCropRect,
    innerCropRect as innerRect,
    normalizeCropRect as normalizeCrop,
} from "../cropRect.js";
import {
    BRUSH_DEFAULT,
    BRUSH_MAX,
    BRUSH_MIN,
    BRUSH_ROUND,
    BRUSH_SQUARE,
    MASK_CELL,
    brushCells,
    brushSpan,
    collectCells,
    cropToAlign64,
    snapToCellCenter,
    strokeCellSet,
    strokeCellSetDetailed,
} from "../maskGrid.js";

// ---------------- 图片编辑器 (图生图/重绘) ----------------

export function imageEditor(container, { onChange, onImageLoad, onOutpaintSizeChange, onImportSourcePrompt } = {}) {
  clear(container);
  const state = {
    mode: "图生图",
    brushColor: "#000000",
    brushSize: BRUSH_DEFAULT,   // 笔刷大小: **格数** (4~50), 边长 = 该值 × 8 像素
    tool: "brush",
    squareBrush: false,   // Square Brush: 勾选 = 方形笔刷, 取消 = 圆形笔刷 (对齐官网的 Square Brush)
    drawing: false,
    image: null,
    sourceFile: null,
    sourcePath: null,
    cropMode: false,      // 裁剪重绘是否启用 (选中「▣ 裁剪」置位, 仅局部重绘模式生效)
    cropInset: CROP_MIN_INSET,   // 内侧框相对外侧框的内缩像素 a
    cropRect: null,       // 外侧选框 {x, y, w, h} (图像像素, 64 的倍数); 只能存在一个
    outpaint: { top: 0, bottom: 0, left: 0, right: 0, seam: 32 }, // 四向扩图扩展像素 (64 倍数) 与接缝融合宽度
  };

  const wrap = el("div", { class: "img-editor-wrap" });

  // 滚轮缩放视图 (以鼠标指针为中心): scale 为相对"适应大小"的倍数, x/y 为平移 (CSS px)
  let view = { scale: 1, x: 0, y: 0 };
  const VIEW_MIN = 0.2, VIEW_MAX = 12;

  // 画布区: 只显示合成画布 (背景 + 遮罩预览), 其余为工作层
  // 画布区内的悬停预览/尺寸标签都是 absolute 定位, 依赖 canvasWrap 作为包含块。
  // CSS 里已写 position: relative, 这里再兜一道: 万一被别处的样式覆盖成 static,
  // 预览会整块跑到页面角落 (与画布脱开), 那种故障很难一眼看出原因。
  const canvasWrap = el("div", { class: "editor-canvas-wrap", style: "position:relative;" });
  const bgCanvas = el("canvas", { style: "display:none;" });
  const maskCanvas = el("canvas", { style: "display:none;" });
  const doodleCanvas = el("canvas", { style: "display:none;" });
  const compositeCanvas = el("canvas");
  const ctx = (c) => c.getContext("2d");
  const placeholder = el("div", { class: "editor-placeholder", html: "🖼️ 点击上传、拖入或 Ctrl+V 粘贴基础图片<br/><span class='muted'>支持图生图 / 局部重绘 / 涂鸦重绘</span>" });
  canvasWrap.append(placeholder);

  /** 纯计算: 某张图会被居中裁剪成什么尺寸 (与 setupCanvases 用同一套 cropToAlign64, 结果必然一致) */
  const cropResultOf = (img) => cropToAlign64(img.naturalWidth || img.width, img.naturalHeight || img.height);

  function setupCanvases(img) {
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    // 上传图片尺寸不是 64 的倍数时, 居中裁剪掉多余部分 (削得尽可能少, 只削到对齐为止)。
    // 这样画布边长必然是 64 的倍数, 而 64 = 8x8, 所以 8x8 网格一定能整除画布, 不会有残缺格子。
    const fit = cropToAlign64(srcW, srcH);
    const w = fit.dw;
    const h = fit.dh;
    [bgCanvas, doodleCanvas, compositeCanvas].forEach((c) => {
      c.width = w;
      c.height = h;
    });
    // 蒙版画布: 与画布同尺寸, 但绘制时只在 8x8 网格上落笔 (每个格子统一涂满/清空)。
    // 不再用 1/8 分辨率的小画布 —— 那样预览与导出之间会多一层放大, 做不到所见即所得。
    maskCanvas.width = w;
    maskCanvas.height = h;
    ctx(bgCanvas).drawImage(img, fit.sx, fit.sy, fit.sw, fit.sh, 0, 0, w, h);
    ctx(maskCanvas).clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    ctx(doodleCanvas).clearRect(0, 0, w, h);
    resetHistory();   // 换图后历史失效
    cropDrag = null;
    state.cropRect = null;   // 换图后旧选框的坐标不再成立
    state.outpaint = { top: 0, bottom: 0, left: 0, right: 0, seam: state.outpaint?.seam || 16 };
    if (typeof syncOutpaintUI === "function") syncOutpaintUI();
    clear(canvasWrap);
    canvasWrap.classList.add("has-image");
    canvasWrap.append(compositeCanvas, restoreBtn, removeOverlayBtn, zoomControls);
    renderComposite();
    updateRemoveBtn();
    // 换图复位缩放视图到默认位置与大小
    view = { scale: 1, x: 0, y: 0 };
    applyView();
  }

  /**
   * 把图生图区域的图片调整到指定分辨率 (面板上的宽/高改变时由外部调用)。
   *
   * 底图 / 蒙版 / 涂鸦 / 合成画布连同裁剪选框一起缩放到新尺寸 —— 送进模型的每一张图 (含蒙版)
   * 都与面板分辨率逐像素一致, 不再出现"图片尺寸和生成分辨率对不上"的错位。
   * 蒙版与涂鸦用最近邻缩放, 保持二值 alpha (平滑插值会多出一圈半透明过渡像素, 后端按
   * "非零即白"映射后重绘范围会悄悄放大一圈); 底图用平滑缩放, 与后端 LANCZOS 的观感一致。
   * 尺寸由调用方按 64 对齐 (与后端 return_x64 一致); 没有图片或尺寸未变时什么都不做。
   *
   * @returns {boolean} 是否真的调整了尺寸 (供调用方决定要不要提示)
   */
  function resizeTo(w, h) {
    if (!state.image) return false;
    const dw = Math.max(64, Math.round(Number(w) || 0));
    const dh = Math.max(64, Math.round(Number(h) || 0));
    const oldW = bgCanvas.width;
    const oldH = bgCanvas.height;
    if (dw === oldW && dh === oldH) return false;

    // 尺寸变了: 拖拽中的选框/笔迹坐标不再成立, 一律作废 (笔迹断开, 从新画布上重新落笔)
    cancelShape();
    strokeTail = null;
    brushPreviewKey = "";

    /** 单层缩放: 先整体画进临时画布再改写尺寸 —— canvas 一改尺寸就被清空, 必须借临时画布中转 */
    const resizeLayer = (canvas, smooth) => {
      const tmp = document.createElement("canvas");
      tmp.width = dw;
      tmp.height = dh;
      const tc = tmp.getContext("2d");
      tc.imageSmoothingEnabled = smooth;
      tc.imageSmoothingQuality = "high";
      tc.drawImage(canvas, 0, 0, oldW, oldH, 0, 0, dw, dh);
      canvas.width = dw;
      canvas.height = dh;
      const cc = ctx(canvas);
      cc.imageSmoothingEnabled = smooth;
      cc.drawImage(tmp, 0, 0);
    };
    resizeLayer(bgCanvas, true);
    resizeLayer(maskCanvas, false);
    resizeLayer(doodleCanvas, false);
    // 合成画布是显示层: 尺寸跟上即可, 内容由 renderComposite 重画
    compositeCanvas.width = dw;
    compositeCanvas.height = dh;

    // 裁剪选框: 坐标随画布等比换算, 再按新画布尺寸重新合法化 (64 对齐 / 面积上限 / 边界)
    if (state.cropRect) {
      const r = state.cropRect;
      const kx = dw / oldW;
      const ky = dh / oldH;
      state.cropRect = normalizeCropRect(
        Math.round(r.x * kx), Math.round(r.y * ky),
        Math.round(r.w * kx), Math.round(r.h * ky),
      );
    }
    resetHistory();   // 撤销快照是旧尺寸的, 继续保留会画错位 (与 setupCanvases 换图同理)
    renderComposite();
    if (onChange) onChange();
    return true;
  }

  function getOutpaintSize() {
    const bw = bgCanvas.width || 0;
    const bh = bgCanvas.height || 0;
    if (!bw || !bh) return { w: 0, h: 0 };
    const op = state.outpaint;
    return { w: bw + op.left + op.right, h: bh + op.top + op.bottom };
  }

  function renderComposite() {
    const w = bgCanvas.width, h = bgCanvas.height;
    if (!w || !h) return;

    if (state.mode === "四向扩图") {
      const { top, bottom, left, right, seam } = state.outpaint;
      const fw = w + left + right;
      const fh = h + top + bottom;
      if (compositeCanvas.width !== fw || compositeCanvas.height !== fh) {
        compositeCanvas.width = fw;
        compositeCanvas.height = fh;
      }
      const c = ctx(compositeCanvas);
      c.clearRect(0, 0, fw, fh);

      // 棋盘格表示待 AI 补画的扩图区域
      const tile = Math.max(16, Math.round(Math.max(fw, fh) / 48));
      c.fillStyle = "#e5e7eb";
      c.fillRect(0, 0, fw, fh);
      c.fillStyle = "#d1d5db";
      for (let y = 0; y < fh; y += tile) {
        for (let x = ((Math.floor(y / tile) % 2) * tile); x < fw; x += tile * 2) {
          c.fillRect(x, y, tile, tile);
        }
      }
      // 淡粉半透明层突出显示待重绘外扩区
      c.fillStyle = "rgba(236, 72, 153, 0.14)";
      c.fillRect(0, 0, fw, fh);

      // 原图居中/按偏置贴在内部 (原图像素 100% 无损保留)
      c.drawImage(bgCanvas, left, top);

      // 原图边界虚线框
      const lw = Math.max(2, Math.round(Math.max(fw, fh) / 360));
      c.save();
      c.strokeStyle = "#ec4899";
      c.lineWidth = lw;
      c.setLineDash([lw * 4, lw * 3]);
      c.strokeRect(left + lw / 2, top + lw / 2, w - lw, h - lw);

      // 内侧接缝融合过渡带示意 (仅在有扩边的方向显示)
      if (seam > 0 && (top || bottom || left || right)) {
        c.fillStyle = "rgba(236, 72, 153, 0.18)";
        if (top > 0) c.fillRect(left, top, w, Math.min(seam, h));
        if (bottom > 0) c.fillRect(left, top + h - Math.min(seam, h), w, Math.min(seam, h));
        if (left > 0) c.fillRect(left, top, Math.min(seam, w), h);
        if (right > 0) c.fillRect(left + w - Math.min(seam, w), top, Math.min(seam, w), h);
      }

      // 在各扩边区域中央标出扩展像素数
      const fontSize = Math.max(16, Math.round(Math.max(fw, fh) / 34));
      c.font = `700 ${fontSize}px system-ui, sans-serif`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      const drawTag = (txt, cx, cy) => {
        const padX = Math.round(fontSize * 0.55);
        const bw2 = c.measureText(txt).width + padX * 2;
        const bh2 = Math.round(fontSize * 1.5);
        c.fillStyle = "rgba(236, 72, 153, 0.88)";
        c.beginPath();
        c.roundRect(cx - bw2 / 2, cy - bh2 / 2, bw2, bh2, bh2 / 2);
        c.fill();
        c.fillStyle = "#ffffff";
        c.fillText(txt, cx, cy);
      };
      if (top >= 48) drawTag(`⬆️ +${top}`, left + w / 2, top / 2);
      if (bottom >= 48) drawTag(`⬇️ +${bottom}`, left + w / 2, top + h + bottom / 2);
      if (left >= 48) drawTag(`⬅️ +${left}`, left / 2, top + h / 2);
      if (right >= 48) drawTag(`➡️ +${right}`, left + w + right / 2, top + h / 2);
      c.restore();
      return;
    }

    // 非扩图模式确保合成画布恢复原图尺寸
    if (compositeCanvas.width !== w || compositeCanvas.height !== h) {
      compositeCanvas.width = w;
      compositeCanvas.height = h;
    }
    ctx(compositeCanvas).clearRect(0, 0, w, h);
    ctx(compositeCanvas).drawImage(bgCanvas, 0, 0);
    if (state.mode === "涂鸦重绘") {
      ctx(compositeCanvas).drawImage(doodleCanvas, 0, 0);
    } else if (state.mode === "局部重绘") {
      // 蒙版预览: 画布与蒙版同尺寸, 直接叠加即可 —— 画出来的格子就是送进模型的蒙版 (所见即所得)。
      // 蒙版本身只含 8x8 网格上的实心方块, 所以不需要关插值, 也不会有半透明过渡像素。
      const c = ctx(compositeCanvas);
      c.globalAlpha = 0.45;
      c.drawImage(maskCanvas, 0, 0);
      c.globalAlpha = 1;
    }
    // 裁剪重绘: 在最上层画"生成块 (外框自动外扩) + 外框 + 内缩 a 的内框"的闭环选框
    if (isCropActive()) drawCropOverlay();
  }

  // 说明: 这里刻意**不画** 8x8 网格线。
  // 网格线会让整张图看起来蒙了一层密密麻麻的格子 (尤其在全屏放大时), 而它对实际绘制没有帮助 ——
  // 画笔吸附到网格这件事由悬停预览的形状直接表达 (预览本身就是网格对齐的轮廓)。

  // 画布的显示尺寸一变 (进/出全屏编辑、拖侧边栏、改窗口大小), 之前画进位图的手柄半径就过期了:
  // 它是按"屏幕上恒定 10px ÷ 当时的缩放"换算出来的, 缩放变了它就不再是 10px ——
  // 进全屏会突然变大、在全屏里框的选框退出后又变得很小, 而且手柄的命中区 (按实时缩放算)
  // 也会和画出来的圆对不上。显示尺寸一变就重画一次, 两边始终一致。
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (!state.image || !compositeCanvas.isConnected || compositeCanvas.clientWidth <= 0) return;
      renderComposite();
    }).observe(compositeCanvas);
  }

  // ---- 裁剪重绘: 选框几何 (纯函数在 cropRect.js, 这里绑定当前内缩 a 与画布尺寸) ----

  /**
   * 是否是"重绘"模式 (局部重绘 / 涂鸦重绘)。
   *
   * 两种模式共用同一套规则: 8x8 网格化画笔、笔刷形状、选区工具、裁剪重绘与自动扩展,
   * 唯一的区别是 —— 涂鸦层用用户选择的颜色绘制, 且送进模型的底图是合成图 (底图 + 涂鸦)。
   */
  function isPaintMode(mode) {
    const m = mode === undefined ? state.mode : mode;
    return m === "局部重绘" || m === "涂鸦重绘";
  }

  /**
   * 裁剪重绘是否生效: 开关打开且处于重绘模式 (局部重绘 / 涂鸦重绘; 图生图不适用)。
   *
   * 涂鸦重绘与局部重绘共用同一套自动扩展规则 —— 涂鸦只是"带颜色的遮罩",
   * 所以两者都可以框选区域并自动扩展生成块。
   */
  function isCropActive() {
    return state.cropMode && isPaintMode();
  }

  /** 当前内缩 a 对应的内侧框 (外框四边各向内缩 a 像素) */
  const innerCropRect = (r) => innerRect(r, state.cropInset);

  /** 内侧框尺寸文案: 图像装不下整圈时内框会算出负数, 界面上一律按 0 报 */
  const innerSizeText = (inner) => `${Math.max(0, inner.w)} × ${Math.max(0, inner.h)}`;

  /** 外侧选框合法化 (64 对齐 = 裁剪块即生成分辨率 / 只限面积 1024×1024, 单边不限 / 内框不设最小区域) */
  const normalizeCropRect = (x, y, w, h) =>
    normalizeCrop({ x, y, w, h }, { inset: state.cropInset, imageW: bgCanvas.width, imageH: bgCanvas.height });

  /** 生成块: 外框自动向外扩出来的裁剪范围 (尺寸 = 送进模型的生成分辨率), 与后端同一套算法 */
  const expandedCropRect = (r) => expandCropRect(r, { imageW: bgCanvas.width, imageH: bgCanvas.height });

  /** 画布显示缩放 (屏幕 CSS 像素 / 图像像素): 手柄半径按它换算, 屏幕上大小恒定 */
  function canvasScale() {
    // 取布局宽度 (clientWidth) 而不是 getBoundingClientRect().width: 后者会把祖先的 CSS
    // transform 也算进去 (全屏遮罩的 pop-in 动画是 scale(0.98)), 会让刚进全屏那一帧算错半径。
    const w = compositeCanvas.clientWidth || compositeCanvas.getBoundingClientRect().width;
    const base = w > 0 && compositeCanvas.width > 0 ? w / compositeCanvas.width : 1;
    // 再乘上当前滚轮缩放倍数 (view.scale), 让手柄半径/命中区与缩放后的显示保持一致
    return base * (view.scale || 1);
  }

  /** 应用滚轮缩放视图: 画布套一层 CSS transform, 缩放后重画手柄 (半径已含 view.scale) */
  function applyView() {
    compositeCanvas.style.transformOrigin = '0 0';
    compositeCanvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    if (state.image) {
      renderComposite();
    }
  }

  /** 选框几何的统一上下文 (当前内缩 a + 画布尺寸) */
  const cropCtx = () => ({ inset: state.cropInset, imageW: bgCanvas.width, imageH: bgCanvas.height });

  /** 拖拽中的鼠标位置 -> 合法化后的外框 (反向拖拽时取左上角为起点) */
  const rectFromDrag = (d) => cropRectFromDrag(d.sx, d.sy, d.cx, d.cy, cropCtx());

  /** 拖右下角手柄 -> 合法化后的外框 (左上角锚定在 d.sx/d.sy; 指针越过锚点只收到最小尺寸, 不翻转) */
  const rectFromHandleDrag = (d) => cropRectFromAnchor({ x: d.sx, y: d.sy }, d.cx, d.cy, cropCtx());

  /** 拖选框内部 -> 平移整个外框 (尺寸与内缩都不变, 只跟着指针的位移走; 越界贴边) */
  const rectFromMoveDrag = (d) => cropRectFromMove(d.orig, d.cx - d.sx, d.cy - d.sy, cropCtx());

  /**
   * 已有的选框能否被直接拖动编辑 (平移 / 拖手柄缩放): 必须处于「▣ 裁剪」工具。
   * 画笔/橡皮下刻意不接管指针 —— 选框内部正是要涂抹的区域, 一旦在涂画时误触
   * 就会挪动选框并丢弃内侧框外的笔迹, 代价太大。
   */
  function canEditCropRect() {
    return isCropActive() && state.tool === "crop" && !!state.cropRect;
  }

  /** 右下角手柄是否可用: 与平移同一前提, 只是命中区域不同 */
  const canDragHandle = canEditCropRect;

  /** 指针 (图像坐标) 是否压在右下角调整手柄上; 触控设备自动放大命中半径 */
  function isOnCropHandle(x, y, isTouch = false) {
    // 外框伸出图片外时圆心会被钳到画布角上, 命中区必须用同一个圆心 (见 cropHandleCenter)
    const hitR = (isTouch || isCoarsePointer()) ? 24 : undefined;
    return canDragHandle() && hitCropHandle(state.cropRect, x, y, canvasScale(), { w: bgCanvas.width, h: bgCanvas.height }, hitR);
  }

  /**
   * 给各层框各画一枚尺寸标签 (胶囊底 + 彩色文字), 一个框只标自己的分辨率。
   *
   * 两条硬要求:
   *   1) 标签**不能落进内框边线以内** —— 那是画笔要涂的区域, 盖住就看不见画了什么;
   *   2) 各枚标签**互不遮挡**。
   *
   * 做法: 三个框是层层相套的, 所以"落在自己框之外"就等于"落在内框之外"。内框那枚先选, 外层后选,
   * 每枚依次尝试:
   *   1) 自己上边线之外 (首选) / 下边线之外 —— 先按原样, 原位放不下再按"夹进画布"补一次;
   *   2) 还不行就在同一行里横向挪开 (几枚标签挨着排开);
   *   3) 整行都没位置才退到左右两条侧带, 沿带子上下让;
   *   4) 最后才允许压住别的标签 —— 但**永远不许压进内框**。
   *
   * 第 1 步里"夹取版本必须在同一个方向上先补一次"是关键: 选框右侧贴住图片右缘时, 标签右缘正好
   * 等于画布宽度, 只差那 2px 留白 —— 若就此判这个位置不合格, 标签会一路掉到第 3 步去, 看起来
   * 就是"右侧贴边时标签莫名跑到左边竖直居中"。
   *
   * 字号必须让胶囊高度 + 间距 + 留白塞得进最窄的一条环带 (内缩 a 最小 32px), 所以夹在 11~16:
   * a=32 时胶囊 26px, 26 + 2 + 2 = 30 <= 32, 正好一圈放得下。
   *
   * @param {CanvasRenderingContext2D} c
   * @param {Array<{text:string, rect:{x:number,y:number,w:number,h:number}, color:string}>} frames
   *        由内到外排列 (内框 → 外框 → 生成块)
   * @param {number} W 画布宽
   * @param {number} H 画布高
   * @param {{x:number,y:number,w:number,h:number}} [innerBox] 内框 (画笔区域); 给了就谁都不许压进去
   */
  function drawFrameLabels(c, frames, W, H, innerBox) {
    if (!frames || !frames.length) return;
    const scale = Math.max(0.05, canvasScale() || 1);
    const fs = Math.max(11, Math.min(16, Math.round(13 / scale)));
    const GAP = 2;   // 标签与框线、标签与标签之间的距离
    const M = 2;     // 距画布边缘的最小留白

    c.save();
    c.font = `700 ${fs}px system-ui, "Segoe UI", sans-serif`;
    c.textAlign = "right";
    c.textBaseline = "middle";
    const bh = Math.round(fs * 1.6);
    const padX = fs * 0.55;

    const clampX = (x, bw) => Math.min(Math.max(x, M), Math.max(M, W - bw - M));
    const clampY = (y) => Math.min(Math.max(y, M), Math.max(M, H - bh - M));
    const fits = (b) => b.x >= M && b.y >= M && b.x + b.w <= W - M && b.y + b.h <= H - M;
    const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const clearOfInner = (b) => !innerBox
      || b.x + b.w <= innerBox.x || b.x >= innerBox.x + innerBox.w
      || b.y + b.h <= innerBox.y || b.y >= innerBox.y + innerBox.h;

    const placed = [];
    for (const f of frames) {
      const bw = c.measureText(f.text).width + padX * 2;
      const r = f.rect;
      const xr = r.x + r.w - bw;   // 与框右上角对齐
      // 上下两条边线之外优先 (最自然, 也最不容易互相挤); 左右两条边线之外只在环带够宽时才有位置
      const slots = [
        { x: xr, y: r.y - GAP - bh },
        { x: xr, y: r.y + r.h + GAP },
        { x: r.x - GAP - bw, y: r.y },
        { x: r.x + r.w + GAP, y: r.y },
      ];
      const mk = (x, y) => ({ x: clampX(x, bw), y: clampY(y), w: bw, h: bh });
      const free = (b) => clearOfInner(b) && !placed.some((p) => hits(p, b));

      let box = null;
      // 1) 先试上下两条边线之外: 原位放得下就用原位, 原位放不下而夹取确实挪动了它, 再用夹取版本。
      //    夹取版本必须在同一个方向上先补一次 —— 否则选框右侧贴住图片右缘时 (标签右缘正好 = 画布
      //    宽度, 只差那 2px 留白), 这个最该用的位置会被判不合格, 标签一路掉到左右两侧变成"左侧居中"。
      for (const k of [slots[0], slots[1]]) {
        const exact = { x: k.x, y: k.y, w: bw, h: bh };
        if (fits(exact)) {
          if (free(exact)) { box = exact; break; }
          continue;   // 放得下时夹取版本与它完全相同, 不必再试
        }
        const cl = mk(k.x, k.y);
        if ((cl.x !== exact.x || cl.y !== exact.y) && free(cl)) { box = cl; break; }
      }
      // 2) 这一行被占住了就沿着同一行横向挪开 (几枚标签挨着排开), 而不是立刻跳到左右两侧去
      if (!box) {
        for (const k of [slots[0], slots[1]]) {
          const y = clampY(k.y);
          for (const dir of [-1, 1]) {
            for (let n = 1; n <= 6; n++) {
              const x = xr + dir * n * (bw + GAP);
              if (x < M || x + bw > W - M) break;
              const b = { x, y, w: bw, h: bh };
              if (free(b)) { box = b; break; }
            }
            if (box) break;
          }
          if (box) break;
        }
      }
      // 3) 上下整行都没有位置 (内框几乎盖满画布) 时, 退到左右两条侧带, 沿带子依次往下/往上让
      if (!box) {
        for (const k of [slots[2], slots[3]]) {
          const x = clampX(k.x, bw);
          const y0 = clampY(k.y);
          for (const step of [1, -1]) {
            for (let y = step > 0 ? y0 : y0 - (bh + GAP); y >= M && y <= H - M - bh; y += step * (bh + GAP)) {
              const b = { x, y, w: bw, h: bh };
              if (free(b)) { box = b; break; }
            }
            if (box) break;
          }
          if (box) break;
        }
      }
      // 4) 兜底: 宁可压住别的标签, 也绝不压进内框; 连内框都避不开 (画布小到内框盖满) 时才照画
      if (!box) {
        for (const k of slots) {
          const b = mk(k.x, k.y);
          if (clearOfInner(b)) { box = b; break; }
        }
      }
      if (!box) box = mk(xr, r.y - GAP - bh);
      placed.push(box);

      c.beginPath();
      if (typeof c.roundRect === "function") c.roundRect(box.x, box.y, bw, bh, bh / 2);
      else c.rect(box.x, box.y, bw, bh);
      c.fillStyle = "rgba(0, 0, 0, 0.72)";
      c.fill();
      c.fillStyle = f.color;
      c.fillText(f.text, box.x + bw - padX, box.y + bh / 2);
    }
    c.restore();
  }

  /** 裁剪重绘选框: 生成块之外压暗, 生成块↔外框的自动扩展带 + 外框↔内框的内缩环带都标为"仅作重绘上下文", 内框虚线为画笔范围 */
  function drawCropOverlay() {
    const d = cropDrag;
    const rect = (d && d.rect) || state.cropRect;
    if (!rect) return;
    const inner = innerCropRect(rect);
    // 内框允许退化到 0×0 (a=32 时的最小外框 64×64): 那时整个外框都是"只作重绘上下文"的环带。
    // 外框压暗 / 实线 / 手柄必须照画 —— 否则缩到最小值就整个看不见, 连手柄都没了、再想拖大都点不到。
    const hasInner = inner.w > 0 && inner.h > 0;
    const c = ctx(compositeCanvas);
    const W = compositeCanvas.width, H = compositeCanvas.height;
    const lw = Math.max(1, W / 500);
    // 生成块 = 外框 + 自动向外扩出来的一圈 (后端真正拿去裁剪的范围, 尺寸就是生成分辨率)。
    // 扩出来那圈只是给模型的上下文 —— 蒙版上是黑的, 不重绘; 这里用淡绿标出来, 让用户看得见
    // "送进模型的其实是这么大一块", 而不是以为自己框的那块变大了。
    const grown = expandedCropRect(rect);
    const grew = grown.x !== rect.x || grown.y !== rect.y || grown.w !== rect.w || grown.h !== rect.h;
    c.save();
    // 生成块之外: 根本没被裁进生成图, 压得最暗
    c.fillStyle = "rgba(0, 0, 0, 0.45)";
    c.beginPath();
    c.rect(0, 0, W, H);
    c.rect(grown.x, grown.y, grown.w, grown.h);
    c.fill("evenodd");
    // 生成块 ↔ 外框: 自动扩展出来的上下文 (裁得进生成图, 但蒙版是黑的 —— 不会被重绘)
    if (grew) {
      c.fillStyle = "rgba(120, 255, 170, 0.16)";
      c.beginPath();
      c.rect(grown.x, grown.y, grown.w, grown.h);
      c.rect(rect.x, rect.y, rect.w, rect.h);
      c.fill("evenodd");
    }
    // 外框 ↔ 内框: 蓝色的闭环带 (会被裁进重绘图片, 但画笔涂不到); 内框为空时整块都是环带
    c.fillStyle = "rgba(96, 200, 255, 0.18)";
    c.beginPath();
    c.rect(rect.x, rect.y, rect.w, rect.h);
    if (hasInner) c.rect(inner.x, inner.y, inner.w, inner.h);
    c.fill("evenodd");
    // 生成块虚线 (淡绿) 排在外框之前画: 扩展不越过图片, 所以这四条边通常都落在画布里; 外框本来就
    // 伸到图片外的那几条边扩不动、生成块与它重合, 交给下面的琥珀色截断标记, 这里跳过不画。
    if (grew) {
      const gvis = cropVisibleRect(grown, { w: W, h: H });
      c.lineWidth = lw * 1.4;
      c.strokeStyle = "rgba(120, 255, 170, 0.95)";
      c.setLineDash([lw * 3, lw * 3]);
      c.beginPath();
      if (!gvis.cutTop) { c.moveTo(gvis.x, grown.y); c.lineTo(gvis.x + gvis.w, grown.y); }
      if (!gvis.cutBottom) { c.moveTo(gvis.x, grown.y + grown.h); c.lineTo(gvis.x + gvis.w, grown.y + grown.h); }
      if (!gvis.cutLeft) { c.moveTo(grown.x, gvis.y); c.lineTo(grown.x, gvis.y + gvis.h); }
      if (!gvis.cutRight) { c.moveTo(grown.x + grown.w, gvis.y); c.lineTo(grown.x + grown.w, gvis.y + gvis.h); }
      c.stroke();
      c.setLineDash([]);
    }
    // 外框实线 (+ 内框虚线; 内框为空就没有内侧框可画)。
    // 画布尺寸 = 图片尺寸, 所以外框伸到图片外的那一段没有地方画: 直接 strokeRect 的话, 伸出去的
    // 那几条边整个落在画布之外 —— 界面上看起来就是"外框不见了"(往左/上伸出时左边和上边全在画布外)。
    // 拆成两笔: 落在画布里的边照原坐标画白色实线; 被图片边界截断的边用琥珀色虚线标在画布边缘上。
    const vis = cropVisibleRect(rect, { w: W, h: H });
    c.lineWidth = lw * 1.8;
    c.strokeStyle = "rgba(255, 255, 255, 0.95)";
    c.beginPath();
    if (!vis.cutTop) { c.moveTo(vis.x, rect.y); c.lineTo(vis.x + vis.w, rect.y); }
    if (!vis.cutBottom) { c.moveTo(vis.x, rect.y + rect.h); c.lineTo(vis.x + vis.w, rect.y + rect.h); }
    if (!vis.cutLeft) { c.moveTo(rect.x, vis.y); c.lineTo(rect.x, vis.y + vis.h); }
    if (!vis.cutRight) { c.moveTo(rect.x + rect.w, vis.y); c.lineTo(rect.x + rect.w, vis.y + vis.h); }
    c.stroke();
    if (vis.cutLeft || vis.cutTop || vis.cutRight || vis.cutBottom) {
      c.strokeStyle = "rgba(255, 196, 92, 0.95)";   // 琥珀: 与白色实线 (r-b=0) 和蓝色环带 (b>r) 都分得开
      c.setLineDash([lw * 4, lw * 3]);
      c.beginPath();
      if (vis.cutLeft) { c.moveTo(0, vis.y); c.lineTo(0, vis.y + vis.h); }
      if (vis.cutRight) { c.moveTo(W, vis.y); c.lineTo(W, vis.y + vis.h); }
      if (vis.cutTop) { c.moveTo(vis.x, 0); c.lineTo(vis.x + vis.w, 0); }
      if (vis.cutBottom) { c.moveTo(vis.x, H); c.lineTo(vis.x + vis.w, H); }
      c.stroke();
      c.setLineDash([]);
    }
    if (hasInner) {
      c.lineWidth = lw * 1.4;
      c.strokeStyle = "rgba(96, 200, 255, 0.95)";
      c.setLineDash([lw * 5, lw * 4]);
      c.strokeRect(inner.x, inner.y, inner.w, inner.h);
      c.setLineDash([]);   // 手柄的描边不能是虚线
    }
    // 三个框各自的分辨率都标在自己框外 (见 drawFrameLabels): 生成块 (绿) / 外框 (白) / 内框 (蓝)。
    // 由内到外传进去, 内框那枚先占好位置, 外侧两枚再依次找空位; 并把内框作为硬约束传下去,
    // 保证任何一枚标签都不会压到画笔区域上。
    const labels = [];
    if (hasInner) labels.push({ text: `内框 ${inner.w}×${inner.h}`, rect: inner, color: "rgba(170, 225, 255, 0.98)" });
    labels.push({ text: `外框 ${rect.w}×${rect.h}`, rect, color: "rgba(255, 255, 255, 0.98)" });
    if (grew) labels.push({ text: `生成 ${grown.w}×${grown.h}`, rect: grown, color: "rgba(150, 255, 190, 0.98)" });
    drawFrameLabels(c, labels, W, H, hasInner ? inner : null);
    // 右下角调整手柄 (拖它 = 固定左上角改宽高): 半径按缩放换算, 屏幕上始终同样大小
    if (state.tool === "crop") {
      const hc = cropHandleCenter(rect, { w: W, h: H });
      const hr = cropHandleRadius(canvasScale());
      c.beginPath();
      c.arc(hc.x, hc.y, hr, 0, Math.PI * 2);
      c.fillStyle = "rgba(96, 200, 255, 0.95)";
      c.fill();
      c.lineWidth = lw * 1.6;
      c.strokeStyle = "rgba(255, 255, 255, 0.95)";
      c.stroke();
    }
    c.restore();
  }

  // 说明: 这里没有"自由描线"的辅助函数了 —— 局部重绘与涂鸦重绘都走 paintStroke 的
  // 网格填充 (逐格 fillRect), 所以不需要 lineWidth / lineCap 那一套描线参数。
  // 画笔大小、笔刷形状 (圆/方) 的统一换算都在 maskGrid.js 的 brushCells 里。

  // ---- 裁剪重绘: 画笔/橡皮只能在内侧框内使用 ----
  // 网格填充路径下不再用 canvas 的 clip 状态 (填充时会逐格判定), 只保留"当前生效的内框"查询。

  /** 当前生效的内框 (裁剪重绘启用时), 否则 null —— 蒙版格子是否允许落笔由它判定 */
  function activeInnerRect() {
    return isCropActive() && state.cropRect ? innerCropRect(state.cropRect) : null;
  }

  /** 某个 8x8 格子是否落在允许绘制的范围内 (裁剪重绘时限定在内框里) */
  function cellAllowed(x, y) {
    const inner = activeInnerRect();
    if (!inner) return true;
    // 格子必须完整落在内框内 (格子的四条边都不能越界)
    return x >= inner.x && y >= inner.y && x + MASK_CELL <= inner.x + inner.w && y + MASK_CELL <= inner.y + inner.h;
  }

  /**
   * 允许绘制的格范围 (闭区间) —— 落笔的 cellAllowed 与预览的封边判定共用它。
   * 预览要用它来判断"某格是不是被画布/内框裁掉了": 被裁掉的那一侧不该封边,
   * 否则预览会在图片边缘画出实际并不存在的轮廓线。
   */
  function maskClipRange() {
    const inner = activeInnerRect();
    if (inner) {
      return {
        c0: Math.ceil(inner.x / MASK_CELL),
        r0: Math.ceil(inner.y / MASK_CELL),
        c1: Math.floor((inner.x + inner.w) / MASK_CELL) - 1,
        r1: Math.floor((inner.y + inner.h) / MASK_CELL) - 1,
      };
    }
    return {
      c0: 0,
      r0: 0,
      c1: Math.floor(compositeCanvas.width / MASK_CELL) - 1,
      r1: Math.floor(compositeCanvas.height / MASK_CELL) - 1,
    };
  }

  /**
   * 把一组格子按"涂上 / 擦除"写入当前绘制层 (遮罩层或涂鸦层)。整格填满, 不留半透明。
   *
   * 先 destination-out 清一遍再画: 同一格被重复涂抹时结果仍然一致 (幂等),
   * 不会因为反复叠加而出现深浅不一。
   *
   * 颜色: 涂鸦层用用户选择的颜色 (是给用户看的引导内容); 遮罩层固定灰色 —— 语义只看 alpha,
   * 后端会把 alpha != 0 的格子涂白、其余涂黑。
   */
  function fillCells(cells, erase = false) {
    if (!cells || !cells.length) return;
    const layer = activeLayer();
    const c = ctx(layer);
    c.save();
    // 1) 先把这些格子清干净 (幂等的前提)
    c.globalCompositeOperation = "destination-out";
    for (const cell of cells) {
      const x = cell.c * MASK_CELL, y = cell.r * MASK_CELL;
      if (!cellAllowed(x, y)) continue;
      c.fillRect(x, y, MASK_CELL, MASK_CELL);
    }
    if (!erase) {
      // 2) 再整格画回去
      c.globalCompositeOperation = "source-over";
      c.fillStyle = state.mode === "涂鸦重绘" ? state.brushColor : "#808080";
      for (const cell of cells) {
        const x = cell.c * MASK_CELL, y = cell.r * MASK_CELL;
        if (!cellAllowed(x, y)) continue;
        c.fillRect(x, y, MASK_CELL, MASK_CELL);
      }
    }
    c.restore();
  }

  /**
   * 一次笔迹覆盖的格子集合 (形状已按 state.squareBrush 应用)。
   * 仅供需要"格子列表"而非"直接落笔"的调用方使用。
   */
  /** 绘制层: 涂鸦重绘/局部重绘共用一套网格化绘制; 只有涂鸦层额外用用户选的颜色 */
  function activeLayer() {
    return state.mode === "涂鸦重绘" ? doodleCanvas : maskCanvas;
  }

  /** 当前生效的笔刷形状 (Square Brush 勾选 = 方, 否则是圆) */
  const brushShape = () => (state.squareBrush ? BRUSH_SQUARE : BRUSH_ROUND);

  function cellsForStroke(x0, y0, x1, y1) {
    const layer = activeLayer();
    return strokeCellSet(
      x0, y0, x1, y1,
      state.brushSize, layer.width, layer.height,
      brushShape(),
    );
  }

  /**
   * 在绘制层上落一次笔 (起点 -> 终点)。
   *
   * 用 strokeCellSet 拿到**已按笔刷形状筛选**的格子 (圆会切掉四角, 方铺满),
   * 逐格填充 —— 这是笔刷形状真正生效的地方。涂鸦层与遮罩层走同一条路径,
   * 区别只在于涂鸦层用用户选择的颜色、遮罩层固定用灰色 (语义只看 alpha)。
   */
  function paintStroke(x0, y0, x1, y1) {
    const cells = cellsForStroke(x0, y0, x1, y1);
    fillCells(cells, state.tool === "eraser");
  }

  /**
   * 客户区坐标 -> 图像坐标 / 屏幕缩放。
   *
   * 不直接用 getBoundingClientRect 当基准: canvasWrap 是 overflow:hidden, 画布被滚轮缩放
   * (CSS transform) 移出可视区时 rect 会被裁到 wrap 边缘, 拿它算会得到错的偏移 —— 这正是
   * "滚轮缩放后画笔预览漂移" 的根因 (绘制不受影响, 因为 getPos 早先就该用同一套正确基准)。
   *
   * 统一用: 包含块原点 + 画布布局位置(offsetLeft/Top) + transform 平移(view.x/y)。
   * 画布的 transform-origin 是 0 0, 所以可见左上角 = 布局位置 + translate。
   */
  function canvasFrame() {
    const wrapRect = canvasWrap.getBoundingClientRect();
    const boxLeft = wrapRect.left + canvasWrap.clientLeft;   // 包含块原点的屏幕 X (rect 含边框)
    const boxTop = wrapRect.top + canvasWrap.clientTop;
    const originLeft = boxLeft + compositeCanvas.offsetLeft + view.x;   // 画布可见左上角 (屏幕)
    const originTop = boxTop + compositeCanvas.offsetTop + view.y;
    // 屏幕缩放 = 布局缩放 × 视图缩放; 不用 rect.width (会被裁切, 不可靠)
    const layoutScale = compositeCanvas.clientWidth > 0
      ? compositeCanvas.clientWidth / compositeCanvas.width
      : 1;
    const scale = layoutScale * (view.scale || 1);
    return { originLeft, originTop, boxLeft, boxTop, scale };
  }

  function getPos(e) {
    const f = canvasFrame();
    return {
      x: (e.clientX - f.originLeft) / f.scale,
      y: (e.clientY - f.originTop) / f.scale,
    };
  }

  // ---- 多指触控缩放 / 平移状态 ----
  const activePointers = new Map(); // pointerId -> { x, y }
  let activeDrawPointerId = null;
  let lastDrawStartMs = 0;
  let lastDrawPushedHistory = false;
  let panMode = false;
  let singlePan = null; // { pointerId, sx, sy, vx, vy }
  let pinchState = null; // { dist, midX, midY, scale, x, y, canvasL, canvasT }

  function beginPinchFromPointers() {
    const pts = [...activePointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const r = compositeCanvas.getBoundingClientRect();
    pinchState = {
      dist,
      midX,
      midY,
      scale: view.scale,
      x: view.x,
      y: view.y,
      canvasL: r.left - view.x,
      canvasT: r.top - view.y,
    };
  }

  function startStroke(e) {
    if (!state.image) return;
    e.preventDefault();
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { compositeCanvas.setPointerCapture(e.pointerId); } catch {}

    // 第二根手指落下: 立即切换为双指缩放/平移; 若第一指刚落笔 (<260ms) 误画了单点则自动撤销
    if (activePointers.size >= 2) {
      if (shapeDrag || cropDrag) cancelShape();
      if (state.drawing && lastDrawPushedHistory && (Date.now() - lastDrawStartMs < 260)) {
        state.drawing = false;
        strokeTail = null;
        lastDrawPushedHistory = false;
        undoHistory();
      } else {
        state.drawing = false;
        strokeTail = null;
      }
      activeDrawPointerId = null;
      singlePan = null;
      hideBrushCursor();
      beginPinchFromPointers();
      return;
    }

    // 单指平移模式 (移动端便捷平移放大后的画布)
    if (panMode) {
      singlePan = { pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
      return;
    }

    const isTouch = e.pointerType === "touch";
    state.drawing = true;
    activeDrawPointerId = e.pointerId;
    lastDrawStartMs = Date.now();
    lastDrawPushedHistory = false;
    const { x, y } = getPos(e);
    // 裁剪重绘: 压在外框右下角的手柄上 -> 调整已有选框 (左上角固定), 而不是重新框一个
    if (isOnCropHandle(x, y, isTouch)) {
      const r = state.cropRect;
      cropDrag = { kind: "handle", sx: r.x, sy: r.y, cx: x, cy: y, mx: e.clientX, my: e.clientY, isTouch, rect: { ...r } };
      updateShapeSizeLabel();
      renderComposite();
      return;
    }
    // 裁剪重绘: 压在已有选框内部 -> 整体平移 (尺寸不变, 只挪位置); 手柄先判, 命中区在右下角重合
    if (canEditCropRect() && hitCropRect(state.cropRect, x, y)) {
      const r = state.cropRect;
      cropDrag = {
        kind: "move", sx: x, sy: y, cx: x, cy: y, mx: e.clientX, my: e.clientY, isTouch,
        orig: { ...r }, rect: { ...r },
      };
      updateShapeSizeLabel();
      renderComposite();
      return;
    }
    // 裁剪框选: 在框外拖出"外框 + 内缩 a 的内框"的闭环选框, 松开时提交 (全局只能有一个外框)
    if (state.tool === "crop" && isCropActive()) {
      cropDrag = {
        kind: "new", sx: x, sy: y, cx: x, cy: y, mx: e.clientX, my: e.clientY, isTouch,
        rect: normalizeCropRect(x, y, 0, 0),
      };
      updateShapeSizeLabel();
      renderComposite();
      return;
    }
    // 裁剪重绘: 画笔/橡皮只能在内侧框内使用, 还没框选就先提示 (否则会画到裁剪范围之外的蒙版上)
    if (isCropActive() && !state.cropRect && (state.tool === "brush" || state.tool === "eraser")) {
      state.drawing = false;
      activeDrawPointerId = null;
      toast("请先用「▣ 裁剪」框出重绘区域", "warning");
      return;
    }
    // 快速选区工具: 记下起点, 拖拽实时预览, 松开时提交填充
    if (state.tool === "rect" || state.tool === "ellipse" || state.tool === "lasso") {
      shapeDrag = { tool: state.tool, sx: x, sy: y, cx: x, cy: y, points: [{ x, y }], mx: e.clientX, my: e.clientY, isTouch };
      renderComposite();
      drawShapePreview();
      return;
    }
    const layer = activeLayer();
    pushHistory([layer]);
    lastDrawPushedHistory = true;
    // 遮罩层与涂鸦层走同一条网格化路径: 落点吸附到 8x8 格子中心后整格填充。
    // tail 记录上一个落点, 拖动时用来连成连续笔迹。
    const p = snapToCellCenter(x, y);
    strokeTail = p;
    paintStroke(p.x, p.y, p.x, p.y);
    renderComposite();
  }

  function moveStroke(e) {
    if (!state.image) return;
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    // 双指捏合缩放 + 平移
    if (pinchState && activePointers.size >= 2) {
      e.preventDefault();
      const [a, b] = [...activePointers.values()];
      const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const newScale = Math.min(VIEW_MAX, Math.max(VIEW_MIN, pinchState.scale * (dist / pinchState.dist)));
      const ratio = newScale / pinchState.scale;
      const cx0 = pinchState.midX - pinchState.canvasL;
      const cy0 = pinchState.midY - pinchState.canvasT;
      view.scale = newScale;
      view.x = (midX - pinchState.canvasL) - (cx0 - pinchState.x) * ratio;
      view.y = (midY - pinchState.canvasT) - (cy0 - pinchState.y) * ratio;
      applyView();
      return;
    }
    // 单指平移模式
    if (singlePan && e.pointerId === singlePan.pointerId) {
      e.preventDefault();
      view.x = singlePan.vx + (e.clientX - singlePan.sx);
      view.y = singlePan.vy + (e.clientY - singlePan.sy);
      applyView();
      return;
    }
    if (!state.drawing || (activeDrawPointerId !== null && e.pointerId !== activeDrawPointerId)) return;
    e.preventDefault();
    const { x, y } = getPos(e);
    // 裁剪框选拖拽: 实时合法化外框并预览 (含尺寸标签); 拖右下角手柄时左上角固定不动
    if (cropDrag) {
      cropDrag.cx = x;
      cropDrag.cy = y;
      cropDrag.mx = e.clientX;
      cropDrag.my = e.clientY;
      cropDrag.rect = cropDrag.kind === "handle" ? rectFromHandleDrag(cropDrag)
        : cropDrag.kind === "move" ? rectFromMoveDrag(cropDrag) : rectFromDrag(cropDrag);
      renderComposite();
      updateShapeSizeLabel();
      return;
    }
    // 选区拖拽: 更新终点 / 套索顶点, 实时预览 + 尺寸标签
    if (shapeDrag) {
      shapeDrag.cx = clampX(x);
      shapeDrag.cy = clampY(y);
      shapeDrag.mx = e.clientX;
      shapeDrag.my = e.clientY;
      const lp = shapeDrag.points[shapeDrag.points.length - 1];
      if (shapeDrag.tool === "lasso" && (Math.abs(shapeDrag.cx - lp.x) > 2 || Math.abs(shapeDrag.cy - lp.y) > 2)) {
        shapeDrag.points.push({ x: shapeDrag.cx, y: shapeDrag.cy });
      }
      renderComposite();
      drawShapePreview();
      return;
    }
    // 遮罩层与涂鸦层统一: 从上一次落点连线到本次落点, 覆盖到的格子整格填充。
    const p = snapToCellCenter(x, y);
    if (!strokeTail) strokeTail = p;
    if (p.x !== strokeTail.x || p.y !== strokeTail.y) {
      paintStroke(strokeTail.x, strokeTail.y, p.x, p.y);
      strokeTail = p;
    }
    renderComposite();
  }

  function endStroke(e) {
    if (e && e.pointerId != null) {
      activePointers.delete(e.pointerId);
      if (singlePan && e.pointerId === singlePan.pointerId) singlePan = null;
      if (pinchState && activePointers.size < 2) pinchState = null;
      if (activeDrawPointerId !== null && e.pointerId !== activeDrawPointerId) return;
    } else {
      activePointers.clear();
      singlePan = null;
      pinchState = null;
    }
    activeDrawPointerId = null;
    lastDrawPushedHistory = false;
    if (cropDrag) { commitCrop(); return; }   // 裁剪框选: 松开时提交
    if (shapeDrag) { commitShape(); return; }   // 选区: 松开时提交
    strokeTail = null;
    state.drawing = false;
  }

  compositeCanvas.addEventListener("pointerdown", startStroke);
  compositeCanvas.addEventListener("pointermove", moveStroke);
  compositeCanvas.addEventListener("pointerup", endStroke);
  compositeCanvas.addEventListener("pointercancel", (e) => {
    activePointers.delete(e.pointerId);
    if (singlePan && e.pointerId === singlePan.pointerId) singlePan = null;
    if (pinchState && activePointers.size < 2) pinchState = null;
    if (shapeDrag || cropDrag) cancelShape();
    activeDrawPointerId = null;
    strokeTail = null;
    state.drawing = false;
    hideBrushCursor();
  });
  // 兜底: 指针捕获万一没生效 (setPointerCapture 抛错时只有 try/catch 吞掉), 松手又发生在画布外,
  // 拖拽就会卡在"进行中"; 窗口级再收一次 pointerup —— 画布上那次已经提交过的话 cropDrag 已是 null,
  // 这里什么也不做 (幂等)。
  window.addEventListener("pointerup", (e) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinchState = null;
    if (singlePan && e.pointerId === singlePan.pointerId) singlePan = null;
    if (cropDrag) endStroke(e);
  });
  // 指针移出画布: 鼠标离开时结束; 触控由 pointerup/pointercancel 托管 (不因边缘误断)
  compositeCanvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch" || cropDrag || pinchState || singlePan) return;
    endStroke(e);
  });

  // ---- 画笔/橡皮悬停区域提示 ----
  // 蒙版画笔的预览: 只画出"这一笔的轮廓" (不填充内部, 避免密密麻麻一片), 并**吸附到格心** ——
  // 指针在同一个格子内移动时预览纹丝不动, 直观表达"只在网格上落笔"。
  // 涂鸦层是自由绘制, 预览直接跟随指针。
  const brushCursor = el("div", { class: "brush-cursor" });
  const brushCursorCells = el("div", { class: "brush-cursor-cells" });
  brushCursor.append(brushCursorCells);
  let lastPointer = null;   // 最近一次悬停位置 (滑条调大小时原地刷新用)

  /**
   * 当前笔刷覆盖的格子偏移 (形状已应用)。
   * 直接复用 maskGrid 的 brushCells —— 预览与实际落笔必须是同一个函数, 否则"预览画的格子"和
   * "真正涂上的格子"会对不上。结果按 (大小, 形状) 缓存 (指针每动一次都会调用)。
   */
  let brushSpanCache = { key: "", cells: [] };
  function brushSpanCells() {
    const key = state.brushSize + "|" + state.squareBrush;
    if (key === brushSpanCache.key) return brushSpanCache.cells;
    const cells = brushCells(state.brushSize, state.squareBrush ? BRUSH_SQUARE : BRUSH_ROUND);
    brushSpanCache = { key, cells };
    return cells;
  }

  /**
   * 重建预览。只画**轮廓**: 每个格子在"与空格相邻的那几条边"上画一段线,
   * 内部相邻的边不画 —— 于是大笔刷也只有一圈边框, 不会出现密密麻麻的网格线。
   * 软圆的外圈用弱线区分。
   *
   * 格子集合直接来自 strokeCellSetDetailed —— 与落笔**同一个函数**, 所以预览的范围
   * (包括在画布边缘被裁掉的部分) 与真正涂上的区域逐格一致。
   *
   * @param {number} cellScreen 一格在屏幕上的边长
   * @param {Array<{c:number,r:number}>} cells 已夹取好的格子
   * @param {number} originC 容器左上角对应的格坐标
   * @param {number} originR 同上 (行)
   * @param {{c0:number,r0:number,c1:number,r1:number}} clip 画布/内框允许的格范围 (闭区间)
   */
  let brushPreviewKey = "";
  function rebuildBrushPreview(cellScreen, cells, originC, originR, clip) {
    // 缓存键必须包含"格子范围 + 容器基准 + 允许范围": 贴到画布/内框边缘时笔刷会被裁掉一部分,
    // 同样的笔刷大小/形状在不同位置画出的轮廓并不相同。只按大小/形状缓存的话,
    // 移动 (或进出裁剪重绘) 时轮廓不会重建 —— 预览会一直显示上一次的形状。
    const bc0 = cells.length ? Math.min(...cells.map((k) => k.c)) : 0;
    const br0 = cells.length ? Math.min(...cells.map((k) => k.r)) : 0;
    const bc1 = cells.length ? Math.max(...cells.map((k) => k.c)) : 0;
    const br1 = cells.length ? Math.max(...cells.map((k) => k.r)) : 0;
    const key = [cellScreen, state.brushSize, state.squareBrush, originC, originR,
                 bc0, br0, bc1, br1, clip.c0, clip.r0, clip.c1, clip.r1].join("|");
    if (key === brushPreviewKey) return;
    brushPreviewKey = key;
    clear(brushCursorCells);
    if (!cells.length) {
      brushCursorCells.style.width = "0px";
      brushCursorCells.style.height = "0px";
      return;
    }
    // 容器尺寸 = 实际画出的格范围 (贴边被裁时比 span 小)
    brushCursorCells.style.width = (bc1 - originC + 1) * cellScreen + "px";
    brushCursorCells.style.height = (br1 - originR + 1) * cellScreen + "px";

    const occupied = new Set(cells.map((c) => c.c + "," + c.r));
    // 允许范围之外的格一律视为"没有内容": 这样在范围边界处会正常封边 (开口),
    // 而范围外的格子本身已经被调用方过滤掉、不会被画出来 —— 两者配合才不会出现密集网格。
    const inRange = (c, r) => c >= clip.c0 && c <= clip.c1 && r >= clip.r0 && r <= clip.r1;
    const has = (c, r) => inRange(c, r) && occupied.has(c + "," + r);

    // 每个格子只补"外露"的边; 边用一个细条 div 画出来。
    const edge = (x, y, w, h) => {
      const e = el("div", { class: "brush-cursor-edge" });
      e.style.left = x + "px";
      e.style.top = y + "px";
      e.style.width = w + "px";
      e.style.height = h + "px";
      brushCursorCells.append(e);
    };
    const T = Math.max(1, Math.round(cellScreen / 8));   // 细线粗细 (随缩放略变, 最小 1px)
    for (const cell of cells) {
      const { c, r } = cell;
      const x = (c - originC) * cellScreen;
      const y = (r - originR) * cellScreen;
      if (!has(c, r - 1)) edge(x, y - T / 2, cellScreen, T);                    // 上
      if (!has(c, r + 1)) edge(x, y + cellScreen - T / 2, cellScreen, T);       // 下
      if (!has(c - 1, r)) edge(x - T / 2, y, T, cellScreen);                    // 左
      if (!has(c + 1, r)) edge(x + cellScreen - T / 2, y, T, cellScreen);       // 右
    }
  }

  /** 更新悬停预览 (仅画笔/橡皮; 选区/裁剪时隐藏) */
  function updateBrushCursor(clientX, clientY) {
    const brushLike = state.tool === "brush" || state.tool === "eraser";
    if (!state.image || state.mode === "图生图" || !brushLike) {
      brushCursor.style.display = "none";
      lastPointer = null;
      return;
    }
    // 与 getPos 共用 canvasFrame: 预览定位与"落笔换算"必须是同一套基准,
    // 否则缩放后两者会各偏各的 (预览漂移, 而实际绘制是对的)。
    const f = canvasFrame();
    const { boxLeft, boxTop, scale } = f;
    const bl = f.originLeft - boxLeft;    // 画布可见左上角 (相对包含块)
    const bt = f.originTop - boxTop;
    const cellScreen = Math.max(1, MASK_CELL * scale);   // 一个 8x8 格子在屏幕上的边长
    const imgX = (clientX - f.originLeft) / scale;
    const imgY = (clientY - f.originTop) / scale;
    brushCursor.classList.toggle("eraser", state.tool === "eraser");
    brushCursor.classList.toggle("square", state.squareBrush);
    brushCursor.classList.toggle("grid-mode", true);   // 遮罩层与涂鸦层都用网格轮廓预览

    {
      // 预览与落笔共用 strokeCellSetDetailed —— 同一套吸附/夹取规则,
      // 所以预览的范围 (含在画布边缘被裁掉的部分) 与真正涂上的格子逐格一致。遮罩层与涂鸦层一致。
      const layer = activeLayer();
      const detail = strokeCellSetDetailed(
        imgX, imgY, imgX, imgY,
        state.brushSize, layer.width, layer.height,
        brushShape(),
      );
      // 容器左上角 = 落点格 (anchor) 往左上退, 退到能容纳整个笔刷形状为止
      const { lo, span } = brushSpan(state.brushSize);
      // 先按"允许绘制的范围"(裁剪重绘下是内框, 否则是整张画布) 过滤掉越界的格子。
      //
      // 这一步是必须的: 落笔时 cellAllowed() 会跳过内框外的格子, 所以它们根本不会被涂上。
      // 如果预览仍然把它们画出来, 轮廓的"封边"判定 has() 又认为它们没有邻居 (因为不在范围内),
      // 就会给每个越界格子单独封 4 条边 —— 表现为内框边缘出现一片密密麻麻的网格。
      const clip = maskClipRange();
      const inClip = (k) => k.c >= clip.c0 && k.c <= clip.c1 && k.r >= clip.r0 && k.r <= clip.r1;
      const cells = detail.cells.filter(inClip);
      if (!cells.length) { brushCursor.style.display = "none"; lastPointer = null; return; }
      const minC = Math.min(...cells.map((k) => k.c));
      const minR = Math.min(...cells.map((k) => k.r));
      const maxC = Math.max(...cells.map((k) => k.c));
      const maxR = Math.max(...cells.map((k) => k.r));
      // 先把基准放到 minC/minR, 再确保容器右/下边界能包住 maxC/maxR (跨度不超过 span)
      const originC = Math.max(minC, Math.min(detail.anchorC + lo, maxC - span + 1));
      const originR = Math.max(minR, Math.min(detail.anchorR + lo, maxR - span + 1));
      rebuildBrushPreview(cellScreen, cells, originC, originR, clip);
      brushCursorCells.style.display = "block";
      brushCursor.style.width = "0px";
      brushCursor.style.height = "0px";
      brushCursor.style.left = (bl + originC * MASK_CELL * scale) + "px";
      brushCursor.style.top = (bt + originR * MASK_CELL * scale) + "px";
    }
    // clear(canvasWrap) 重建画布后元素被移除, 这里自动补回
    if (!canvasWrap.contains(brushCursor)) canvasWrap.append(brushCursor);
    brushCursor.style.display = "block";
    lastPointer = { x: clientX, y: clientY };
  }

  function hideBrushCursor() {
    brushCursor.style.display = "none";
    lastPointer = null;
  }

  /**
   * 选框上的光标提示: 右下角手柄 -> ↖↘ 缩放, 外框内部 -> move (可整体拖动), 其余 -> 十字。
   * 两种拖动都只在「▣ 裁剪」工具下生效, 那时画笔圈本来就是隐藏的, 这里只是保证一致。
   */
  function updateCropHandleCursor(e) {
    if (!canEditCropRect()) {
      compositeCanvas.style.cursor = "";
      return;
    }
    const { x, y } = getPos(e);
    const onHandle = isOnCropHandle(x, y);
    const inBox = !onHandle && hitCropRect(state.cropRect, x, y);
    compositeCanvas.style.cursor = onHandle ? "nwse-resize" : inBox ? "move" : "";
    if (onHandle || inBox) hideBrushCursor();
  }

  compositeCanvas.addEventListener("pointerenter", (e) => {
    if (e.pointerType === "touch") { hideBrushCursor(); return; }
    updateBrushCursor(e.clientX, e.clientY);
    updateCropHandleCursor(e);
  });
  compositeCanvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") { hideBrushCursor(); return; }
    updateBrushCursor(e.clientX, e.clientY);
    updateCropHandleCursor(e);
  });
  compositeCanvas.addEventListener("pointerleave", () => {
    hideBrushCursor();
    compositeCanvas.style.cursor = "";
  });

  // ---- 快速选区 (矩形 / 椭圆 / 套索): 拖拽实时预览, 松开时填充到蒙版或涂鸦层 ----
  let shapeDrag = null;   // { tool, sx, sy, cx, cy, points, mx, my }  画布坐标系 + 鼠标屏幕坐标
  let cropDrag = null;    // { kind:"new"|"handle", sx, sy, cx, cy, mx, my, rect }  裁剪重绘的外框拖拽状态
  let strokeTail = null;  // 蒙版笔画的上一个落点 (已吸附格心), 用来把拖动连成连续笔迹
  const shapeSizeLabel = el("div", { class: "shape-size-label" });

  const clampX = (x) => Math.max(0, Math.min(compositeCanvas.width, x));
  const clampY = (y) => Math.max(0, Math.min(compositeCanvas.height, y));

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return "255,255,255";
    const n = parseInt(m[1], 16);
    return ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255);
  }

  /** 射线法: 点是否在多边形内 (套索选区用) */
  function pointInPolygon(px, py, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y;
      const xj = pts[j].x, yj = pts[j].y;
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /** 构建选区路径 (rect / ellipse / lasso 多边形) */
  function shapePath(c, d) {
    c.beginPath();
    if (d.tool === "rect") {
      c.rect(Math.min(d.sx, d.cx), Math.min(d.sy, d.cy), Math.abs(d.cx - d.sx), Math.abs(d.cy - d.sy));
    } else if (d.tool === "ellipse") {
      c.ellipse((d.sx + d.cx) / 2, (d.sy + d.cy) / 2, Math.abs(d.cx - d.sx) / 2, Math.abs(d.cy - d.sy) / 2, 0, 0, Math.PI * 2);
    } else {
      c.moveTo(d.points[0].x, d.points[0].y);
      for (let i = 1; i < d.points.length; i++) c.lineTo(d.points[i].x, d.points[i].y);
      if (d.points.length > 2) c.closePath();
    }
  }

  /**
   * 拖拽中的形状预览 (只画在合成画布上, 不提交)。
   *
   * 遮罩层与涂鸦层都**必须把预览量化到 8x8 网格**: 否则用户看到的是一条平滑的椭圆/套索边界,
   * 松手后却变成一堆方格 —— 那就不叫所见即所得了。涂鸦层只是额外用用户选的颜色填充。
   */
  function drawShapePreview() {
    const d = shapeDrag;
    if (!d) return;
    const c = ctx(compositeCanvas);
    const cells = shapeCells(d);
    if (cells.length) {
      c.save();
      // 涂鸦层用用户颜色, 遮罩层固定灰色
      c.fillStyle = state.mode === "涂鸦重绘"
        ? `rgba(${hexToRgb(state.brushColor)},0.45)` : "rgba(128,128,128,0.45)";
      for (const { c: col, r } of cells) {
        const x = col * MASK_CELL, y = r * MASK_CELL;
        if (cellAllowed(x, y)) c.fillRect(x, y, MASK_CELL, MASK_CELL);
      }
      c.restore();
    }
    // 再补一圈虚线轮廓, 说明"松手后覆盖的就是这些格子"
    c.save();
    shapePath(c, d);
    c.lineWidth = Math.max(1, compositeCanvas.width / 500);
    c.strokeStyle = state.mode === "涂鸦重绘"
      ? `rgba(${hexToRgb(state.brushColor)}, 0.95)` : "rgba(128,128,128, 0.9)";
    c.setLineDash([MASK_CELL, MASK_CELL]);
    c.stroke();
    c.restore();
    updateShapeSizeLabel();
  }

  /** 实时尺寸标签: 跟随鼠标显示选区当前宽 x 高 (图像像素); 裁剪框选额外显示内框与生成块尺寸 */
  function updateShapeSizeLabel() {
    const d = cropDrag || shapeDrag;
    if (!d) return;
    if (cropDrag) {
      const r = cropDrag.rect;
      const inner = innerCropRect(r);
      const grown = expandedCropRect(r);
      shapeSizeLabel.textContent =
        `外框 ${r.w} × ${r.h} · 内框 ${innerSizeText(inner)} · 内缩 ${state.cropInset} · 生成 ${grown.w} × ${grown.h}`;
    } else {
      const w = Math.round(Math.abs(d.cx - d.sx));
      const h = Math.round(Math.abs(d.cy - d.sy));
      shapeSizeLabel.textContent = w + " × " + h;
    }
    // 与画笔预览同一套基准: 相对 canvasWrap 的**包含块原点** (getBoundingClientRect 含边框, 要减掉)
    const wrapRect = canvasWrap.getBoundingClientRect();
    const boxL = wrapRect.left + canvasWrap.clientLeft, boxT = wrapRect.top + canvasWrap.clientTop;
    const rawL = d.isTouch ? (d.mx - boxL - shapeSizeLabel.offsetWidth / 2) : (d.mx - boxL + 14);
    const rawT = d.isTouch ? (d.my - boxT - 44) : (d.my - boxT + 18);
    shapeSizeLabel.style.left = Math.max(6, Math.min(rawL, wrapRect.width - shapeSizeLabel.offsetWidth - 6)) + "px";
    shapeSizeLabel.style.top = Math.max(6, Math.min(rawT, wrapRect.height - 26)) + "px";
    if (!canvasWrap.contains(shapeSizeLabel)) canvasWrap.append(shapeSizeLabel);
    shapeSizeLabel.style.display = "block";
  }

  function hideShapeSizeLabel() { shapeSizeLabel.style.display = "none"; }

  /**
   * 松开: 把选区形状填充到当前绘制层。
   *
   * 遮罩层与涂鸦层都走网格化填充 —— 逐格判断该格是否落在选区内, 整格涂满,
   * 所以选区边界也被量化到 8x8 网格, 与画笔的落笔规则一致 (所见即所得的前提)。
   */
  function commitShape() {
    const d = shapeDrag;
    shapeDrag = null;
    state.drawing = false;
    hideShapeSizeLabel();
    if (!d) return;
    const layer = activeLayer();
    pushHistory([layer]);
    fillCells(shapeCells(d), false);
    renderComposite();
  }

  /**
   * 选区 -> 覆盖的格子集合。判定用"格心是否落在形状内 (矩形/椭圆)"或"格心是否在多边形内 (套索)",
   * 这样边界格子不会被整片吞掉, 形状的轮廓仍能看出来。
   */
  function shapeCells(d) {
    if (d.tool === "rect") {
      const x0 = Math.min(d.sx, d.cx), y0 = Math.min(d.sy, d.cy);
      const x1 = Math.max(d.sx, d.cx), y1 = Math.max(d.sy, d.cy);
      return collectCells(
        (c, r, x, y, mx, my) => mx >= x0 && mx <= x1 && my >= y0 && my <= y1,
        maskCanvas.width, maskCanvas.height,
      );
    }
    if (d.tool === "ellipse") {
      const cx0 = (d.sx + d.cx) / 2, cy0 = (d.sy + d.cy) / 2;
      const rx = Math.abs(d.cx - d.sx) / 2, ry = Math.abs(d.cy - d.sy) / 2;
      if (rx <= 0 || ry <= 0) return [];
      return collectCells(
        (c, r, x, y, mx, my) => ((mx - cx0) / rx) ** 2 + ((my - cy0) / ry) ** 2 <= 1,
        maskCanvas.width, maskCanvas.height,
      );
    }
    // 套索: 射线法判断格心是否在多边形内 (顶点不足 3 个时不成面)
    const pts = d.points || [];
    if (pts.length < 3) return [];
    return collectCells(
      (c, r, x, y, mx, my) => pointInPolygon(mx, my, pts),
      maskCanvas.width, maskCanvas.height,
    );
  }

  /** 取消当前选区/裁剪拖拽 (Esc) */
  function cancelShape() {
    if (cropDrag) {
      cropDrag = null;
      state.drawing = false;
      hideShapeSizeLabel();
      renderComposite();
      return;
    }
    if (!shapeDrag) return;
    shapeDrag = null;
    state.drawing = false;
    hideShapeSizeLabel();
    renderComposite();
  }

  /**
   * 裁剪重绘: 丢弃内侧框之外的蒙版内容 (画笔只允许在内侧框里用, 之前在全图模式下画的要裁掉)。
   * 蒙版与画布同尺寸, 直接用 clearRect 清掉四块边带即可 —— 比 getImageData 搬移更快,
   * 而且天然保持"整格"语义 (内框坐标本身就是 8 的倍数)。
   */
  function clipMaskToInner() {
    const r = state.cropRect;
    if (!r) return;
    const layer = activeLayer();   // 裁剪重绘对两种模式都生效, 清的是当前绘制层
    const c = ctx(layer);
    const inner = innerCropRect(r);
    if (inner.w <= 0 || inner.h <= 0) {
      c.clearRect(0, 0, layer.width, layer.height);
      return;
    }
    // 四条边带: 左 / 右 / 上 / 下 (互不重叠, 中间的矩形原样保留)
    c.clearRect(0, 0, inner.x, layer.height);                                                   // 左
    c.clearRect(inner.x + inner.w, 0, layer.width - inner.x - inner.w, layer.height);            // 右
    c.clearRect(inner.x, 0, inner.w, inner.y);                                                   // 上
    c.clearRect(inner.x, inner.y + inner.h, inner.w, layer.height - inner.y - inner.h);          // 下
  }

  /** 提交裁剪的原地改动: 手柄与平移都算; 在框外重新框选则是直接替换旧框 (选框只能有一个) */
  function commitCrop() {
    const d = cropDrag;
    cropDrag = null;
    state.drawing = false;
    hideShapeSizeLabel();
    if (!d || !d.rect) { renderComposite(); return; }
    const prev = state.cropRect;
    const untouched = prev
      && prev.x === d.rect.x && prev.y === d.rect.y && prev.w === d.rect.w && prev.h === d.rect.h;
    // 手柄/选框上只按了一下没拖动: 不算改动, 也就不用弹提示
    if (untouched && (d.kind === "handle" || d.kind === "move")) {
      renderComposite();
      return;
    }
    state.cropRect = d.rect;
    if (state.cropMode) clipMaskToInner();   // 内侧框之外的旧笔迹作废
    renderComposite();
    // 提示只报尺寸 (位置坐标只在后端日志里出现)
    const size = `${d.rect.w} × ${d.rect.h}`;
    const msg = d.kind === "handle" ? `✂️ 裁剪区域已调整为 ${size}`
      : d.kind === "move" ? `✥ 裁剪区域已移动 (尺寸仍是 ${size})`
        : `✂️ 裁剪区域 ${size}`;
    toast(msg, "info");
    if (onChange) onChange();
  }

  // ---- 工具面板 (分区布局: 上传 / 模式 / 画笔 / 操作) ----
  const tools = el("div", { class: "editor-tools" });

  const fileInput = el("input", { type: "file", accept: "image/*", style: "display:none;" });
  // 空状态点击区域即可上传; 拖拽上传保留; 右上角 ✖ 移除图片
  placeholder.style.cursor = "pointer";
  placeholder.addEventListener("click", () => fileInput.click());
  registerPasteImageZone(canvasWrap, (files) => loadFiles(files), () => !!state.image);
  // 统一加载: 选择/拖入都整体替换当前图片
  function loadFiles(fileList) {
    if (!fileList || !fileList.length) return;
    const file = fileList[0];
    state.sourceFile = file;
    state.sourcePath = null;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      state.image = img;
      setupCanvases(img);
      updateRemoveBtn();
      // 通知外部: 画布尺寸已就绪 (分辨率自动对齐); 第二参给出居中裁剪的结果供提示用
      if (onImageLoad) onImageLoad(img, cropResultOf(img));
      if (onChange) onChange();
      toast("基础图片已加载 🌸");
    };
    img.src = url;
    fileInput.value = "";
  }
  fileInput.addEventListener("change", () => loadFiles(fileInput.files));
  enableDrop(canvasWrap, { onFiles: (files) => loadFiles(files) });

  // 右上角移除图片按钮 (仅在加载图片后显示)
  const removeOverlayBtn = el("button", { class: "editor-remove-btn", style: "display:none;" });
  // 叉号用内联 SVG 而非 ✖ 文字字形: 文字字形会被 Twemoji 转成黑色 emoji 图片,
  // 与右侧白色 ⟲ (内联 SVG / currentColor) 看着"一黑一白"; 统一成 SVG 即都为白。
  removeOverlayBtn.append(
    elSvg("svg", { viewBox: "0 0 24 24", width: 13, height: 13, fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }, [
      elSvg("path", { d: "M3 3l18 18M21 3L3 21" }),
    ]),
  );
  removeOverlayBtn.title = "移除图片并清空绘制";
  removeOverlayBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    clearImage();
  });

  // 右上角还原按钮 (移除按钮左侧): 复位滚轮缩放的默认位置与大小
  const restoreBtn = el("button", { class: "editor-restore-btn", title: "还原默认位置和大小", style: "display:none;" });
  restoreBtn.append(
    elSvg("svg", { viewBox: "0 0 24 24", width: 13, height: 13, fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }, [
      elSvg("path", { d: "M3 12a9 9 0 1 0 3-6.7L3 8" }),
      elSvg("path", { d: "M3 3v5h5" }),
    ]),
  );
  restoreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    view = { scale: 1, x: 0, y: 0 };
    applyView();
  });

  // 滚轮以鼠标指针为中心放大/缩小 (基础图片区与全屏编辑共用同一个画布, 自动生效)
  canvasWrap.addEventListener("wheel", (e) => {
    if (!state.image) return;
    e.preventDefault();
    const r = compositeCanvas.getBoundingClientRect();
    // 画布未变换时的左上角 = 视觉左 - 平移量; 指针相对该左上角的位置即缩放不动点
    const L = r.left - view.x;
    const T = r.top - view.y;
    const cx = e.clientX - L;
    const cy = e.clientY - T;
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const newScale = Math.min(VIEW_MAX, Math.max(VIEW_MIN, view.scale * factor));
    if (newScale === view.scale) return;
    const ratio = newScale / view.scale;
    view.x = cx - (cx - view.x) * ratio;
    view.y = cy - (cy - view.y) * ratio;
    view.scale = newScale;
    applyView();
  }, { passive: false });

  // 左下角触控/快捷缩放与平移控制条 (移动端双指缩放之外的直观按钮)
  function zoomAtCenter(factor) {
    if (!state.image) return;
    const r = compositeCanvas.getBoundingClientRect();
    const cx = r.width / 2;
    const cy = r.height / 2;
    const newScale = Math.min(VIEW_MAX, Math.max(VIEW_MIN, view.scale * factor));
    if (newScale === view.scale) return;
    const ratio = newScale / view.scale;
    view.x = cx - (cx - view.x) * ratio;
    view.y = cy - (cy - view.y) * ratio;
    view.scale = newScale;
    applyView();
  }
  const panToggleBtn = el("button", { class: "editor-zoom-btn", type: "button", text: "✋", title: "单指拖动画布平移 (开启后不涂抹)" });
  panToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    panMode = !panMode;
    panToggleBtn.classList.toggle("active", panMode);
    compositeCanvas.style.cursor = panMode ? "grab" : "";
  });
  const zoomOutBtn = el("button", { class: "editor-zoom-btn", type: "button", text: "−", title: "缩小画布" });
  zoomOutBtn.addEventListener("click", (e) => { e.stopPropagation(); zoomAtCenter(1 / 1.25); });
  const zoomInBtn = el("button", { class: "editor-zoom-btn", type: "button", text: "+", title: "放大画布" });
  zoomInBtn.addEventListener("click", (e) => { e.stopPropagation(); zoomAtCenter(1.25); });
  const zoomControls = el("div", { class: "editor-zoom-controls", hidden: true }, [zoomOutBtn, zoomInBtn, panToggleBtn]);

  function updateRemoveBtn() {
    const show = state.image ? "flex" : "none";
    removeOverlayBtn.style.display = show;
    restoreBtn.style.display = show;
    zoomControls.hidden = !state.image;
  }

  function clearImage() {
    state.image = null;
    state.sourceFile = null;
    state.sourcePath = null;
    panMode = false;
    panToggleBtn.classList.remove("active");
    canvasWrap.classList.remove("has-image");
    hideBrushCursor();
    hideShapeSizeLabel();
    resetHistory();
    [bgCanvas, maskCanvas, doodleCanvas].forEach((c) => ctx(c).clearRect(0, 0, c.width, c.height));
    clear(canvasWrap);
    canvasWrap.append(placeholder, restoreBtn, removeOverlayBtn, zoomControls);
    updateRemoveBtn();
    if (onChange) onChange();
  }

  // 分段选择器 (等宽胶囊组)
  function segGroup(options, cur, onPick) {
    const group = el("div", { class: "opt-group ed-seg" });
    options.forEach((m) => {
      const item = el("label", { class: "opt-item" + (m === cur ? " selected" : ""), text: m });
      item.addEventListener("click", () => {
        $$(".opt-item", group).forEach((x) => x.classList.remove("selected"));
        item.classList.add("selected");
        onPick(m);
      });
      group.append(item);
    });
    return group;
  }

  // 模式分段 (新增「四向扩图」)
  let brushSec = null;
  let outpaintSec = null;
  let syncOutpaintUI = null;

  function notifyOutpaintSize() {
    if (!state.image || !onOutpaintSizeChange) return;
    if (state.mode === "四向扩图") {
      const sz = getOutpaintSize();
      onOutpaintSizeChange(sz.w, sz.h);
    } else {
      onOutpaintSizeChange(bgCanvas.width, bgCanvas.height);
    }
  }

  const modeGroup = segGroup(["图生图", "局部重绘", "涂鸦重绘", "四向扩图"], state.mode, (m) => {
    const prev = state.mode;
    state.mode = m;
    if (state.cropMode && isPaintMode(m)) setTool("crop");
    else if (state.tool === "crop") setTool("brush");
    renderComposite();
    updateBrushSection();
    if (m === "图生图" || m === "四向扩图") hideBrushCursor();
    if ((m === "四向扩图") !== (prev === "四向扩图")) notifyOutpaintSize();
    if (onChange) onChange();
  });
  modeGroup.classList.add("ed-seg-2x2");

  // 画笔/橡皮/选区分段 + 大小滑条 + 颜色 (与 ANR 一致: 局部重绘只画遮罩不需要颜色, 涂鸦重绘需要)
  const toolGroup = el("div", { class: "opt-group ed-seg" });
  // 选区工具 (四项单选): 矩形 / 椭圆 / 套索 / 裁剪 —— 选中「▣ 裁剪」即启用裁剪重绘, 不需要额外的开关
  const shapeGroup = el("div", { class: "opt-group ed-seg" });
  const TOOL_OPTIONS = [
    [toolGroup, "brush", "🖌️ 画笔", ""],
    [toolGroup, "eraser", "🧽 橡皮", ""],
    [shapeGroup, "rect", "▭ 矩形", "拖拽框选矩形区域, 拖拽时实时显示宽高"],
    [shapeGroup, "ellipse", "◯ 椭圆", "拖拽框选椭圆区域, 拖拽时实时显示宽高"],
    [shapeGroup, "lasso", "✎ 套索", "拖拽圈选任意形状区域 (Esc 取消)"],
    [shapeGroup, "crop", "▣ 裁剪", "选中即启用裁剪重绘 (局部重绘 / 涂鸦重绘都可用): 拖拽框出重绘区域, 外框是画笔够不到的那一圈 (64 的倍数, 面积不超过 1024×1024, 长宽不限), 内框向内缩 a 像素为画笔范围 (不设最小区域); 只能框选一个。外框会自动向外扩展成「生成块」(按边各扩 64 像素, 面积扩到贴近 1024×1024 上限为止; 某条边贴到图片边界就继续扩其它边, 所以像 832×1216 这种整图不超上限的图片能扩到覆盖全图, 绿色虚线框就是它), 生成分辨率取生成块尺寸; 扩出来那圈只作重绘上下文, 蒙版上是黑的, 不会被重绘。外框每边还可以自己拖到图片外 a 像素 (那几条边用琥珀色虚线标在图片边缘, 也不会再向外扩展): 拖手柄放大到头, 就是内框的右下缘正好压在图片边缘上 (左上角固定不动)。框好后切到画笔涂画, 或拖右下角手柄调整大小; 改选矩形/椭圆/套索即关闭"],
  ];
  for (const [group, tool, label, tip] of TOOL_OPTIONS) {
    const item = el("label", {
      class: "opt-item" + (tool === state.tool ? " selected" : ""),
      text: label,
      "data-tool": tool,
      title: tip,
    });
    item.addEventListener("click", () => setTool(tool));
    group.append(item);
  }
  /**
   * 统一切换工具: 两组分段按钮单选同步。
   * 选区工具里选中「▣ 裁剪」= 启用裁剪重绘, 改选矩形/椭圆/套索 = 关掉它。
   * 画笔/橡皮刻意不动这个开关 —— 否则"框好选框再切去涂画"就没法用了
   * (「框选 → 涂画 → 生成」是裁剪重绘的主流程)。
   */
  function setTool(t) {
    // 裁剪只在两种重绘模式下成立 (局部重绘 / 涂鸦重绘), 其它模式一律退回画笔
    if (t === "crop" && !isPaintMode()) t = "brush";
    // 提示圈只对画笔/橡皮有意义; 选区/裁剪时隐藏
    if (t === "crop") hideBrushCursor();
    state.tool = t;
    if (t === "crop") state.cropMode = true;
    else if (t !== "brush" && t !== "eraser") state.cropMode = false;   // 矩形/椭圆/套索 = 关闭裁剪重绘
    if (shapeDrag || cropDrag) cancelShape();   // 拖拽中切工具: 取消当前选区
    strokeTail = null;   // 笔画中途被切走 (未收到 pointerup) 时兜底断开笔迹, 防止下一笔从上一次的落点连过来
    $$(".opt-item", toolGroup).forEach((x) => x.classList.toggle("selected", x.dataset.tool === t));
    $$(".opt-item", shapeGroup).forEach((x) => x.classList.toggle("selected", x.dataset.tool === t));
    // 回到裁剪模式: 期间可能用矩形/椭圆/套索画过内框之外的蒙版, 那部分作废
    if (t === "crop" && state.cropRect) clipMaskToInner();
    // 悬停中切换工具: 指示圈实线(画笔)/虚线(橡皮)/隐藏(选区) 即时切换
    if (lastPointer) updateBrushCursor(lastPointer.x, lastPointer.y);
    // 手柄只在裁剪工具下可拖: 切工具后重画选框(手柄出现/消失), 并刷新分区显隐与提示文案
    compositeCanvas.style.cursor = "";
    updateBrushSection();
    renderComposite();
  }
  const colorInput = el("input", { type: "color", value: state.brushColor });
  colorInput.addEventListener("input", () => { state.brushColor = colorInput.value; });
  // 颜色只对涂鸦重绘有意义 (遮罩层固定灰色: 后端只看 alpha, 颜色不含语义)。
  // 这块不再单独占一行, 而是并进「Square Brush」那一行 (见下面的 shapeColorRow)。
  const colorWrap = el("label", { class: "ed-color-inline" }, [
    el("span", { class: "ed-color-label", text: "颜色" }),
    colorInput,
  ]);
  colorWrap.title = "涂鸦笔刷的颜色 (仅涂鸦重绘使用; 局部重绘的遮罩只看覆盖范围, 颜色无语义)";
  // 大小滑条: 同时控制画笔和橡皮。单位是**格数** (4~50), 边长 = 该值 × 8 像素 ——
  // 与官网一致: 大小 4 -> 32px, 大小 50 -> 400px。
  const sizeCtl = sliderRow({ min: BRUSH_MIN, max: BRUSH_MAX, step: 1, value: state.brushSize });
  const sizeRow = el("div", { class: "ed-size-row" }, [
    el("span", { class: "ed-color-label", text: "大小" }),
    sizeCtl.node,
  ]);
  const refreshSizeTip = () => {
    const n = state.brushSize;
    sizeRow.title = `笔刷大小 = ${n} 格, 即边长 ${n * MASK_CELL} × ${n * MASK_CELL} 像素 (取值范围 ${BRUSH_MIN}~${BRUSH_MAX})`;
  };
  refreshSizeTip();
  sizeCtl.input.addEventListener("input", () => {
    state.brushSize = sizeCtl.get();
    brushPreviewKey = "";      // 大小变了, 预览 DOM 要按新的形状重建
    refreshSizeTip();
    // 悬停中调整大小: 预览即时跟随
    if (lastPointer) updateBrushCursor(lastPointer.x, lastPointer.y);
  });
  sizeCtl.node.style.flex = "1";
  sizeCtl.node.style.minWidth = "0";
  // Square Brush: 勾选 = 方形笔刷 (边长同「大小」), 取消 = 圆形 (外接正方形挖掉四角)。
  const squareChk = el("input", { type: "checkbox" });
  squareChk.checked = state.squareBrush;
  squareChk.addEventListener("change", () => {
    state.squareBrush = squareChk.checked;
    brushPreviewKey = "";   // 形状变了, 预览的格子集合要重算重建
    if (lastPointer) updateBrushCursor(lastPointer.x, lastPointer.y);
  });
  // Square Brush 与「颜色」同一行: 左 = 笔刷形状开关, 右 = 涂鸦颜色 (局部重绘时隐藏)
  const shapeColorRow = el("div", { class: "ed-size-row ed-brush-opts" }, [
    el("label", { class: "ed-square-label" }, [squareChk, el("span", { text: "Square Brush" })]),
    colorWrap,
  ]);
  shapeColorRow.title = "Square Brush: 勾选 = 方形笔刷 (边长 = 大小 × 8 像素), 取消 = 圆形 (四角会随大小增大而挖掉更多格子)";
  // 内缩 a 滑条: 紧跟在选区工具 (矩形/椭圆/套索/裁剪) 下面, 选中「▣ 裁剪」后一眼就能看到
  const cropInsetCtl = sliderRow({ min: CROP_MIN_INSET, max: CROP_MAX_INSET, step: CROP_INSET_STEP, value: state.cropInset });
  cropInsetCtl.node.style.flex = "1";
  cropInsetCtl.node.style.minWidth = "0";
  cropInsetCtl.input.addEventListener("input", () => {
    state.cropInset = cropInsetCtl.get();
    // a 变化会改变外框的最小尺寸: 已有选框重新合法化 (越界时会被撑大/收敛)
    if (state.cropRect) {
      state.cropRect = normalizeCropRect(state.cropRect.x, state.cropRect.y, state.cropRect.w, state.cropRect.h);
      clipMaskToInner();   // 内侧框变小后, 越界的旧笔迹一并裁掉
    }
    renderComposite();
  });
  const cropInsetRow = el("div", { class: "ed-size-row ed-inset-row" }, [
    el("span", { class: "ed-color-label", text: "内缩" }),
    cropInsetCtl.node,
  ]);
  cropInsetRow.title = "内侧框相对外侧框向内缩进的像素数 a (32-96, 步长 8); 这段环带只作为重绘上下文, 画笔涂不到";

  // ---- 裁剪重绘 (选中「▣ 裁剪」即启用, 仅局部重绘模式): 沿外框裁剪重绘, 画笔只能在内缩 a 的内框里画 ----
  // 这一块 (标题 + 📏 选框尺寸提示行) 整体挂在 brushSec 里、「选区工具」下方: 选中裁剪后顺着往下就是
  // "内缩 a" 与它算出来的外框/内框尺寸, 一条线读下来, 不用回头看面板顶部。
  // 8x8 网格说明 + 上传图片被居中裁剪的提示 (每次都让用户知道"画布到底被动了什么")
  brushSec = el("div", { class: "ed-sec ed-brush-sec" }, [
    el("div", { class: "ed-sec-title", text: "🖍️ 画笔 / 橡皮 / 选区" }),
    toolGroup,
    sizeRow,        // 大小: 格数 (4~50), 边长 = 值 × 8 像素
    shapeColorRow,  // Square Brush + 颜色 (同一行; 颜色仅涂鸦重绘可见)
    shapeGroup,
    cropInsetRow,   // 内缩 a: 紧贴选区工具 (只在「▣ 裁剪」选中时出现)
  ]);

  // 说明: 裁剪选框的尺寸不再用面板提示行, 也不再用单个合并标签 ——
  // 三个框 (生成块 / 外框 / 内框) 各自把分辨率画在自己框外 (见 drawFrameLabels),
  // 这样"哪条线对应哪个分辨率"一眼就能对上, 而且跟着缩放/平移自动走 (画在 canvas 上);
  // 标签一律画在框外, 内框边线以内只留给画笔, 三枚标签也不会互相压住。

  function updateBrushSection() {
    const isPaint = isPaintMode();
    const isOut = state.mode === "四向扩图";
    const cropOn = isCropActive();
    // 只有局部重绘/涂鸦重绘显示画笔区与撤销/清空行; 四向扩图显示专属扩边面板
    brushSec.classList.toggle("hidden", !isPaint);
    historyRow.classList.toggle("hidden", !isPaint);
    actionsRow.classList.toggle("hidden", !isPaint);
    if (outpaintSec) outpaintSec.classList.toggle("hidden", !isOut);
    if (isOut && syncOutpaintUI) syncOutpaintUI();
    colorWrap.classList.toggle("hidden", state.mode !== "涂鸦重绘");
    cropInsetRow.classList.toggle("hidden", !cropOn);
    if (cropOn && state.cropRect) state.cropRect = normalizeCropRect(state.cropRect.x, state.cropRect.y, state.cropRect.w, state.cropRect.h);
    if (!cropOn && state.tool === "crop") setTool("brush");
  }

  // ---- 撤销 / 恢复 (绘制历史: 每次操作前快照将被修改的画布) ----
  const undoStack = [];
  const redoStack = [];
  // 撤销历史的内存上限: 原先固定 20 步, 而每一步会快照**每个被改动的画布**
  // (掩码 + 合成通常是 2 层)。1216x832 的 ImageData 约 4MB, 20 步 x 2 层 ≈ 160MB 常驻。
  // 改为按总像素数封顶 (约 64MB), 步数上限仍然保留。
  const HISTORY_MAX = 20;
  const HISTORY_MAX_PIXELS = 16 * 1024 * 1024; // 4M 像素 (约 64MB @ 每像素 4 字节 x 4 层)
  let historyPixels = 0;
  const snapshotCanvas = (c) => ctx(c).getImageData(0, 0, c.width, c.height);
  const entryPixels = (entry) => entry.reduce((sum, e) => sum + e.data.width * e.data.height, 0);
  const trimHistory = (stack) => {
    while (stack.length > HISTORY_MAX || (historyPixels > HISTORY_MAX_PIXELS && stack.length > 1)) {
      const dropped = stack.shift();
      historyPixels -= entryPixels(dropped);
    }
  };

  function updateHistoryBtns() {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  }
  function resetHistory() {
    undoStack.length = 0;
    redoStack.length = 0;
    historyPixels = 0;
    if (undoBtn) updateHistoryBtns();
  }
  /** 记录一步操作: 传入本次将要修改的画布, 保存修改前快照 */
  function pushHistory(canvases) {
    const entry = canvases.map((c) => ({ canvas: c, data: snapshotCanvas(c) }));
    undoStack.push(entry);
    historyPixels += entryPixels(entry);
    trimHistory(undoStack);
    redoStack.length = 0;   // 有新操作后, 不可恢复
    updateHistoryBtns();
  }
  function undoHistory() {
    const entry = undoStack.pop();
    if (!entry) return;
    historyPixels -= entryPixels(entry);
    redoStack.push(entry.map((e) => ({ canvas: e.canvas, data: snapshotCanvas(e.canvas) })));
    for (const e of entry) ctx(e.canvas).putImageData(e.data, 0, 0);
    renderComposite();
    updateHistoryBtns();
  }
  function redoHistory() {
    const entry = redoStack.pop();
    if (!entry) return;
    const restored = entry.map((e) => ({ canvas: e.canvas, data: snapshotCanvas(e.canvas) }));
    undoStack.push(restored);
    historyPixels += entryPixels(restored);
    trimHistory(undoStack);
    for (const e of entry) ctx(e.canvas).putImageData(e.data, 0, 0);
    renderComposite();
    updateHistoryBtns();
  }

  const undoBtn = el("button", { class: "btn btn-sm btn-ghost", text: "↩️ 撤销", title: "撤销上一步绘制 (Ctrl+Z)" });
  undoBtn.addEventListener("click", undoHistory);
  const redoBtn = el("button", { class: "btn btn-sm btn-ghost", text: "↪️ 恢复", title: "恢复被撤销的绘制 (Ctrl+Y)" });
  redoBtn.addEventListener("click", redoHistory);
  updateHistoryBtns();

  const clearBtn = el("button", { class: "btn btn-sm btn-ghost", text: "🗑️ 清空绘制" });
  clearBtn.addEventListener("click", () => {
    pushHistory([maskCanvas, doodleCanvas]);
    ctx(maskCanvas).clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    ctx(doodleCanvas).clearRect(0, 0, doodleCanvas.width, doodleCanvas.height);
    renderComposite();
  });

  // 全屏编辑: 使用覆盖整个页面的遮罩层 (不依赖 Fullscreen API, 更可靠)
  const fullscreenBtn = el("button", { class: "btn btn-sm", text: "⛶ 全屏编辑" });
  let overlay = null;

  function closeFullscreen() {
    if (!overlay) return;
    // 把画布和工具栏移回原位
    wrap.append(canvasWrap, tools);
    overlay.remove();
    overlay = null;
    lockBodyScroll(false);
    // 画布显示尺寸变了: 手柄半径按新缩放重画一遍 (否则退出全屏后看着会突然变小)
    renderComposite();
  }

  function openFullscreen() {
    if (overlay) return;
    overlay = el("div", { class: "editor-overlay" });
    const header = el("div", { class: "overlay-header" }, [
      el("span", { class: "overlay-title", text: "🎨 全屏编辑" }),
      el("button", { class: "btn btn-sm btn-danger", text: "✖ 关闭", onclick: closeFullscreen }),
    ]);
    const bodyRow = el("div", { class: "overlay-body" });
    overlay.append(header, bodyRow);
    // 把画布和工具栏移入遮罩层
    bodyRow.append(canvasWrap, tools);
    document.body.append(overlay);
    lockBodyScroll(true);
    // 同上: 进全屏后画布变大, 手柄半径按新缩放重画, 否则看着会突然变大
    renderComposite();
  }

  fullscreenBtn.addEventListener("click", () => {
    if (overlay) closeFullscreen(); else openFullscreen();
  });

  // Esc 关闭 (选区/裁剪框拖拽中先取消当前拖拽); Ctrl+Z / Ctrl+Y 撤销恢复
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (shapeDrag || cropDrag) { cancelShape(); return; }
      closeFullscreen();
      return;
    }
    if (!state.image) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    // 文本输入焦点时不拦截系统编辑快捷键
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    const key = e.key.toLowerCase();
    if (key === "z" && !e.shiftKey) {
      e.preventDefault();
      undoHistory();
    } else if (key === "y" || (key === "z" && e.shiftKey)) {
      e.preventDefault();
      redoHistory();
    }
  });

  // 操作按钮两行 (撤销/恢复 + 清空/全屏): 图生图模式下与画笔区一并隐藏
  const historyRow = el("div", { class: "ed-actions" }, [undoBtn, redoBtn]);
  const actionsRow = el("div", { class: "ed-actions" }, [clearBtn, fullscreenBtn]);
  // ---- 四向扩图专属面板 (仅「四向扩图」模式可见) ----
  const opSliders = {};
  const opVals = {};
  const opMetaEl = el("div", { class: "ed-op-meta", text: "请先上传底图" });
  const opGrid = el("div", { class: "ed-op-grid" });

  function setOutpaintValues(patch) {
    Object.assign(state.outpaint, patch);
    syncOutpaintUI();
    renderComposite();
    notifyOutpaintSize();
    if (onChange) onChange();
  }

  for (const [key, label] of [["top", "⬆️ 上扩"], ["bottom", "⬇️ 下扩"], ["left", "⬅️ 左扩"], ["right", "➡️ 右扩"]]) {
    const valSpan = el("span", { class: "ed-op-val", text: "0 px" });
    const range = el("input", { type: "range", min: "0", max: "512", step: "64", value: "0" });
    range.addEventListener("input", () => {
      setOutpaintValues({ [key]: Number(range.value) || 0 });
    });
    opSliders[key] = range;
    opVals[key] = valSpan;
    opGrid.append(
      el("div", { class: "ed-op-row" }, [
        el("div", { class: "ed-op-head" }, [el("span", { text: label }), valSpan]),
        range,
      ])
    );
  }

  // 快捷扩边预设
  const opPresets = el("div", { class: "ed-op-presets" }, [
    el("button", { type: "button", class: "ed-op-preset", text: "⬇️ 下扩 +256", title: "下扩补腿 (+256px)", onclick: () => setOutpaintValues({ top: 0, bottom: 256, left: 0, right: 0 }) }),
    el("button", { type: "button", class: "ed-op-preset", text: "↔️ 宽屏 +192", title: "左右宽屏 (各 +192px)", onclick: () => setOutpaintValues({ top: 0, bottom: 0, left: 192, right: 192 }) }),
    el("button", { type: "button", class: "ed-op-preset", text: "⬜ 四周 +64", title: "四周留白 (各 +64px)", onclick: () => setOutpaintValues({ top: 64, bottom: 64, left: 64, right: 64 }) }),
    el("button", { type: "button", class: "ed-op-preset", text: "♻️ 归零重置", title: "将四向扩边全部归零", onclick: () => setOutpaintValues({ top: 0, bottom: 0, left: 0, right: 0 }) }),
  ]);

  // 接缝融合像素选择 (8 的倍数，精准贴合 NovelAI 8x8 潜空间网格)
  const seamBtns = new Map();
  const seamRow = el("div", { class: "ed-op-seam" }, [
    el("span", { class: "ed-op-seam-lbl", text: "🔗 接缝融合" }),
  ]);
  const seamGroup = el("div", { class: "ed-op-seam-btns" });
  for (const px of [16, 24, 32, 48]) {
    const b = el("button", {
      type: "button",
      class: "ed-op-seam-btn" + (px === state.outpaint.seam ? " active" : ""),
      text: `${px}px`,
      title: `向原图边缘内侧多融合 ${px} 像素消除拼接线（推荐 32px）`,
      onclick: () => setOutpaintValues({ seam: px }),
    });
    seamBtns.set(px, b);
    seamGroup.append(b);
  }
  seamRow.append(seamGroup);

  const importPromptBtn = el("button", {
    type: "button",
    class: "ed-op-preset",
    style: "width:100%;margin-top:6px;",
    text: "🧬 带入原图提示词（元数据 / 反推）",
    title: "像 nai-atelier 一样自动读取原图 PNG 提示词（非 NAI 图则自动走反推），并保留你已写的补充标签，避免 AI 因缺少原图场景描述乱补背景",
    onclick: async () => {
      if (!state.image) { toast("请先上传底图", "warning"); return; }
      if (typeof onImportSourcePrompt !== "function") return;
      importPromptBtn.disabled = true;
      const oldTxt = importPromptBtn.textContent;
      importPromptBtn.textContent = "⏳ 正在读取原图提示词...";
      try {
        await onImportSourcePrompt({
          sourcePath: state.sourcePath,
          sourceFile: state.sourceFile,
          getBlob: () => new Promise((resolve) => bgCanvas.toBlob(resolve, "image/png")),
        });
      } finally {
        importPromptBtn.disabled = false;
        importPromptBtn.textContent = oldTxt;
      }
    },
  });

  syncOutpaintUI = () => {
    for (const key of ["top", "bottom", "left", "right"]) {
      const v = state.outpaint[key] || 0;
      if (opSliders[key]) opSliders[key].value = String(v);
      if (opVals[key]) opVals[key].textContent = v > 0 ? `+${v} px` : "0 px";
    }
    for (const [px, b] of seamBtns) b.classList.toggle("active", px === state.outpaint.seam);
    if (!state.image) {
      opMetaEl.textContent = "请先上传底图，再拖动上方滑块设置扩图方向";
      return;
    }
    const sz = getOutpaintSize();
    const free = sz.w * sz.h <= 1024 * 1024;
    opMetaEl.textContent = `原图 ${bgCanvas.width}×${bgCanvas.height} → 扩图 ${sz.w}×${sz.h}` + (free ? "（✅ 免费尺寸）" : "（⚠️ 超免费上限，可点上方「📐 缩至免费尺寸」）");
  };

  outpaintSec = el("div", { class: "ed-sec ed-op-sec hidden" }, [
    el("div", { class: "ed-sec-title", text: "🖼️ 四向扩图设置（每格 64px）" }),
    opGrid,
    opPresets,
    seamRow,
    importPromptBtn,
    opMetaEl,
    el("div", { class: "ed-op-tip", text: "💡 已对齐官网 / nai-atelier 扩图协议（纯白扩底 + 32px 羽化无缝回贴）；若正面框只有零散几个词，建议先点上方「带入原图提示词」让 AI 知道整张图的背景与画风" }),
  ]);

  updateBrushSection();
  updateRemoveBtn();
  tools.append(
    el("div", { class: "ed-sec" }, [el("div", { class: "ed-sec-title", text: "🎨 重绘模式" }), modeGroup]),
    brushSec,     // 画笔 / 橡皮 / 选区 + 内缩 a + ✂️ 裁剪重绘 (后两者仅局部重绘模式下、选中「▣ 裁剪」时可见)
    outpaintSec,  // 四向扩图专属参数区
    historyRow,
    actionsRow,
  );
  wrap.append(canvasWrap, tools);
  container.append(wrap);

  /**
   * 导出蒙版。绘制层 (遮罩 / 涂鸦) 与画布同尺寸, 且只含 8x8 网格上的实心方块,
   * 所以直接导出即可 —— 不再需要"1/8 小画布放大回来"那一步, 也就不存在放大带来的边界误差。
   *
   * 注意导出的是**当前绘制层**: 局部重绘是遮罩层, 涂鸦重绘是涂鸦层 (后端只看 alpha,
   * 所以涂鸦的颜色不影响遮罩语义)。两种模式共用同一套裁剪 / 自动扩展规则。
   */
  async function buildMaskBlob() {
    const layer = activeLayer();
    const c = document.createElement("canvas");
    c.width = layer.width;
    c.height = layer.height;
    c.getContext("2d").drawImage(layer, 0, 0);
    return new Promise((resolve) => c.toBlob(resolve, "image/png"));
  }

  /**
   * 导出合成图 = 底图 + 涂鸦层。
   *
   * 刻意**不用 compositeCanvas**: 那块画布上还叠着选框 (外框 / 内框 / 生成块) 与蒙版半透明预览,
   * 直接导出会把界面上的线条一起吃进模型输入里 (涂鸦重绘送的就是这张合成图)。
   * 这里用一块离屏画布重新合成, 只保留真正的图像内容。
   */
  async function buildCompositeBlob() {
    const c = document.createElement("canvas");
    c.width = bgCanvas.width;
    c.height = bgCanvas.height;
    const cx = c.getContext("2d");
    cx.drawImage(bgCanvas, 0, 0);
    cx.drawImage(doodleCanvas, 0, 0);   // 涂鸦层为空时就是干净底图
    return new Promise((resolve) => c.toBlob(resolve, "image/png"));
  }

  /** 当前绘制层上是否已有任何笔迹 (裁剪重绘判断"只框选没涂画"用) */
  function hasMaskContent() {
    const layer = activeLayer();
    const { data } = ctx(layer).getImageData(0, 0, layer.width, layer.height);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 0) return true;
    }
    return false;
  }

  /** 裁剪重绘: 只框选而没有使用画笔时, 默认把整个内侧框按网格涂满 (逐格填充, 与手工涂抹一致) */
  function fillInnerCropAsMask() {
    const r = state.cropRect;
    if (!r) return;
    const inner = innerCropRect(r);
    if (inner.w <= 0 || inner.h <= 0) return;
    const layer = activeLayer();
    const cells = collectCells(
      (c, row, x, y) => cellAllowed(x, y),
      layer.width, layer.height,
    );
    fillCells(cells, false);
  }

  /** 提交前校验: 返回错误文案, 通过则返回 null */
  function validate() {
    if (isCropActive() && !state.cropRect) return "裁剪重绘需要先在图片上框选裁剪区域";
    if (state.mode === "四向扩图") {
      const { top, bottom, left, right } = state.outpaint;
      if (top + bottom + left + right <= 0) return "四向扩图请至少在一个方向（上/下/左/右）设置大于 0 的扩展像素";
    }
    return null;
  }

  /** 构建四向扩图导出图: 对齐官网与 nai-atelier (纯白 #ffffff 扩底 + 严格 8x8 网格对齐 32px 接缝蒙版) */
  async function buildOutpaintBlobs(targetW, targetH) {
    const bw = bgCanvas.width, bh = bgCanvas.height;
    const { top, bottom, left, right, seam } = state.outpaint;
    const fw = bw + left + right;
    const fh = bh + top + bottom;
    const outW = (Number.isFinite(targetW) && targetW >= 64) ? Math.round(targetW) : fw;
    const outH = (Number.isFinite(targetH) && targetH >= 64) ? Math.round(targetH) : fh;
    const sx = outW / fw;
    const sy = outH / fh;

    // 1) 官方 Web 与 nai-atelier 统一用纯白 #ffffff 补齐扩图空白区, 中心贴入原图
    const finalBg = document.createElement("canvas");
    finalBg.width = outW;
    finalBg.height = outH;
    const fbc = finalBg.getContext("2d");
    fbc.fillStyle = "#ffffff";
    fbc.fillRect(0, 0, outW, outH);
    fbc.imageSmoothingEnabled = true;
    fbc.imageSmoothingQuality = "high";
    fbc.drawImage(bgCanvas, 0, 0, bw, bh, left * sx, top * sy, bw * sx, bh * sy);

    // 2) 直接在最终分辨率 outW×outH 上构造严格 8x8 网格对齐的蒙版 (白色=AI 补画, 透明=原图锁定)
    const finalMask = document.createElement("canvas");
    finalMask.width = outW;
    finalMask.height = outH;
    const fmc = finalMask.getContext("2d");
    fmc.fillStyle = "#ffffff";
    fmc.fillRect(0, 0, outW, outH);

    const s = Math.max(0, Math.min(seam, Math.floor(Math.min(bw, bh) / 4)));
    const keepLeft = left > 0 ? Math.min(outW, Math.ceil(((left + s) * sx) / 8) * 8) : 0;
    const keepTop = top > 0 ? Math.min(outH, Math.ceil(((top + s) * sy) / 8) * 8) : 0;
    const keepRight = right > 0 ? Math.max(keepLeft, Math.floor(((left + bw - s) * sx) / 8) * 8) : outW;
    const keepBottom = bottom > 0 ? Math.max(keepTop, Math.floor(((top + bh - s) * sy) / 8) * 8) : outH;
    if (keepRight > keepLeft && keepBottom > keepTop) {
      fmc.clearRect(keepLeft, keepTop, keepRight - keepLeft, keepBottom - keepTop);
    }

    const toBlob = (c) => new Promise((resolve) => c.toBlob(resolve, "image/png"));
    const bgBlob = await toBlob(finalBg);
    const maskBlob = await toBlob(finalMask);
    return { bgBlob, maskBlob, compBlob: bgBlob };
  }

  // 导出: 上传三张图, 返回路径 (蒙版始终是整图尺寸, 裁剪重绘由后端按外框裁切)
  async function exportImages(opts = {}) {
    if (!state.image) return null;
    if (state.mode === "四向扩图") {
      const err = validate();
      if (err) throw new Error(err);
      const { bgBlob, maskBlob, compBlob } = await buildOutpaintBlobs(opts.targetW, opts.targetH);
      const files = await uploadFiles([
        new File([bgBlob], "background.png"),
        new File([maskBlob], "mask.png"),
        new File([compBlob], "composite.png"),
      ]);
      const get = (name) => (files.find((f) => f.name === name) || {}).path;
      return {
        enabled: true,
        mode: "局部重绘",
        doodle: false,
        outpaint: true,
        background_path: get("background.png"),
        mask_path: get("mask.png"),
        composite_path: get("composite.png"),
      };
    }
    const cropOn = isCropActive();
    if (cropOn && !state.cropRect) throw new Error("裁剪重绘需要先在图片上框选裁剪区域");
    if (cropOn && !hasMaskContent()) {
      // 只框选没涂画: 默认重绘整个内侧框 (先落盘再渲染, 让预览与导出结果一致)
      fillInnerCropAsMask();
      renderComposite();
    }
    const blob = (c) => new Promise((resolve) => c.toBlob(resolve, "image/png"));
    const bgBlob = await blob(bgCanvas);
    const maskBlob = await buildMaskBlob();
    const compBlob = await buildCompositeBlob();
    const files = await uploadFiles([
      new File([bgBlob], "background.png"),
      new File([maskBlob], "mask.png"),
      new File([compBlob], "composite.png"),
    ]);
    const get = (name) => (files.find((f) => f.name === name) || {}).path;
    const result = {
      enabled: true,
      // 裁剪重绘时 mode 记成 "裁剪重绘" (后端据此走裁剪管线); 否则就是当前重绘模式。
      // doodle 单独标记: 涂鸦重绘送进模型的底图是合成图 (底图 + 涂鸦) 而不是干净底图 ——
      // 裁剪时也要保留这个区别, 所以不能用 mode 兼任。
      mode: cropOn ? "裁剪重绘" : state.mode,
      doodle: state.mode === "涂鸦重绘",
      background_path: get("background.png"),
      mask_path: get("mask.png"),
      composite_path: get("composite.png"),
    };
    if (cropOn) {
      // 外框 + 内缩 a: 后端按外框裁剪, 生成后再贴回原图
      result.crop = { x: state.cropRect.x, y: state.cropRect.y, w: state.cropRect.w, h: state.cropRect.h, inset: state.cropInset };
    }
    return result;
  }

  // 从路径加载图片 (用于"发送到图生图")
  async function loadImage(path) {
    state.sourcePath = path;
    state.sourceFile = null;
    const img = new Image();
    img.onload = () => {
      state.image = img;
      setupCanvases(img);
      if (onImageLoad) onImageLoad(img, cropResultOf(img));   // 同上: 带上居中裁剪结果
      if (onChange) onChange();
      toast("已加载到图生图编辑器 🎨", "success");
    };
    img.onerror = () => toast("图片加载失败", "error");
    // imageUrl 已在文件顶部从 ../api.js 导入 (拆分 components.js 为 components/ 目录后,
    // 这里原先还留着一句 await import("./api.js") —— 同级目录下并没有 api.js, 会直接抛错)
    img.src = imageUrl(path);
  }

  return {
    node: wrap,
    getMode: () => state.mode,
    hasImage: () => !!state.image,
    /**
     * 裁剪重绘是否已框选生效。
     * 外面用它来放宽分辨率上限: 裁剪重绘的成图尺寸是原图尺寸、真正送进模型的是生成块
     * (面积 ≤ 1024×1024), 所以面板分辨率超上限也不影响出图。
     */
    isCropActive: () => isCropActive() && !!state.cropRect,
    /** 提交前校验 (如裁剪重绘未框选): 返回错误文案, 通过返回 null */
    validate,
    exportImages,
    loadImage,
    /**
     * 把图生图区域的图片调整到指定尺寸 (面板分辨率改变时调用)。
     * 底图 / 蒙版 / 涂鸦 / 裁剪选框全部同步缩放; 尺寸需已按 64 对齐; 返回是否真的调整了。
     */
    resizeTo,
    getOutpaintSize,
  };
}
