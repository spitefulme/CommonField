import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
export default defineConfig({
  plugins: [react()],
  root: "src/web",
  server: {
    proxy: {
      "/api": "http://127.0.0.1:4311",
      "/ws": { target: "ws://127.0.0.1:4311", ws: true },
    },
  },
  build: {
    outDir: "../../dist/web", emptyOutDir: true,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL("./src/web/index.html", import.meta.url)),
        "text-layout-v1": fileURLToPath(new URL("./src/web/text-layout-v1-entry.ts", import.meta.url)),
      },
      preserveEntrySignatures: "strict",
      output: {
        entryFileNames: ({ name }) => name === "text-layout-v1" ? "text-layout-v1.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
