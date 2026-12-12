import { cp } from "node:fs/promises";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import devServer from "@hono/vite-dev-server";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { userscriptConfig } from "./src/server/buildUserscript.ts";

export default defineConfig(({ mode }) => {
  if (mode === "userscript") return { build: userscriptConfig() };
  if (mode === "server") {
    return {
      plugins: [{
        name: "fingerprint-data",
        async writeBundle({ dir }) {
          await cp("data/fingerprint", `${dir}/fingerprint-data`, { recursive: true });
        },
      }],
      ssr: { noExternal: true },
      build: {
        ssr: "src/server/index.ts",
        outDir: "dist/server",
        copyPublicDir: false,
        rolldownOptions: {
          output: {
            entryFileNames: "index.mjs",
            chunkFileNames: "[name].mjs",
          },
        },
      },
    };
  }

  return {
    appType: "custom",
    plugins: [
      tailwindcss(),
      react(),
      babel({ presets: [reactCompilerPreset()] }),
      devServer({
        entry: "src/server/dev.ts",
        injectClientScript: false,
        // Hono handles gateway URLs with dots/extensions and public-file fallback;
        // Vite owns source modules and internal endpoints.
        exclude: [
          /^\/(?:src\/|@|node_modules\/)/,
        ],
      }),
    ],
    build: {
      outDir: "dist/client",
      // Keep all styles in one file for the server's fixed stylesheet URL.
      cssCodeSplit: false,
      rolldownOptions: {
        input: "src/client/index.tsx",
        output: {
          entryFileNames: "assets/index.js",
          chunkFileNames: "assets/[name].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  };
});
