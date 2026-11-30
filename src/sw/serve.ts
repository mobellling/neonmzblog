/// <reference lib="webworker" />
/* ==========================================================================
 * serve.ts —— 缓存读取、跨源 opaque、静态路由、响应头注入
 * ========================================================================== */

import type { From } from "./config";
import {
	CACHE_NAME,
	CACHEABLE_DESTINATIONS,
	DEBUG_HEADER,
	IGNORE_SEARCH,
	IGNORE_SEARCH_APPLY_TO,
	IGNORE_SEARCH_EXCLUDE_PREFIX,
	IGNORE_SEARCH_INCLUDE_PREFIX,
	MANUAL_HEADERS_ENABLED,
	MANUAL_HEADERS_OVERRIDE,
	MATCH_IGNORE_VARY,
	MEMORY_MAX_ENTRY_BYTES,
	NAV_CANDIDATES,
	NAV_FALLBACK_OFFLINE,
	NAV_FALLBACK_ONLINE,
	NAV_FALLBACK_SKIP_IF_HAS_EXTENSION,
	OPAQUE_INDEX_KEY,
	OPAQUE_MAX_ENTRIES,
	OPAQUE_REVALIDATE_PRIORITY,
	OPAQUE_STALE_WHILE_REVALIDATE,
	OPAQUE_TTL_MS,
	P,
	pOf,
	QUEUE_TIMEOUT_MS,
	STATIC_ROUTING_CACHE_NAME,
	STATIC_ROUTING_DESTINATIONS,
	STATIC_ROUTING_ENABLED,
	STATIC_ROUTING_PASSTHROUGH_WHEN_UNSUPPORTED,
	STATIC_ROUTING_PATHNAMES,
	STATIC_ROUTING_REQUIRE_ONLINE,
	statusTextFor,
} from "./config";
import {
	absUrl,
	deleteTtl,
	getCache,
	getMeta,
	hasExtension,
	isHtml,
	memApplies,
	memFeed,
	memGet,
	memToResponse,
	metaGetJSON,
	metaPutJSON,
	ORIGIN,
	prefixMatcher,
	readTtl,
	sw,
	writeTtl,
} from "./core";
import { headersForUrl } from "./headers";
import {
	fetchWithTimeout,
	isOnline,
	isReachable,
	markNetFail,
	markNetOk,
	scheduledFetch,
} from "./net";

export interface ReqLike {
	url: string;
	mode: RequestMode;
	destination: RequestDestination;
	cache?: RequestCache;
}

/* ==================== 同源缓存 key ==================== */

export function ignoreSearchFor(url: URL, destination: string): boolean {
	if (!IGNORE_SEARCH || url.origin !== ORIGIN) return false;
	if (destination === "empty" || destination === "") return false; // 接口类绝不忽略 query
	if (IGNORE_SEARCH_APPLY_TO && IGNORE_SEARCH_APPLY_TO.indexOf(destination) < 0)
		return false;
	const path = url.pathname;
	if (
		IGNORE_SEARCH_INCLUDE_PREFIX &&
		!IGNORE_SEARCH_INCLUDE_PREFIX.some((p) => path.startsWith(p))
	)
		return false;
	if (
		IGNORE_SEARCH_EXCLUDE_PREFIX &&
		IGNORE_SEARCH_EXCLUDE_PREFIX.some((p) => path.startsWith(p))
	)
		return false;
	return true;
}

export function cacheKeyOf(url: URL, destination: string): string {
	return ignoreSearchFor(url, destination)
		? url.origin + url.pathname
		: url.href;
}

/* ==================== 缓存读取 ==================== */

/**
 * 命中物化：Safari/WebKit 的 cache.match() 会偶发把流式 body 截断或挂起
 * （样式丢失 / 二次冷访问白屏的元凶）。对小体积命中先读成 ArrayBuffer 再重放，
 * 彻底绕开流式路径；大文件与没有 content-length 的响应保持流式（物化代价太高）。
 */
const MATERIALIZE_DESTS = new Set(["document", "script", "style", "font"]);

