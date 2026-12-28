#!/usr/bin/env node
/**
 * 构建期脚本：将 functions/lib/ 下的 LX 源脚本字面量嵌入 lx-source-embed.ts。
 *
 * 用法：node scripts/embed-lx-source.mjs
 * 约束：源脚本以固定版本文件随仓库发布（禁止运行时动态拉取），
 *       升级版本时下载新文件（带版本号命名）→ 审查 → 重跑本脚本 → 登记到
 *       lx-source-wrapper.ts 的 LX_SOURCES。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const libDir = join(scriptDir, "..", "functions", "lib");

const SOURCE_FILES = [
  "lx-source-jiaru1-yinyueyuan-v1.0.5-20261214.js",
  "lx-source-pdone-allinone-v1.0.0-20261228.js",
];

const entries = SOURCE_FILES.map((fileName) => {
  const content = readFileSync(join(libDir, fileName), "utf8");
  return `  ${JSON.stringify(fileName)}: ${JSON.stringify(content)},`;
});

const output = `/**
 * 本文件由 scripts/embed-lx-source.mjs 生成（勿手改）。
 * 内容为仓库内固定版本 LX 源脚本的字面量，构建期嵌入，
 * Pages Functions 运行时零文件读取、零动态拉取。
 */

export const LX_SOURCE_FILES: Record<string, string> = {
${entries.join("\n")}
};
`;

writeFileSync(join(libDir, "lx-source-embed.ts"), output);
console.log(`embedded ${SOURCE_FILES.length} source file(s) into functions/lib/lx-source-embed.ts`);
