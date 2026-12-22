import { defineConfig } from "vitest/config";

export default defineConfig({
  // 显式使用 127.0.0.1，避免 Vite client-inject 插件在受限 DNS 环境下解析 localhost 触发 EAI_AGAIN
  server: {
    host: "127.0.0.1"
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000
  }
});
