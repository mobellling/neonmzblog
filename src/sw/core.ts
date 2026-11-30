/// <reference lib="webworker" />

import type { From } from "./config";
import {
	CACHE_NAME,
	DEBUG_KEEP_SLOW,
	DEBUG_LOG_SLOW_MS,
	ERROR_PAGE_MATCH_CONTENT_TYPE,
	HEADERS_FILE,
	MANIFEST_URL,
	MEMORY_DESTINATIONS,
	MEMORY_ENABLED,
	MEMORY_MAX_BYTES,
	MEMORY_MAX_ENTRIES,
	MEMORY_MAX_ENTRY_BYTES,
	META_CACHE_NAME,
	TTL_PREFIX,
} from "./config";
/* ==========================================================================
 * core.ts —— 基础设施：全局别名、URL 归一化、glob、广播、存储、内存 LRU
 * ========================================================================== */

/** Service Worker 全局作用域 */
export const sw = self as unknown as ServiceWorkerGlobalScope;
export const ORIGIN: string = sw.location.origin;
export const MANIFEST_PATH: string = new URL(MANIFEST_URL, sw.location.href)
	.pathname;
export const HEADERS_PATH: string = new URL(HEADERS_FILE, sw.location.href)
	.pathname;

/* ============================ URL 归一化 ============================ */
/**
 * 统一百分号编码的「大小写」与「空格」表示，消除 URL mismatch。
 *
 * 典型 mismatch：清单里写 `/my file.txt`（字面空格），而请求 URL 是 `/my%20file.txt`；
 * 或清单写 `%2f` 而浏览器给 `%2F`。两侧都过一遍本函数即可对齐。
 *
 * 只做两件安全的事：
 *   1) 百分号序列的十六进制统一大写（%2f → %2F）
 *   2) 字面空格统一成 %20
 * 不做 decodeURIComponent —— 那会把 %2F 还原成 / 从而改变路径语义。
 */
export function normalizePath(p: string): string {
	return p
		.replace(/%([0-9a-fA-F]{2})/g, (_m, h: string) => "%" + h.toUpperCase())
		.replace(/ /g, "%20");
}

/** 任意输入（相对路径 / 绝对 URL）→ 规范化后的绝对 URL 字符串 */
export function canonicalUrl(
	input: string,
	base: string = sw.location.href,
): string {
	try {
		const u = new URL(input, base);
		const np = normalizePath(u.pathname);
		if (np !== u.pathname) u.pathname = np;
		return u.href;
	} catch {
		return input;
	}
}

/** 相对路径 → 绝对 URL */
export function absUrl(path: string): string {
	return new URL(path, sw.location.href).href;
}

/** 绝对 URL → 清单 key（同源为 pathname+search，跨域为完整 href） */
export function manifestKeyOf(href: string): string {
	try {
		const u = new URL(href, sw.location.href);
		return u.origin === ORIGIN ? u.pathname + u.search : u.href;
	} catch {
		return href;
	}
}

/** 绝对 URL → 清单 key 的「路径部分」（忽略 search），用于清单匹配兜底 */
export function manifestPathOf(href: string): string {
	try {
		const u = new URL(href, sw.location.href);
		return u.origin === ORIGIN ? u.pathname : u.href;
	} catch {
		return href;
	}
}

/* ============================ glob ============================ */

/** Netlify 风格 glob → 正则（* 匹配任意字符，含 /） */
export function globToRegExp(glob: string): RegExp {
	const escaped = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*");
	return new RegExp("^" + escaped + "$");
}

/** 前缀通配（只支持尾部 *），比正则快 */
export function prefixMatcher(pattern: string): (value: string) => boolean {
	const i = pattern.indexOf("*");
	if (i < 0) return (v) => v === pattern;
	const head = pattern.slice(0, i);
	return (v) => v.startsWith(head);
}

/* ============================ 广播 / 性能 ============================ */

export function broadcast(msg: Record<string, unknown>): void {
	sw.clients
		.matchAll({ type: "window", includeUncontrolled: true })
		.then((list) => {
			for (const c of list) c.postMessage(msg);
		})
		.catch(() => {
			/* noop */
		});
}

export const perf = {
	requests: 0,
	memHit: 0,
	cacheHit: 0,
	miss: 0,
	net: 0,
	bypass: 0,
	slow: [] as {
		from: string;
		ms: number;
		url: string;
		dest: string;
		ts: number;
	}[],
};

export function mark(
	from: From | string,
	ms: number,
	url: string,
	dest: string,
): void {
	perf.requests++;
	if (from === "memory") perf.memHit++;
	else if (from === "cache") perf.cacheHit++;
	else if (from === "network") perf.net++;
	else if (from === "bypass") perf.bypass++;
	else perf.miss++;

	if (DEBUG_LOG_SLOW_MS > 0 && ms > DEBUG_LOG_SLOW_MS) {
		perf.slow.push({ from, ms, url, dest, ts: Date.now() });
		if (perf.slow.length > DEBUG_KEEP_SLOW) perf.slow.shift();
		console.warn(`[sw] slow ${ms}ms (${from}) ${dest} ${url}`);
	}
}

/* ============================ 存储句柄 ============================ */

let staticCacheP: Promise<Cache> | null = null;
let metaCacheP: Promise<Cache> | null = null;

export const getCache = (): Promise<Cache> =>
	(staticCacheP ||= caches.open(CACHE_NAME));
export const getMeta = (): Promise<Cache> =>
	(metaCacheP ||= caches.open(META_CACHE_NAME));

