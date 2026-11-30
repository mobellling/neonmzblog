// scripts/postbuild/generate-sw.mjs
// 生成 dist/sw.js：
//   1. esbuild 把 src/sw/sw.ts 连同 workbox 运行时打包成单文件
//   2. workbox-build.injectManifest 计算 dist 的预缓存清单（带 revision）
//      并替换打包产物里的 self.__WB_MANIFEST

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { injectManifest } from "workbox-build";

const DIST = process.argv[2] || "dist";
const BUNDLE = join(DIST, ".sw-bundle.tmp.js");

await build({
	entryPoints: ["src/sw/sw.ts"],
	bundle: true,
	minify: true,
	format: "iife",
	target: "es2020",
	outfile: BUNDLE,
	logLevel: "silent",
	legalComments: "none",
	treeShaking: true,
	drop: ["debugger", "console"],
});

const { count, size, warnings } = await injectManifest({
	swSrc: BUNDLE,
	swDest: join(DIST, "sw.js"),
	globDirectory: DIST,
	globPatterns: [
		"**/*.html",
		"**/*.{js,mjs,css}",
		"**/*.{json,webp,png,jpg,jpeg,gif,svg,ico,xml,txt,woff,woff2,ttf,mp4}",
		"pagefind/**/*",
	],
	globIgnores: [".sw-bundle.tmp.js", "sw.js", "_hash"],
	maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
});

await rm(BUNDLE, { force: true });

console.log(
	`[generate-sw] precached ${count} files (${Math.round(size / 1024)} KB) → dist/sw.js`,
);
for (const w of warnings) console.warn(`[generate-sw] ${w}`);
