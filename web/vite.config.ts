import path from "path";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const rootDir = path.resolve(__dirname, "..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, rootDir, "");

  const workerPort = parseInt(env.WORKER_PORT || "8787", 10);
  const vitePort = parseInt(env.VITE_PORT || "5173", 10);

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: vitePort,
      proxy: {
        "/api": {
          target: `http://localhost:${workerPort}`,
          ws: true,
        },
        "/health": `http://localhost:${workerPort}`,
      },
    },
    build: {
      outDir: "dist",
    },
    test: {
      environment: "happy-dom",
      include: ["src/**/*.{test,spec}.{ts,tsx}"],
      setupFiles: ["./src/test/setup-tests.ts"],
      // Default file-parallelism shares one happy-dom document across files; scope queries with
      // `container` from render(), or keep this false so the DOM stays predictable.
      fileParallelism: false,
    },
  };
});
