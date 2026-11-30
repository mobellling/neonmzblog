/// <reference lib="webworker" />
/* ==========================================================================
 * headers.ts —— 读取 _headers 文件（该文件被 /_hash 索引），对匹配的 glob 注入响应头
 *
 * _headers 格式（Netlify 风格）：
 *   /rss.xml
 *   Content-Type: text/xml; charset=utf-8
 *
 *   /*\/rss.xml
 *   Content-Type: text/xml; charset=utf-8
 * ========================================================================== */

import type { HeaderRule } from "./config";
import {
	HEADERS_FILE,
	HEADERS_KEY,
	MANUAL_HEADERS_ENABLED,
	MANUAL_HEADERS_OVERRIDE,
	MATCH_IGNORE_VARY,
	NETWORK_TIMEOUT_MS,
} from "./config";
import {
	absUrl,
	getCache,
	globToRegExp,
	manifestPathOf,
	metaGetJSON,
	metaPutJSON,
	normalizePath,
	sw,
} from "./core";
import { entryFor, loadStoredManifest } from "./manifest";
import { fetchWithTimeout, isOnline, markNetFail, markNetOk } from "./net";

interface StoredRules {
	/** _headers 自身的 hash，用于失效判定 */
	hash: string;
	rules: { glob: string; headers: [string, string][] }[];
}

let rules: HeaderRule[] = [];
let loadedHash = "";
let loading: Promise<void> | null = null;

/* ============================ 解析 ============================ */

/** 解析 _headers 文本 */
export function parseHeadersFile(text: string): HeaderRule[] {
	const out: HeaderRule[] = [];
	let current: HeaderRule | null = null;

	for (const raw of String(text).split("\n")) {
		// 去掉行尾 CR
		const line = raw.replace(/\r$/, "");
		if (!line.trim()) {
			current = null;
			continue;
		}
		if (line.trim().startsWith("#")) continue;

		// 头行：要么缩进（Netlify 规范），要么紧跟在 glob 之后且含 ':'（多数编辑器保存时会去掉缩进）
		const indented = /^[ \t]/.test(line);
		const hasColon = line.indexOf(":") > 0;
		if ((indented || (hasColon && current)) && current) {
			const idx = line.indexOf(":");
			if (idx < 0) continue;
			const k = line.slice(0, idx).trim();
			const v = line.slice(idx + 1).trim();
			if (k) current.headers.push([k, v]);
			continue;
		}

		// 新的一节：glob 路径
		const glob = normalizePath(line.trim());
		current = { glob, matcher: globToRegExp(glob), headers: [] };
		out.push(current);
	}
	return out.filter((r) => r.headers.length > 0);
}

/* ============================ 加载 ============================ */

async function readHeadersText(): Promise<string | null> {
	// 1) 缓存（_headers 被 _hash 索引，通常已预下载）
	const cache = await getCache();
	const url = absUrl(HEADERS_FILE);
	const hit = await cache
		.match(url, { ignoreVary: MATCH_IGNORE_VARY })
		.catch(() => undefined);
	if (hit) return await hit.text();
	// 2) 网络
	if (!isOnline()) return null;
	try {
		const res = await fetchWithTimeout(url, NETWORK_TIMEOUT_MS, {
			credentials: "same-origin",
		});
		if (!res.ok) return null;
		markNetOk();
		const txt = await res.clone().text();
		await cache.put(url, res.clone()).catch(() => undefined);
		return txt;
	} catch {
		markNetFail();
		return null;
	}
}

/** 确保规则已加载；_headers 自身 hash 变化时自动重载 */
export async function ensureHeaderRules(): Promise<void> {
	if (!MANUAL_HEADERS_ENABLED) return;
	if (loading) return loading;

	const entry = entryFor(HEADERS_FILE);
	const hash = entry ? entry.hash : "";
	if (rules.length && hash && hash === loadedHash) return; // 未变，直接用
	if (!hash && !rules.length) {
		// 清单还没到位，尝试读一次缓存里的规则快照
		const stored = await metaGetJSON<StoredRules>(HEADERS_KEY);
		if (stored) {
			rules = stored.rules.map((r) => ({
				glob: r.glob,
				matcher: globToRegExp(r.glob),
				headers: r.headers,
			}));
			loadedHash = stored.hash;
			return;
		}
	}

	loading = (async () => {
		try {
			const txt = await readHeadersText();
			if (txt == null) return;
			const parsed = parseHeadersFile(txt);
			const e = entryFor(HEADERS_FILE);
			const h = e ? e.hash : String(txt.length);
			rules = parsed;
			loadedHash = h;
			await metaPutJSON(HEADERS_KEY, {
				hash: h,
				rules: parsed.map((r) => ({ glob: r.glob, headers: r.headers })),
			} as StoredRules);
		} finally {
			loading = null;
		}
	})();
	return loading;
}

/* ============================ 匹配 / 注入 ============================ */

/** 返回该路径应注入的额外响应头；无匹配返回 null */
export function headersForPath(pathname: string): [string, string][] | null {
	if (!MANUAL_HEADERS_ENABLED || !rules.length) return null;
	const p = normalizePath(pathname);
	let acc: [string, string][] | null = null;
	for (const r of rules) {
		if (!r.matcher.test(p)) continue;
		if (!acc) acc = [];
		for (const kv of r.headers) acc.push(kv);
	}
	return acc;
}

export function headersForUrl(href: string): [string, string][] | null {
	try {
		return headersForPath(new URL(href, sw.location.href).pathname);
	} catch {
		return null;
	}
}

/**
 * 注入额外响应头。opaque 响应不可改写，直接跳过。
 * 无匹配且无需覆盖时返回原对象，避免无谓的 Headers 拷贝。
 */
export function applyInjected(res: Response, href: string): Response {
	if (!MANUAL_HEADERS_ENABLED || res.type === "opaque") return res;
	const extra = headersForUrl(href);
	if (!extra || !extra.length) return res;
	const h = new Headers(res.headers);
	for (const [k, v] of extra) {
		if (MANUAL_HEADERS_OVERRIDE || !h.has(k)) h.set(k, v);
	}
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers: h,
	});
}

/** 仅供测试台注入规则 */
export function __installRules(next: HeaderRule[]): void {
	rules = next;
}

export function headerStats(): {
	rules: number;
	hash: string;
	globs: string[];
} {
	return {
		rules: rules.length,
		hash: loadedHash,
		globs: rules.map((r) => r.glob),
	};
}

/** 供调试：强制重载 */
export async function reloadHeaderRules(): Promise<void> {
	rules = [];
	loadedHash = "";
	await loadStoredManifest();
	await ensureHeaderRules();
}

export { manifestPathOf };
