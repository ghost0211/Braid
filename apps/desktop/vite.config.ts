import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    manifest: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[/](?:react|react-dom|scheduler)[/]/,
            },
            { name: "terminal", test: /node_modules[/]@xterm[/]/ },
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    maxWorkers: 4,
    testTimeout: 15_000,
  },
});
