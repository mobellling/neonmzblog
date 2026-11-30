// scripts/postbuild/generate-sw.mjs
// 生成 dist/sw.js 与 dist/_hash：
//   1. esbuild 把 src/sw/sw.ts（合并自 packages/sw-ts 的运行时清单管线）打包成单文件
//   2. 遍历 dist 生成 _hash 清单（每行 "<路径> <md5 前 8 位>"）
//
// SW 安装时拉取 /_hash，与本地保存的清单做 diff，只下载哈希变化的条目；
// 未在清单里登记的同源请求由 SW 直接判 404（manifestOnly），不再回源。
// sw.js 与 _hash 自身不写入清单：前者由浏览器按字节比较管理更新，后者是清单本体。

import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { build } from "esbuild";

const DIST = process.argv[2] || "dist";

await build({
	entryPoints: ["src/sw/sw.ts"],
	bundle: true,
	minify: true,
	format: "iife",
	target: "es2020",
	outfile: join(DIST, "sw.js"),
	logLevel: "silent",
	legalComments: "none",
	treeShaking: true,
	drop: ["debugger", "console"],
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
	return `${cleanPath} ${hash}`;
});

writeFileSync(join(DIST, "_hash"), lines.join("\n"));

console.log(
	`[generate-sw] bundled src/sw/sw.ts → dist/sw.js; _hash generated with ${files.length} files`,
);
