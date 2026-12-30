import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    // Fixed names, so the packed app always has the same few addresses.
    rollupOptions: {
      output: {
        assetFileNames: "app.[ext]",
        chunkFileNames: "app-[name].js",
        entryFileNames: "app.js",
      },
    },
  },
  plugins: [react()],
});
