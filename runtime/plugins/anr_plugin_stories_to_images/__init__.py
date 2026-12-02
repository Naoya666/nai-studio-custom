"""推文生图插件: 支持直接粘贴多行文本、上传 TXT 或 Excel 批量生成配图。"""
from __future__ import annotations

from plugins.anr_plugin_stories_to_images.utils import run_batch
from utils.plugins import Action, Field, Panel, Plugin


def register(plugin: Plugin):
    panel = Panel(
        id="stories",
        title="推文生图",
        icon="📝",
        fields=[
            Field(id="usage", label="使用说明", type="info", default=(
                "① 先去「图片生成」页配好本次要用的模型、分辨率、负面词与采样参数，并生成 1 张图确认效果。\n"
                "② 回来后直接在右侧大框里粘贴提示词（每行 1 段，空行自动忽略），也可以拖拽上传 .txt 或 .xlsx 文件。\n"
                "③ 设置每段生成张数，点击右上角「📝 开始批量生图」，成品会直接显示在下方画廊并自动存入图库。"
            )),
            Field(
                id="prompts_text",
                label="直接粘贴提示词（每行一段，优先使用此处内容）",
                type="textarea",
                rows=10,
                autocomplete=True,
                placeholder="在这里直接粘贴多行提示词，每行代表一段要画的内容（空行自动跳过）...\n例如：\n1girl, solo, silver hair, moonlight, white dress\n1girl, solo, classroom, sunset, smiling",
                column="right",
            ),
            Field(
                id="file",
                label="或上传文件（可选：.txt 每行一段 / .xlsx Excel 模板）",
                type="filearea",
                accept=".txt, .xlsx, .xls",
                no_drag=False,
                direct_path=False,
                placeholder="可点击或拖拽上传 .txt / .xlsx 文件（已粘贴上方文本时可留空）",
                column="right",
            ),
            Field(id="images_number", label="每段 TAG 生成图片的数量", type="slider", min=1, max=99, step=1, default=1, column="right"),
        ],
        actions=[
            Action(
                id="generate",
                label="📝 开始批量生图",
                inputs=["prompts_text", "file", "images_number"],
                show_output=True,
                uses_novelai=True,
                handler=lambda v: run_batch(
                    v.get("prompts_text", ""),
                    v.get("file", ""),
                    int(v.get("images_number", 1) or 1),
                ),
            ),
        ],
    )
    plugin.title = "推文生图"
    plugin.description = "支持直接粘贴多行文本、TXT 或 Excel 批量生成配图"
    plugin.icon = "📝"
    plugin.panels.append(panel)
