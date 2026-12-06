import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hitCropHandle, cropHandleRadius, CROP_HANDLE_SCREEN_R } from "../cropRect.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../..");

test("cropRect supports expanded touch hit radius without changing default", () => {
  const rect = { x: 100, y: 100, w: 200, h: 200 };
  const bounds = { w: 512, h: 512 };
  assert.equal(cropHandleRadius(1), CROP_HANDLE_SCREEN_R);
  assert.equal(cropHandleRadius(1, 24), 24);
  // 距离右下角 (300, 300) 为 18px: 鼠标默认 10px 半径未命中, 触控 24px 半径命中
  assert.equal(hitCropHandle(rect, 318, 300, 1, bounds), false);
  assert.equal(hitCropHandle(rect, 318, 300, 1, bounds, 24), true);
});

test("manifest.json is valid PWA manifest", () => {
  const raw = fs.readFileSync(path.join(WEB_DIR, "manifest.json"), "utf8");
  const data = JSON.parse(raw);
  assert.equal(data.display, "standalone");
  assert.equal(data.start_url, "/");
  assert.ok(Array.isArray(data.icons) && data.icons.length > 0);
});

test("index.html declares mobile shell hooks and viewport-fit=cover", () => {
  const html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /href="\/manifest\.json"/);
  assert.match(html, /href="\/css\/mobile\.css\?v=[^"]+"/);
  for (const id of [
    "mobile-nav-toggle",
    "mobile-view-title",
    "mobile-anlas-toggle",
    "mobile-anlas-menu",
    "mobile-queue-toggle",
    "mobile-log-toggle",
    "mobile-more-toggle",
    "mobile-more-menu",
    "sidebar-backdrop",
    "log-backdrop",
    "mobile-tabbar",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  for (const removedId of ["charm-toggle", "sidebar-charm", "charm-bubble", "charm-egg"]) {
    assert.ok(!html.includes(`id="${removedId}"`), `Unexpected #${removedId} in index.html`);
  }
});

test("sponsor view keeps acknowledgments only without pager or donation pages", () => {
  const src = fs.readFileSync(path.join(WEB_DIR, "js/views/sponsor.js"), "utf8");
  assert.match(src, /开源鸣谢/);
  assert.doesNotMatch(src, /pager-viewport|pager-nav|sponsor-qr|qq_friend|wechat\.png|alipay\.png/);
});

test("mobile.css has balanced braces and required responsive breakpoints", () => {
  const css = fs.readFileSync(path.join(WEB_DIR, "css/mobile.css"), "utf8");
  let depth = 0;
  for (const ch of css) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, "Unexpected closing brace in mobile.css");
  }
  assert.equal(depth, 0, "Unclosed brace in mobile.css");
  assert.match(css, /@media\s*\(max-width:\s*768px\)/);
  assert.match(css, /@media\s*\(max-width:\s*480px\)/);
  assert.match(css, /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)/);
  assert.match(css, /touch-action:\s*none/);
  assert.match(css, /100dvh/);
});

test("all cache-busting query versions in web/ match consistently", () => {
  const versions = new Set();
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(html|js|css)$/.test(ent.name)) {
        const txt = fs.readFileSync(p, "utf8");
        for (const m of txt.matchAll(/\?v=([A-Za-z0-9_-]+)/g)) versions.add(m[1]);
      }
    }
  }
  walk(WEB_DIR);
  assert.equal(versions.size, 1, `Expected single cache version, got: ${[...versions].join(", ")}`);
});