/** 物化一个 Cache Storage 命中（详见 MATERIALIZE_DESTS 注释）；导出供 i18n 劫持复用 */
export async function materializeHit(res: Response): Promise<Response> {
	const len = Number(res.headers.get("content-length"));
	if (!Number.isFinite(len) || len <= 0 || len > MEMORY_MAX_ENTRY_BYTES)
		return res;
	try {
		const buf = await res.arrayBuffer();
		return new Response(buf, {
			status: res.status,
			statusText: res.statusText,
			headers: res.headers,
		});
	} catch {
		return res; // 读失败（流已坏）也原样返回，交给上层兜底
	}
}

export interface MatchResult {
	res: Response | undefined;
	from: From;
}

export interface MatchOpts {
	/** 是否允许导航回落到 /index.html */
	navFallback?: boolean;
	/** 只查内存，不碰磁盘 */
	memoryOnly?: boolean;
}

/**
 * Cache First 快速路径：
 * 1) 内存 LRU 命中 → 零 IO
 * 2) Cache API 命中 → 异步回填内存
 * 3) 导航请求：候选并行查
 */
export async function cacheMatch(
	cache: Cache,
	url: URL,
	req: ReqLike,
	dest: string,
	opts: MatchOpts = {},
): Promise<MatchResult> {
	const key = cacheKeyOf(url, dest);
	const ignoreSearch = ignoreSearchFor(url, dest);
	const cOpts: CacheQueryOptions = {
		ignoreVary: MATCH_IGNORE_VARY,
		ignoreSearch,
	};

	// ① 内存层
	// 接口类（destination=empty）也查内存，用「静态资源」身份查：
	// 同一 CSS 先被 <link> 以 style 缓存，之后脚本 fetch() 以 empty 再取一次时不应绕过缓存。
	const probe = [dest, "script", "style", "font", "image", "document"].find(
		memApplies,
	);
	if (probe) {
		const e = memGet(cacheKeyOf(url, probe));
		if (e) return { res: memToResponse(e), from: "memory" };
	}

	if (opts.memoryOnly) return { res: undefined, from: "miss" };

	const allowNav = req.mode === "navigate" && opts.navFallback === true;

	if (!allowNav) {
		const hit = await cache.match(key, cOpts);
		if (hit) {
			memFeed(key, hit, dest); // 不 await
			const out = MATERIALIZE_DESTS.has(dest) ? await materializeHit(hit) : hit;
			return { res: out, from: "cache" };
		}
		return { res: undefined, from: "miss" };
	}

	// ② 导航回落：精确 key 优先，命中即返回（不会把别的页面当成首页）
	const results = await Promise.all([
		cache.match(key, cOpts),
		...NAV_CANDIDATES.map((p) => cache.match(absUrl(p), cOpts)),
	]);
	const direct = results[0];
	const others = results.slice(1);
	const hit = direct || others.find(Boolean);
	if (hit) {
		const hitKey = direct
			? key
			: absUrl(NAV_CANDIDATES[others.indexOf(hit as Response)]);
		memFeed(hitKey, hit, "document");
		return {
			res: await materializeHit(hit),
			from: direct ? "cache" : "nav-fallback",
		};
	}
	return { res: undefined, from: "miss" };
}

/** 在线导航是否允许回落首页：默认否，保住 404 语义 */
export function navFallbackAllowed(url: URL): boolean {
	if (!NAV_FALLBACK_ONLINE) return false;
	if (NAV_FALLBACK_SKIP_IF_HAS_EXTENSION && hasExtension(url.pathname))
		return false;
	return true;
}

export async function offlineResponse(req: ReqLike): Promise<Response> {
	if (req.mode === "navigate" && NAV_FALLBACK_OFFLINE) {
		const cache = await getCache();
		for (const p of NAV_CANDIDATES) {
			const hit = await cache.match(absUrl(p));
			if (hit) return hit;
		}
	}
	return new Response("offline", {
		status: 503,
		statusText: "Service Unavailable",
	});
}

/* ==================== 响应头注入 + 诊断 ==================== */

/**
 * 一次性完成：_headers 注入 + 诊断头。
 * 无 extra 且诊断关闭时直接返回原对象，避免每个请求都拷贝 Headers。
 */
