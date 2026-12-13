import { build } from "vite";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const distDir = path.join(rootDir, "dist");
const publicDir = path.join(rootDir, "public");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// 1. Build popup and options HTML pages
await build({
  configFile: path.join(rootDir, "vite.config.ts"),
  logLevel: "info",
});

// Relocate popup/index.html and options/index.html to root dist/popup.html & dist/options.html
for (const page of ["popup", "options"]) {
  const nestedHtml = path.join(distDir, page, "index.html");
  if (existsSync(nestedHtml)) {
    const html = readFileSync(nestedHtml, "utf8")
      .replace(/(src|href)="\.\.\/assets\//g, '$1="./assets/')
      .replace(/(src|href)="\/assets\//g, '$1="./assets/');
    writeFileSync(path.join(distDir, `${page}.html`), html, "utf8");
    rmSync(path.join(distDir, page), { recursive: true, force: true });
  }
}

// 2. Build MV3 Service Worker (ESM single bundle)
await build({
  configFile: false,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: distDir,
    emptyOutDir: false,
    target: "chrome120",
    sourcemap: false,
    lib: {
      entry: path.join(rootDir, "src/background/index.ts"),
      formats: ["es"],
      fileName: () => "background.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

// 3. Build Content Script (IIFE single bundle — zero external chunk imports)
await build({
  configFile: false,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: distDir,
    emptyOutDir: false,
    target: "chrome120",
    sourcemap: false,
    lib: {
      entry: path.join(rootDir, "src/content/index.ts"),
      name: "LocalMcpAiStudioBridge",
      formats: ["iife"],
      fileName: () => "content.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

// 4. Copy manifest.json & icons from public/
cpSync(publicDir, distDir, { recursive: true });
console.log("[aistudio-bridge] Build complete:", distDir);
