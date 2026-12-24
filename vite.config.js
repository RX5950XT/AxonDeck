import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const rendererRoot = path.join(repoRoot, "src/renderer");
const sourceIndexPath = path.join(rendererRoot, "index.html");

/** 精準移除外層符合 predicate 的整塊成對標籤（支援巢狀同名標籤） */
function stripMatchedTagBlocks(html, tagName, shouldStrip) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  const tokenRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "gi");
  const ranges = [];
  let cursor = 0;
  while (cursor < html.length) {
    openRe.lastIndex = cursor;
    const m = openRe.exec(html);
    if (!m) break;
    if (!shouldStrip(m[0])) {
      cursor = m.index + m[0].length;
      continue;
    }
    let depth = 1;
    tokenRe.lastIndex = m.index + m[0].length;
    let end = -1;
    while (depth > 0) {
      const t = tokenRe.exec(html);
      if (!t) throw new Error(`[split-html] 未閉合的 <${tagName}> 標籤`);
      depth += t[1] === "/" ? -1 : 1;
      if (depth === 0) end = t.index + t[0].length;
    }
    ranges.push([m.index, end]);
    cursor = end;
  }
  if (!ranges.length) return html;
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    out += html.slice(pos, start);
    pos = end;
  }
  return out + html.slice(pos);
}

/** 依 owner（'host' 或功能頁名）把 index.html 裁剪成該頁專用 HTML，保留原本的 head 與層疊順序 */
function slicePageHtml(rawHtml, owner) {
  let html = stripMatchedTagBlocks(rawHtml, "section", (openTag) => {
    const idMatch = /\bid="page-([a-z0-9_-]+)"/i.exec(openTag);
    return Boolean(idMatch && idMatch[1] !== owner);
  });
  html = stripMatchedTagBlocks(html, "dialog", (openTag) => {
    const attrMatch = /\bdata-page-content="([^"]+)"/i.exec(openTag);
    if (!attrMatch) return false;
    return !attrMatch[1].split(/\s+/).includes(owner);
  });
  html = html.replace(/^[ \t]*<link\b[^>]*\bdata-page-style="([^"]+)"[^>]*\/?>[ \t]*\r?\n?/gim, (line, attr) => (
    attr.split(/\s+/).includes(owner) ? line : ""
  ));
  return html;
}

function discoverPageNames() {
  const raw = fs.readFileSync(sourceIndexPath, "utf8");
  return [...raw.matchAll(/<section\s+id="page-([a-z0-9_-]+)"/gi)].map((m) => m[1]);
}

// 打包版用 file://，index.html 的 ../../assets/icon*.png 指到倉庫的 assets。
// Vite 的文件在 http://127.0.0.1:5173/，同一條相對路徑會被收成 /assets/… 而 404。
function devBrandIcons() {
  const files = {
    "/assets/icon.png": path.join(repoRoot, "assets/icon.png"),
    "/assets/icon_64.png": path.join(repoRoot, "assets/icon_64.png"),
  };
  return {
    name: "dev-brand-icons",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = String(req.url || "").split("?")[0];
        const file = files[url];
        if (!file) return next();
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "no-cache");
        const stream = fs.createReadStream(file);
        stream.on("error", () => next());
        stream.pipe(res);
      });
    },
  };
}

/**
 * 建置期把單一來源 `src/renderer/index.html` 切成 host（index.html）＋各功能頁（page-<name>.html）：
 * - 每頁只含自己的 DOM 與 CSS（其他 8 頁的 HTML 與 chat-workspace 106KB 樣式完全不載入）
 * - 開發模式維持單一 index.html（由 page-content.js 裁剪），原始碼零重複維護
 */
function splitHtmlPages(pageNames) {
  const virtualMap = new Map();
  virtualMap.set(path.resolve(sourceIndexPath), "host");
  for (const name of pageNames) {
    virtualMap.set(path.resolve(rendererRoot, `page-${name}.html`), name);
  }
  let cachedRaw = "";
  return {
    name: "split-html-pages",
    apply: "build",
    buildStart() {
      cachedRaw = fs.readFileSync(sourceIndexPath, "utf8");
    },
    resolveId(id) {
      const resolved = path.resolve(id);
      if (virtualMap.has(resolved)) return resolved;
      return null;
    },
    load(id) {
      const resolved = path.resolve(id);
      const owner = virtualMap.get(resolved);
      if (!owner) return null;
      return slicePageHtml(cachedRaw, owner);
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        // page-chat-*.css（原 main.css 1831–7149）必須排在 app-*.css（含 Token Anxiety surface mapping）之前，
        // 維持原本的層疊覆寫順序。
        return html.replace(
          /([ \t]*<link rel="stylesheet"[^>]*href="\.\/assets\/app-[^"]+\.css"[^>]*>)\r?\n([ \t]*<link rel="stylesheet"[^>]*href="\.\/assets\/page-chat-[^"]+\.css"[^>]*>)/,
          "$2\n$1"
        );
      },
    },
  };
}

export default defineConfig(({ command }) => {
  const pageNames = command === "build" ? discoverPageNames() : [];
  const rollupInputs = { index: sourceIndexPath };
  for (const name of pageNames) {
    rollupInputs[`page-${name}`] = path.join(rendererRoot, `page-${name}.html`);
  }
  return {
    root: "src/renderer",
    base: "./",
    plugins: [devBrandIcons(), splitHtmlPages(pageNames)],
    build: {
      outDir: "../../dist/renderer",
      emptyOutDir: true,
      // 只跑在 Electron 內建的 Chromium，不必降級語法。用 Vite 預設的 target 會降級 `||=`，
      // esbuild 再壓縮時把 xterm `requestMode` 的變數宣告刪掉：CLI 一送 DECRQM（`CSI ? Ps $ p`）
      // 就丟 ReferenceError，那格終端機從此不再畫任何東西（codex 0.180 在 macOS 整片空白）。
      target: "esnext",
      rollupOptions: {
        input: rollupInputs,
      },
    },
    server: {
      port: 5173,
      strictPort: true,
    },
  };
});
