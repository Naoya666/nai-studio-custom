// ============================================================
// 开源鸣谢视图 (侧边栏独立页面): 展示项目使用到的开源项目与在线服务
// ============================================================
import { el, clear } from "../ui.js";

export async function render(container) {
  clear(container);
  container.append(
    el("h2", {}, ["🙏 开源鸣谢", el("span", { class: "sub", text: "鸣谢项目使用到的开源项目与在线服务" })]),
  );

  const ackProjects = [
    ["🏷️ SmilingWolf/wd-tagger", "图片反推提示词 (自动打码)", "https://huggingface.co/spaces/SmilingWolf/wd-tagger"],
    ["📝 novelai-image-metadata", "读取与修改图片元数据", "https://github.com/NovelAI/novelai-image-metadata"],
    ["🔬 realcugan-ncnn-vulkan", "超分降噪 · Real-CUGAN", "https://github.com/nihui/realcugan-ncnn-vulkan"],
    ["🎬 Anime4KCPP", "超分降噪 · Anime4K", "https://github.com/TianZerL/Anime4KCPP"],
    ["☕ waifu2x-caffe", "超分降噪 · waifu2x", "https://github.com/lltcggie/waifu2x-caffe"],
    ["🧩 sd-webui-prompt-all-in-one", "Wildcards 弹窗与内置提示词库参考", "https://github.com/Physton/sd-webui-prompt-all-in-one"],
    ["📮 Semi-Auto-NovelAI-to-Pixiv", "部分源代码参考", "https://github.com/zhulinyv/Semi-Auto-NovelAI-to-Pixiv"],
  ];
  const ackServices = [
    ["📚 Prompt Forge 提示词生成器", "内置提示词库分类标签来源 (Bilibili)", "https://www.bilibili.com/video/BV1dZ4g6tET6"],
    ["🌸 Nekos.best", "动漫壁纸首选 (全 SFW)", "https://docs.nekos.best"],
    ["✨ Nekos API", "动漫壁纸备选 (SFW 过滤)", "https://nekosapi.com/docs"],
    ["🎨 Lolicon API", "动漫壁纸兜底 (Pixiv 收录)", "https://docs.api.lolicon.app"],
    ["💬 Hitokoto 一言", "标题栏随机一句话", "https://hitokoto.cn"],
    ["🌅 Bing 每日壁纸", "风景壁纸来源", "https://www.bing.com"],
    ["🖼️ Picsum", "随机壁纸兜底来源", "https://picsum.photos"],
  ];

  const ackCardItem = ([name, desc, url]) =>
    el("a", { class: "ack-item", href: url, target: "_blank", rel: "noopener" }, [
      el("div", { class: "ack-name", text: name }),
      el("div", { class: "ack-desc", text: desc }),
    ]);

  const ackCard = el("div", { class: "card ack-card" }, [
    el("div", { class: "card-title", text: "🙏 鸣谢" }),
    el("p", {
      class: "muted",
      style: "margin:4px 0 14px;line-height:1.8;",
      text: "本项目站立在众多优秀开源项目与在线服务的肩膀之上, 向以下项目的作者与贡献者致以诚挚的感谢!",
    }),
    el("div", { class: "ack-body" }, [
      el("div", { class: "ack-group" }, [
        el("div", { class: "ack-title", text: "开源项目" }),
        el("div", { class: "ack-grid" }, ackProjects.map(ackCardItem)),
      ]),
      el("div", { class: "ack-group" }, [
        el("div", { class: "ack-title", text: "在线服务与数据来源" }),
        el("div", { class: "ack-grid" }, ackServices.map(ackCardItem)),
      ]),
    ]),
  ]);

  container.append(ackCard);
}

export function onShow() {}
