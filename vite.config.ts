import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  root: path.resolve(import.meta.dirname, "src/client"),
  plugins: [react()],
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/client"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5179,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4310",
        // Keep the browser's original Host so Sideview can verify exact same-origin requests.
        changeOrigin: false,
      },
    },
  },
});
