import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // spotify.barux.dev is a custom domain, so the app is served from the domain root.
  base: "/",
  build: {
    outDir: "docs",
    emptyOutDir: true,
  },
});
