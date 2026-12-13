import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig({
  base: "./",
  root: path.resolve(import.meta.dirname, "src"),
  publicDir: path.resolve(import.meta.dirname, "public"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist"),
    emptyOutDir: false,
    sourcemap: false,
    target: "chrome120",
    rollupOptions: {
      input: {
        popup: path.resolve(import.meta.dirname, "src/popup/index.html"),
        options: path.resolve(import.meta.dirname, "src/options/index.html"),
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name].[ext]",
      },
    },
  },
});
