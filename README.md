# NAI Studio 定制整合版（基于 Auto-NovelAI-Refactor v2.3.0-beta.9）

> 本包已彻底清理个人密钥、Token、历史出图与缓存，开箱即用，内含 **500 套 NAI 4.5 / NAI 5 画风预设** 与全部定制增强功能。

## ✨ 已内置增强功能
1. **💊 双语 Tag 胶囊编辑**：正/负面提示词离线 32 万 Danbooru 词库 + 自动在线补翻、英文自然语言段整段保护并翻译、`调权 / 原位屏蔽 / 快捷删除` 三模式切换。
2. **🪄 提示词整理小魔杖**：一键清洗去重、旧权重统一转为 NAI 标准 `1.2::词::`、只提取画师串、剥离画风留主体、10 步撤销。
3. **📊 Opus 用量加强**：绿/黄/红预警色、下拉进度条、友好恢复倒计时与标准图粗略参考张数。
4. **🎨 画风预设大升级（内含 500 套预设）**：美化对齐下拉器、`全部 / NAI 5 / NAI 4.5` 一键筛选、一键设画风封面预览图、星标置顶、离线查找相似画风。
5. **🃏 `@` 快捷插入**：提示词框里敲 `@` 直接联想插入 Wildcards 卡片与收藏词条。
6. **其他实用优化**：全局 `Ctrl+V` 粘贴图片、反推中文翻译 + 自动过滤黑名单、画廊批量操作 & 默认按修改时间排序、修复中转站 msgpack 封包裂图 Bug、预装 3 个实用插件（随机画风 / 推文生图 / 图片工具）。

---

## ⬇️ 获取方式
```bash
git clone https://github.com/luoshuOVO/nai-studio-custom.git
cd nai-studio-custom
```

---

## 🚀 启动方式一：Windows 本机直接运行（最简单）
1. 确保已安装 **Python 3.11+**（安装时勾选 *Add Python to PATH*）；
2. 进入 `runtime/` 目录，首次运行前在终端执行一次依赖安装：
   ```powershell
   pip install -r requirements.txt
   ```
3. 双击 `runtime/run.bat`（或在 `runtime/` 目录执行 `python main.py`）；
4. 浏览器打开页面后，点左侧 **「⚙️ 配置设置」**，填入你自己的 **NovelAI Token**（或中转站地址）即可开始画图！

---

## 🐳 启动方式二：Docker / Linux 服务器部署
1. 如需密码保护，先复制 `.env.example` 为 `.env` 并填好 `STUDIO_PASSWORD`（本机自用可跳过）；
2. 在本目录执行：
   ```bash
   docker compose up -d --build
   ```
3. 浏览器打开 `http://你的服务器IP:8080`（默认端口 `8080`，可在 `compose.yml` 里修改），进 **「⚙️ 配置设置」** 填入自己的 NovelAI Token 即可。