export function finalize(
	res: Response,
	href: string,
	from: From,
	ms: number,
): Response {
	if (res.type === "opaque") return res;
	const extra = MANUAL_HEADERS_ENABLED ? headersForUrl(href) : null;
	const needDebug = DEBUG_HEADER && !res.headers.has("X-SW-From");
	if ((!extra || !extra.length) && !needDebug) return res;

	const h = new Headers(res.headers);
	if (extra && extra.length) {
		for (const [k, v] of extra) {
			if (MANUAL_HEADERS_OVERRIDE || !h.has(k)) h.set(k, v);
		}
	}
	if (needDebug) {
		h.set("X-SW-From", from);
		h.set("X-SW-Time", String(ms));
	}
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers: h,
	});
}

/** 应用清单里的 status=xxx pragma */
export function applyPragmaStatus(
	res: Response,
	status: number | null,
): Response {
	if (status == null || res.status === status || res.type === "opaque")
		return res;
	const h = new Headers(res.headers);
	return new Response(res.body, {
		status,
		statusText: statusTextFor(status),
		headers: h,
	});
}

export { CACHEABLE_DESTINATIONS, isHtml };

/* ==================== 跨源 opaque（no-cors 图片） ==================== */

interface OpaqueIdxEntry {
	url: string;
	ts: number;
}

let opaqueLock: Promise<unknown> = Promise.resolve();

function withOpaqueLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = opaqueLock.then(fn, fn);
	opaqueLock = run.catch(() => undefined);
	return run;
}

async function readOpaqueIndex(): Promise<OpaqueIdxEntry[]> {
	const v = await metaGetJSON<OpaqueIdxEntry[]>(OPAQUE_INDEX_KEY);
	return Array.isArray(v) ? v : [];
}

async function writeOpaqueIndex(idx: OpaqueIdxEntry[]): Promise<void> {
	await metaPutJSON(OPAQUE_INDEX_KEY, idx);
}

/** 原样存储 opaque 响应：不碰 headers/body/url */
export async function putOpaque(
	cache: Cache,
	key: string,
	res: Response,
): Promise<boolean> {
	try {
		await cache.put(key, res);
	} catch {
		return false; // 配额不足等
	}
	await writeTtl(key, OPAQUE_TTL_MS);
	await withOpaqueLock(async () => {
		const idx = await readOpaqueIndex();
		const i = idx.findIndex((e) => e.url === key);
		if (i >= 0) idx.splice(i, 1);
		idx.push({ url: key, ts: Date.now() });
		while (idx.length > OPAQUE_MAX_ENTRIES) {
			const old = idx.shift();
			if (!old) break;
			await cache.delete(old.url).catch(() => false);
			await deleteTtl(old.url);
		}
		await writeOpaqueIndex(idx);
	});
	return true;
}

export async function opaqueIndex(): Promise<OpaqueIdxEntry[]> {
	return readOpaqueIndex();
}

const OPAQUE_INIT: RequestInit = {
	mode: "no-cors",
	credentials: "omit",
	cache: "default",
};

async function revalidateOpaque(key: string): Promise<void> {
	const cache = await getCache();
	try {
		const res = await scheduledFetch(
			key,
			pOf(OPAQUE_REVALIDATE_PRIORITY),
			OPAQUE_INIT,
			QUEUE_TIMEOUT_MS,
		);
		if (res && (res.ok || res.type === "opaque"))
			await putOpaque(cache, key, res);
	} catch {
		/* 后台更新失败无所谓 */
	}
}

export interface FetchCtx {
	clientId: string;
	waitUntil: (p: Promise<unknown>) => void;
}