export async function resetCacheHandles(): Promise<void> {
	staticCacheP = null;
	metaCacheP = null;
}

/* ============================ meta KV ============================ */

export async function metaGet(key: string): Promise<string | null> {
	try {
		const meta = await getMeta();
		const res = await meta.match(key);
		return res ? await res.text() : null;
	} catch {
		return null;
	}
}

export async function metaPut(key: string, value: string): Promise<void> {
	try {
		const meta = await getMeta();
		await meta.put(key, new Response(value));
	} catch {
		/* 配额不足等，忽略 */
	}
}

export async function metaGetJSON<T>(key: string): Promise<T | null> {
	const raw = await metaGet(key);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

export async function metaPutJSON(key: string, value: unknown): Promise<void> {
	await metaPut(key, JSON.stringify(value));
}

/* ============================ TTL 存储 ============================ */

export async function readTtl(key: string): Promise<number> {
	const raw = await metaGet(TTL_PREFIX + key);
	const n = raw ? Number(raw) : 0;
	return Number.isFinite(n) ? n : 0;
}

export async function writeTtl(key: string, ms: number): Promise<void> {
	await metaPut(TTL_PREFIX + key, String(Date.now() + ms));
}

export async function deleteTtl(key: string): Promise<void> {
	try {
		const meta = await getMeta();
		await meta.delete(TTL_PREFIX + key);
	} catch {
		/* noop */
	}
}

/* ============================ 内存 LRU ============================ */
/**
 * 命中路径完全不走 Cache API 磁盘 IO —— 这是「命中却要几百 ms」的根治手段。
 * 只缓存非 opaque 响应（opaque 的 body 不可读）。
 */

interface MemEntry {
	body: ArrayBuffer;
	status: number;
	statusText: string;
	headers: [string, string][];
	bytes: number;
	ts: number;
}

const mem = new Map<string, MemEntry>();
let memBytes = 0;

/**
 * 回放响应时必须剥掉传输编码相关头：
 * arrayBuffer() 拿到的是【已解码】字节，若保留 content-encoding: gzip 与压缩态
 * content-length，浏览器会二次解码 / 按错误长度判定边界 → 截断或长时间等待。
 */
const STRIP_HEADERS = new Set([
	"content-encoding",
	"content-length",
	"transfer-encoding",
	"content-range",
	"x-content-encoding",
]);

export function safeHeaders(headers: Headers): [string, string][] {
	const out: [string, string][] = [];
	headers.forEach((v, k) => {
		if (!STRIP_HEADERS.has(k.toLowerCase())) out.push([k, v]);
	});
	return out;
}

function memEvict(): void {
	while (mem.size > MEMORY_MAX_ENTRIES || memBytes > MEMORY_MAX_BYTES) {
		const oldest = mem.keys().next().value as string | undefined;
		if (oldest === undefined) break;
		const e = mem.get(oldest)!;
		mem.delete(oldest);
		memBytes -= e.bytes;
	}
}

export function memGet(key: string): MemEntry | undefined {
	const e = mem.get(key);
	if (!e) return undefined;
	mem.delete(key); // LRU：命中后移到队尾
	mem.set(key, e);
	return e;
}

export function memSet(key: string, entry: MemEntry): void {
	const old = mem.get(key);
	if (old) memBytes -= old.bytes;
	mem.delete(key);
	mem.set(key, entry);
	memBytes += entry.bytes;
	memEvict();
}

export function memDel(key: string): void {
	const e = mem.get(key);
	if (e) {
		memBytes -= e.bytes;
		mem.delete(key);
	}
}

export function memClear(): void {
	mem.clear();
	memBytes = 0;
}

export function memToResponse(e: MemEntry): Response {
	// slice(0) 复制一份，避免同一个 ArrayBuffer 被多个 Response 消费时互相干扰
	return new Response(e.body.slice(0), {
		status: e.status,
		statusText: e.statusText,
		headers: e.headers,
	});
}

export function memApplies(dest: string): boolean {
	return MEMORY_ENABLED && MEMORY_DESTINATIONS.indexOf(dest) >= 0;
}

export function memStats(): { entries: number; bytes: number } {
	return { entries: mem.size, bytes: memBytes };
}

/** 异步把响应喂进内存缓存，不 await —— 不阻塞命中路径 */
export function memFeed(key: string, res: Response, dest: string): void {
	if (!memApplies(dest)) return;
	void (async () => {
		try {
			const len = Number(res.headers.get("content-length"));
			if (len > MEMORY_MAX_ENTRY_BYTES) return;
			const buf = await res.clone().arrayBuffer();
			if (buf.byteLength > MEMORY_MAX_ENTRY_BYTES) return;
			memSet(key, {
				body: buf,
				status: res.status,
				statusText: res.statusText,
				headers: safeHeaders(res.headers),
				bytes: buf.byteLength,
				ts: Date.now(),
			});
		} catch {
			/* 忽略 */
		}
	})();
}

/** 让出事件循环，避免批量任务长时间占住 SW 单线程 */
export const yieldTick = (): Promise<void> =>
	new Promise((r) => setTimeout(r, 0));

/* ============================ 杂项 ============================ */

export function isHtml(res: Response): boolean {
	return ERROR_PAGE_MATCH_CONTENT_TYPE.test(
		res.headers.get("content-type") || "",
	);
}

export function hasExtension(pathname: string): boolean {
	return /\.[a-z0-9]{1,8}$/i.test(pathname);
}
