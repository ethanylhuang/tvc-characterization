import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { tablesApi } from "./plugins/tables-api.js";

export default defineConfig({
  plugins: [react(), tablesApi()],
  server: { host: "127.0.0.1", port: 8787 },
  preview: { host: "127.0.0.1", port: 8787 },
});
