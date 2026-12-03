// scripts/locked-manifest.mjs
// Build-time bookkeeping for encrypted posts.
//
// All content repos (public or private) are checked out into src/content/posts.
// Locked posts are selected by frontmatter, not by directory. Their public URL
// uses a hash of the real slug; the mapping lives in .locked-manifest.json,
// which is consumed by the encryption and SW-manifest postbuild steps.

import { createHash } from "node:crypto";
import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const MANIFEST_FILE = resolve(process.cwd(), ".locked-manifest.json");
export const POSTS_ROOT = resolve(process.cwd(), "src/content/posts");
const MD_EXTENSIONS = new Set([".md", ".mdx"]);

/** @returns {{slug: string, urlSlug: string, algorithm: string, password: string, file: string, page: string, source: string, payload: string}[]} */
export function readLockedManifest() {
	if (!existsSync(MANIFEST_FILE)) return [];
	try {
		const value = JSON.parse(readFileSync(MANIFEST_FILE, "utf8"));
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

/** @param {{slug: string, urlSlug: string, algorithm: string, password: string, file: string, page: string, source: string, payload: string}[]} entries */
export function writeLockedManifest(entries) {
	writeFileSync(MANIFEST_FILE, `${JSON.stringify(entries, null, 2)}\n`);
}

export function clearLockedManifest() {
	writeLockedManifest([]);
}

/** @returns {Set<string>} */
export function lockedManifestPaths() {
	const out = new Set();
	for (const entry of readLockedManifest()) {
		if (entry.page) out.add(entry.page);
		if (entry.payload) out.add(entry.payload);
	}
	return out;
}

/** @returns {string[]} */
function walk(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else if (MD_EXTENSIONS.has(extname(name).toLowerCase())) out.push(full);
	}
	return out;
}

/** Strip a YAML (un)quoted scalar. @param {string} raw */
function scalar(raw) {
	const value = raw.trim();
	if (value.length >= 2) {
		const first = value[0];
		if ((first === '"' || first === "'") && value.at(-1) === first)
			return value.slice(1, -1);
	}
	return value.replace(/\s+#.*$/, "").trim();
}

/** @param {string} slug */
export function hashLockedSlug(slug) {
	return createHash("sha256").update(slug).digest("hex").slice(0, 16);
}

/**
 * Minimal frontmatter scan used by prebuild and astro.config (sitemap filter).
 * Full validation still happens through the Astro content collection schema.
 * @returns {{slug: string, urlSlug: string, algorithm: string, password: string, draft: boolean, file: string}[]}
 */
export function discoverLockedPosts() {
	const posts = [];
	for (const file of walk(POSTS_ROOT)) {
		const text = readFileSync(file, "utf8");
		const match = /^---\s*\r?\n([\s\S]*?)\r?\n---/m.exec(text);
		if (!match) continue;

		let algorithm = "none";
		let password = "";
		let draft = false;
		for (const line of match[1].split(/\r?\n/)) {
			const a = /^algorithm:\s*(.*)$/.exec(line);
			if (a) algorithm = scalar(a[1]);
			const p = /^password:\s*(.*)$/.exec(line);
			if (p) password = scalar(p[1]);
			const d = /^draft:\s*(.*)$/.exec(line);
			if (d) draft = scalar(d[1]).toLowerCase() === "true";
		}
		if (!algorithm || algorithm === "none" || !password || draft) continue;

		let id = relative(POSTS_ROOT, file).replace(/\\/g, "/");
		id = id.replace(/\.(md|mdx)$/i, "");
		if (id.endsWith("/index")) id = id.slice(0, -"/index".length);
		if (id.endsWith("/_index")) id = id.slice(0, -"/_index".length);
		if (!id) id = "index";

		posts.push({
			slug: id,
			urlSlug: hashLockedSlug(id),
			algorithm,
			password,
			file: relative(POSTS_ROOT, file).replace(/\\/g, "/"),
			draft,
		});
	}
	return posts;
}

/** @returns {string[]} */
export function discoverLockedSlugs() {
	return discoverLockedPosts().map((p) => p.urlSlug);
}