export async function handleOpaque(
	ctx: FetchCtx,
	url: URL,
	priority: number,
): Promise<Response> {
	const key = url.href;
	const cache = await getCache();

	const [hit, expires] = await Promise.all([cache.match(key), readTtl(key)]);

	if (hit && expires > Date.now()) return hit; // 新鲜
	if (hit) {
		// 跨源：即使本源挂了也照常返回旧图；只有浏览器层面 offline 才停
		if (!isOnline()) return hit;
		if (OPAQUE_STALE_WHILE_REVALIDATE) {
			ctx.waitUntil(revalidateOpaque(key));
			return hit;
		}
		await cache.delete(key).catch(() => false);
		await deleteTtl(key);
	}

	// 跨源资源：本源不可达也照样尝试加载（CDN 通常独立于本站存活）
	if (!isReachable(url.origin))
		return new Response("", { status: 504, statusText: "Gateway Timeout" });

	try {
		const res = await scheduledFetch(
			key,
			priority,
			OPAQUE_INIT,
			priority >= P.LOW ? QUEUE_TIMEOUT_MS : 0,
		);
		markNetOk(url.origin);
		if (res && (res.ok || res.type === "opaque"))
			ctx.waitUntil(putOpaque(cache, key, res.clone()));
		return res;
	} catch {
		markNetFail(url.origin);
		if (hit) return hit;
		return new Response("", { status: 504, statusText: "Gateway Timeout" });
	}
}

/* ==================== 静态路由（消除 SW 唤醒税） ==================== */
/**
 * A 档：Safari 27+ / Chrome 123+ 用 InstallEvent.addRoutes() 声明式路由，
 *       浏览器直接命中 Cache Storage，连 fetch 事件都不派发。
 * B 档：更老的浏览器 —— 这些请求干脆不 respondWith()，交给浏览器原生 HTTP 缓存。
 */

type RouterSource =
	| "network"
	| "cache"
	| "fetch-event"
	| "race-network-and-fetch-handler"
	| { cacheName: string };
interface RouterRule {
	condition: Record<string, unknown>;
	source: RouterSource;
}
type InstallEventWithRoutes = ExtendableEvent & {
	addRoutes?: (rules: RouterRule | RouterRule[]) => Promise<void>;
};

const staticRoutesReady = false;
const staticMatchers = STATIC_ROUTING_PATHNAMES.map(prefixMatcher);
export const matchesStaticPath = (pathname: string): boolean =>
	staticMatchers.some((m) => m(pathname));
export const isStaticRoutesReady = (): boolean => staticRoutesReady;

type URLPatternCtor = new (init: string | { pathname?: string }) => unknown;
const URLPatternCtor: URLPatternCtor | undefined = (
	globalThis as { URLPattern?: URLPatternCtor }
).URLPattern;

export function registerStaticRoutes(event: ExtendableEvent): boolean {
	if (!STATIC_ROUTING_ENABLED) return false;
	const ev = event as InstallEventWithRoutes;
	if (typeof ev.addRoutes !== "function" || !URLPatternCtor) return false;

	const cacheName = STATIC_ROUTING_CACHE_NAME || CACHE_NAME;
	const rules: RouterRule[] = [];
	const push = (rule: RouterRule): void => {
		try {
			const up = rule.condition.urlPattern;
			if (up) new URLPatternCtor(up as { pathname?: string }); // 自检，避免整批被拒
			rules.push(rule);
		} catch {
			/* 跳过非法规则 */
		}
	};
	for (const p of STATIC_ROUTING_PATHNAMES) {
		push({
			condition: { urlPattern: { pathname: p }, requestMethod: "get" },
			source: { cacheName },
		});
	}
	for (const d of STATIC_ROUTING_DESTINATIONS || []) {
		push({
			condition: { requestDestination: d, requestMethod: "get" },
			source: { cacheName },
		});
	}
	if (!rules.length) return false;
	try {
		const r = ev.addRoutes(rules); // 内部已延长 install 生命周期
		if (r && typeof r.catch === "function") r.catch(() => undefined);
		return true;
	} catch {
		return false;
	}
}

/** B 档：老浏览器是否该对不可变资源放行（不 respondWith） */
export function shouldBypassStatic(
	url: URL,
	dest: string,
	acceptHtml: boolean,
): boolean {
	return (
		STATIC_ROUTING_ENABLED &&
		!staticRoutesReady &&
		STATIC_ROUTING_PASSTHROUGH_WHEN_UNSUPPORTED &&
		url.origin === ORIGIN &&
		!acceptHtml &&
		dest !== "document" &&
		matchesStaticPath(url.pathname) &&
		(!STATIC_ROUTING_REQUIRE_ONLINE || isReachable(url.origin))
	);
}

/* ==================== 杂项 ==================== */

export { fetchWithTimeout, getMeta, sw };
