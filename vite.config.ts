import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const api = process.env.GIT_MCP_DEV_API ?? "http://127.0.0.1:3000";

/** Paths the API server answers (everything else is the web app). Keep in step with isServerPath in server/index.ts. */
const GIT_HTTP = /^\/[^/]+\/[^/]+?(?:\.git)?\/(?:info\/refs|git-upload-pack|git-receive-pack)(?:\?|$)/;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      "/api": api,
      "/mcp": api,
      // /oauth/consent is a page of this app; every other /oauth path belongs to the API.
      "/oauth": { target: api, bypass: (req) => (req.url?.split("?")[0] === "/oauth/consent" ? "/index.html" : undefined) },
      "/.well-known": api,
      "/healthz": api,
      // Git smart HTTP (clone/fetch/push through the dev server).
      "^/[^/]+/[^/]+/(info/refs|git-upload-pack|git-receive-pack)": { target: api, bypass: (req) => (GIT_HTTP.test(req.url ?? "") ? undefined : "/index.html") },
    },
  },
});
