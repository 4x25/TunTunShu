import { build, type InlineConfig } from "vite";

export function userscriptConfig(): NonNullable<InlineConfig["build"]> {
  return {
    outDir: "dist/userscript",
    copyPublicDir: false,
    lib: {
      entry: "src/userscript/main.ts",
      name: "TunTunShuUserscript",
      formats: ["iife"],
      fileName: () => "tuntunshu.js",
    },
  };
}

export async function buildUserscript() {
  const result = await build({
    configFile: false,
    build: { ...userscriptConfig(), write: false },
  });
  const output = (Array.isArray(result) ? result : [result]).flatMap(
    (bundle) => ("output" in bundle ? bundle.output : []),
  );
  const chunk = output.find((asset) => asset.type === "chunk");
  if (!chunk || chunk.type !== "chunk")
    throw new Error("脚本构建未返回 JavaScript");
  return chunk.code;
}
