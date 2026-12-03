// scripts/postbuild/generate-sw.mjs
// 生成 dist/sw.js 与 dist/_hash：
//   1. vite（terser 最高强度压缩，配置见 vite.sw.config.ts）把 src/sw/sw.ts 打包成
//      单文件 IIFE —— 编译方案自 packages/sw-ts 移植
//   2. 遍历 dist 生成 _hash 清单（每行 "<路径> <md5 前 8 位>"）
//
// SW 安装时拉取 /_hash，与本地保存的清单做 diff，只下载哈希变化的条目；
// 未在清单里登记的同源请求由 SW 直接判 404（manifestOnly），不再回源。
// sw.js 与 _hash 自身不写入清单：前者由浏览器按字节比较管理更新，后者是清单本体。

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { LOCKED_RESOURCE_DIRECTORY } from "../../src/utils/locked-asset-format.ts";
import { lockedManifestPaths } from "../locked-manifest.mjs";

const DIST = process.argv[2] || "dist";
const lockedPaths = lockedManifestPaths();

await build({
	// fileURLToPath is safer than .pathname on Windows paths
	// (PR #29 by Mobell / mobellling/neonmzblog)
	configFile: fileURLToPath(
		new URL("../../vite.sw.config.ts", import.meta.url),
	),
	logLevel: "warn",
	build: {
		outDir: DIST,
		emptyOutDir: false,
	},
});

const files = readdirSync(DIST, { recursive: true })
	.map((f) => f.toString())
	.filter((f) => f !== "_hash" && f !== "sw.js")
	.filter((f) => !f.startsWith("."))
	.filter((f) => statSync(join(DIST, f)).isFile());

const lines = files.map((f) => {
	const buf = readFileSync(join(DIST, f));
	const hash = createHash("md5").update(buf).digest("hex").slice(0, 8);
	const cleanPath = `/${f.split(/[\\/]/).join("/")}`;
	// Locked pages/payloads stay in the manifest so manifestOnly does not 404
	// them, but SW must never prefetch or cache them.
	const pragmas = lockedPaths.has(cleanPath) || cleanPath.startsWith(LOCKED_RESOURCE_DIRECTORY)
		? ",noprefetch,nocache" : "";
	return `${cleanPath} ${hash}${pragmas}`;
});

writeFileSync(join(DIST, "_hash"), lines.join("\n"));

const size = statSync(join(DIST, "sw.js")).size;
console.log(
	`[generate-sw] dist/sw.js ${(size / 1024).toFixed(2)} KB; _hash generated with ${files.length} files`,
);
