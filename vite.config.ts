import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: false,
    watch: {
      ignored: [
        "**/.boss-crawler-profile/**",
        "**/.jd-browser-profile/**",
        "**/.dev-server*.log"
      ]
    },
    proxy: {
      "/api/jd-fetch": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
        timeout: 180_000,
        rewrite: (path) => path.replace(/^\/api\/jd-fetch/, "/fetch")
      }
    }
  },
  envPrefix: ["VITE_", "TAURI_"]
});
