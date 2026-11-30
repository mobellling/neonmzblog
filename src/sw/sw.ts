// Service Worker（Workbox 版）
// 生成流程见 scripts/postbuild/generate-sw.mjs：
//   esbuild 打包本文件 → workbox-build.injectManifest 把 self.__WB_MANIFEST
//   替换成带 revision 的预缓存清单 → dist/sw.js
//
// 类型说明：lib.webworker 的全局声明会被第三方 .d.ts 部分增强（skipLibCheck 掩盖），
// 直接用 ServiceWorkerGlobalScope/FetchEvent 会得到缺成员的假类型，
// 所以这里全部按实际用到的成员做最小结构化类型。
import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { matchPrecache, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst } from "workbox-strategies";

interface SWActivateEvent {
	waitUntil(promise: Promise<unknown>): void;
}

interface SWMessageEvent {
	readonly data?: { type?: string; lang?: string };
	readonly source?: { id?: string; postMessage(message: unknown): void };
}

interface SWFetchEvent {
	readonly clientId: string | null | undefined;
	waitUntil(promise: Promise<unknown>): void;
}

interface SWGlobal {
	location: { href: string; origin: string };
	navigator: { onLine: boolean };
	clients: { claim(): Promise<void> };
	addEventListener(
		type: "activate",
		listener: (event: SWActivateEvent) => void,
	): void;
	addEventListener(
		type: "message",
		listener: (event: SWMessageEvent) => void,
	): void;
}

interface PrecacheEntryLike {
	url: string;
	revision?: string;
}

interface OpaqueIndexEntry {
	url: string;
	ts: number;
}

interface ResolvedLang {
	lang: string;
	path: string;
	fallback: boolean;
}

const sw = self as unknown as SWGlobal;
const CACHE_META = "neonmz-meta-v1"; // 语言等元数据
const CACHE_RUNTIME = "neonmz-runtime-v1"; // 非预缓存资源的按需缓存
const CACHE_OPAQUE = "neonmz-opaque-v1"; // 跨源 opaque 图片
const LANG_KEY = "/__lang__.txt";
const OLD_CACHES = ["app-static-v1", "app-meta-v1"]; // sw-ts 时代的旧缓存
const ERROR_PAGE_RE = /^\/http\/(\d{3})\/([^/]+)\/index\.html$/;
const DEFAULT_LANG = "en";
const OPAQUE_TTL_MS = 600 * 1000;
const OPAQUE_MAX_ENTRIES = 100;
const OPAQUE_INDEX_KEY = "/__opaque_index__.json";
const TTL_PREFIX = "/__ttl__/";
const OPAQUE_INIT: RequestInit = { mode: "no-cors", credentials: "omit" };

/** postbuild 的 injectManifest 会替换这个占位符 */
function readWbManifest(): PrecacheEntryLike[] {
	return (self as unknown as { __WB_MANIFEST: PrecacheEntryLike[] })
		.__WB_MANIFEST;
}
const manifest = readWbManifest();
precacheAndRoute(manifest);

/** 预缓存 URL 集合（归一化成 pathname，供目录 URL 解析用） */
const precachePaths = new Set(
	manifest.map((e) => new URL(e.url, sw.location.href).pathname),
);

/**
 * 把页面 URL 解析成预缓存清单里的真实 key。
 * /archive/ → /archive/index.html；/about → /about/index.html 或 /about.html。
 * 这是防止「预缓存的 index.html 永远不被导航命中」的关键。
 */
function resolvePage(pathname: string): string | null {
	if (precachePaths.has(pathname)) return pathname;
	if (pathname.endsWith("/")) {
		const withIndex = `${pathname}index.html`;
		return precachePaths.has(withIndex) ? withIndex : null;
	}
	const lastSeg = pathname.slice(pathname.lastIndexOf("/") + 1);
	if (lastSeg.includes(".")) return null; // 带扩展名的不是目录
	for (const k of [`${pathname}/index.html`, `${pathname}.html`]) {
		if (precachePaths.has(k)) return k;
	}
	return null;
}

/* ============================ 多语言错误页 ============================ */

const normalizeLang = (v: unknown): string => {
	const s = String(v ?? "")
		.trim()
		.toLowerCase();
	return /^[a-z0-9_-]{1,16}$/.test(s) ? s : DEFAULT_LANG;
};

let langLoaded = false;
let lastLang = DEFAULT_LANG;
const clientLangs = new Map<string, string>();

/** 语言持久化在 Cache Storage 里，SW 进程被回收后仍能恢复 */
async function persistedLang(): Promise<string> {
	if (langLoaded) return lastLang;
	langLoaded = true;
	try {
		const meta = await caches.open(CACHE_META);
		const res = await meta.match(LANG_KEY);
		if (res) lastLang = normalizeLang(await res.text()) || lastLang;
	} catch {
		/* noop */
	}
	return lastLang;
}

function langFor(clientId: string | null | undefined): string {
	return (clientId && clientLangs.get(clientId)) || lastLang;
}

async function setLang(lang: unknown, clientId?: string): Promise<string> {
	const l = normalizeLang(lang);
	lastLang = l;
	langLoaded = true;
	if (clientId) clientLangs.set(clientId, l);
	try {
		const meta = await caches.open(CACHE_META);
		await meta.put(LANG_KEY, new Response(l));
	} catch {
		/* noop */
	}
	return l;
}

let langIndex: Record<string, string[]> | null = null;
/** 从预缓存清单里抽出每个 status 实际存在的语言目录 */
function buildLangIndex(): Record<string, string[]> {
	if (langIndex) return langIndex;
	const idx: Record<string, string[]> = Object.create(null);
	for (const p of precachePaths) {
		const m = ERROR_PAGE_RE.exec(p);
		if (!m) continue;
		const statusKey = m[1];
		if (!idx[statusKey]) idx[statusKey] = [];
		idx[statusKey].push(m[2]);
	}
	langIndex = idx;
	return idx;
}

/**
 * 把页面上报的语言解析成清单里真实存在的语言目录：
 * 精确 → 规范写法（zh_cn ≡ zh-CN ≡ zh-cn）→ 同语系（zh → zh-cn/zh-tw）→ 默认语言 → 任取一个。
 * 一个语言目录都没有时返回 null。
 */
function resolveLang(status: number, wanted: unknown): ResolvedLang | null {
	const index = buildLangIndex();
	const available = index[String(status)] || [];
	if (!available.length) return null;

	const canon = String(wanted ?? "")
		.trim()
		.toLowerCase()
		.replace(/[_\s]+/g, "-");
	const norm = (s: string): string => s.toLowerCase().replace(/[_\s]+/g, "-");

	const hit = available.find((a) => a === canon || norm(a) === canon);
	if (hit)
		return {
			lang: hit,
			path: `/http/${status}/${hit}/index.html`,
			fallback: false,
		};

	const family = available.filter(
		(a) => norm(a).split("-")[0] === canon.split("-")[0],
	);
	if (family.length) {
		const region = canon.split("-")[1];
		const better = region
			? family.find((a) => norm(a).split("-")[1] === region)
			: undefined;
		const pick = better ?? family[0];
		return {
			lang: pick,
			path: `/http/${status}/${pick}/index.html`,
			fallback: false,
		};
	}

	const defHit = available.find((a) => norm(a) === norm(DEFAULT_LANG));
	if (defHit)
		return {
			lang: defHit,
			path: `/http/${status}/${defHit}/index.html`,
			fallback: true,
		};

	return {
		lang: available[0],
		path: `/http/${status}/${available[0]}/index.html`,
		fallback: true,
	};
}

/**
 * 取本地化的错误页。
 * 非导航请求（脚本/CSS 404）保持严格：语言带 fallback 时返回 null，调用方原样透传。
 */
async function getErrorPage(
	status: number,
	clientId: string | null | undefined,
	isNavigation: boolean,
): Promise<Response | null> {
	const wanted = clientId ? langFor(clientId) : await persistedLang();
	const primary = resolveLang(status, wanted);
	if (!primary) return null;
	if (!isNavigation && primary.fallback) return null;

	const candidates: ResolvedLang[] = [primary];
	for (const l of buildLangIndex()[String(status)] || []) {
		const r = resolveLang(status, l);
		if (r && !candidates.some((c) => c.path === r.path)) candidates.push(r);
	}

	for (const c of candidates) {
		const cached = await matchPrecache(
			new URL(c.path, sw.location.href).href,
		).catch(() => undefined);
		if (!cached) continue;
		const body = await cached.clone().arrayBuffer();
		const headers = new Headers(cached.headers);
		headers.set("content-type", "text/html; charset=utf-8");
		headers.set("x-sw-lang", c.lang);
		return new Response(body, {
			status,
			statusText: cached.statusText,
			headers,
		});
	}
	return null;
}

/* ============================ 导航 ============================ */

/** 离线 / 网络失败时的兜底：回预缓存的首页 */
async function offlineFallback(): Promise<Response> {
	const key = resolvePage("/");
	if (key) {
		const res = await matchPrecache(new URL(key, sw.location.href).href).catch(
			() => undefined,
		);
		if (res) return res;
	}
	return new Response("offline", {
		status: 503,
		statusText: "Service Unavailable",
	});
}

async function handleNavigation(
	event: SWFetchEvent,
	request: Request,
): Promise<Response> {
	const url = new URL(request.url);
	const key = resolvePage(url.pathname);
	if (key) {
		const res = await matchPrecache(new URL(key, sw.location.href).href).catch(
			() => undefined,
		);
		if (res) return res;
	}

	if (!sw.navigator.onLine) return offlineFallback();

	let res: Response;
	try {
		res = await fetch(request);
	} catch {
		return offlineFallback();
	}

	// 异常状态 → 本地化错误页（保持原始状态码）
	if (res.status >= 400 && res.status <= 599) {
		const page = await getErrorPage(res.status, event.clientId, true);
		if (page) return page;
	}
	return res;
}

registerRoute(
	({ request }) =>
		request.mode === "navigate" ||
		/text\/html/i.test(request.headers.get("accept") || ""),
	({ event, request }) =>
		handleNavigation(event as unknown as SWFetchEvent, request),
);

/* ============================ 同源静态资源 ============================ */

// /_astro/* 自带内容哈希，其余同源文件也只增不改，CacheFirst 即可。
// 预缓存命中的 URL 会被 workbox-precaching 的路由优先接管，走不到这里。
registerRoute(
	({ request, url }) =>
		url.origin === sw.location.origin &&
		request.mode !== "navigate" &&
		!/text\/html/i.test(request.headers.get("accept") || "") &&
		!request.headers.has("range"),
	new CacheFirst({
		cacheName: CACHE_RUNTIME,
		plugins: [new CacheableResponsePlugin({ statuses: [200] })],
	}),
);

/* ============================ 跨源 opaque 图片 ============================ */

// 表情图、计数器这类 no-cors 图片（响应 status 为 0）。
// 逐条移植 sw-ts 的 handleOpaque/putOpaque：
//   - TTL 600s 内纯缓存命中（SWR 会每次都发 revalidate，不采用）
//   - 过期 → 先返回旧的，后台刷新
//   - 离线 → 有旧的就给旧的，没有则 504
//   - 个别 URL 的 cache.put 失败（如 302 跳转）→ 图片照常返回给页面，只是不进缓存
let opaqueLock: Promise<unknown> = Promise.resolve();

async function withOpaqueLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = opaqueLock.then(fn, fn);
	opaqueLock = run.catch(() => undefined);
	return run;
}

async function readTtl(key: string): Promise<number> {
	try {
		const meta = await caches.open(CACHE_META);
		const res = await meta.match(TTL_PREFIX + key);
		const n = res ? Number(await res.text()) : 0;
		return Number.isFinite(n) ? n : 0;
	} catch {
		return 0;
	}
}

async function writeTtl(key: string, ms: number): Promise<void> {
	try {
		const meta = await caches.open(CACHE_META);
		await meta.put(TTL_PREFIX + key, new Response(String(Date.now() + ms)));
	} catch {
		/* noop */
	}
}

async function readOpaqueIndex(): Promise<OpaqueIndexEntry[]> {
	try {
		const meta = await caches.open(CACHE_META);
		const res = await meta.match(OPAQUE_INDEX_KEY);
		const v = res ? JSON.parse(await res.text()) : [];
		return Array.isArray(v) ? v : [];
	} catch {
		return [];
	}
}

async function writeOpaqueIndex(idx: OpaqueIndexEntry[]): Promise<void> {
	try {
		const meta = await caches.open(CACHE_META);
		await meta.put(OPAQUE_INDEX_KEY, new Response(JSON.stringify(idx)));
	} catch {
		/* noop */
	}
}

/** opaque 响应原样存储；个别 URL 的 put 被浏览器拒绝时静默放弃 */
async function putOpaque(
	cache: Cache,
	key: string,
	res: Response,
): Promise<boolean> {
	try {
		await cache.put(key, res);
	} catch {
		return false;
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
			await writeTtl(old.url, 0);
		}
		await writeOpaqueIndex(idx);
	});
	return true;
}

async function revalidateOpaque(key: string): Promise<void> {
	const cache = await caches.open(CACHE_OPAQUE);
	try {
		const res = await fetch(key, { ...OPAQUE_INIT, cache: "no-cache" });
		if (res && (res.ok || res.type === "opaque"))
			await putOpaque(cache, key, res);
	} catch {
		/* 后台刷新失败无所谓 */
	}
}

async function handleOpaque(
	event: SWFetchEvent,
	request: Request,
): Promise<Response> {
	const key = new URL(request.url).href;
	const cache = await caches.open(CACHE_OPAQUE);

	const hit = await cache.match(key).catch(() => undefined);
	const expires = await readTtl(key);

	if (hit && expires > Date.now()) return hit; // TTL 内：纯缓存，不发任何请求
	if (hit) {
		if (!sw.navigator.onLine) return hit; // 离线：宁可给旧的
		event.waitUntil(revalidateOpaque(key)); // 过期：先回旧的，后台刷新
		return hit;
	}

	try {
		const res = await fetch(key, OPAQUE_INIT);
		if (res && (res.ok || res.type === "opaque")) {
			event.waitUntil(putOpaque(cache, key, res.clone()));
		}
		return res;
	} catch {
		if (hit) return hit;
		return new Response("", { status: 504, statusText: "Gateway Timeout" });
	}
}

registerRoute(
	({ request, url }) =>
		url.origin !== sw.location.origin &&
		request.destination === "image" &&
		/^https?:$/.test(url.protocol),
	({ event, request }) =>
		handleOpaque(event as unknown as SWFetchEvent, request),
);

/* ============================ 消息 ============================ */

sw.addEventListener("message", (event) => {
	const data = event.data || {};
	if (data.type === "sw:lang" && data.lang) {
		const source = event.source;
		void setLang(data.lang, source?.id).then((lang) => {
			source?.postMessage({ type: "sw:lang", lang, clientId: source?.id });
		});
	}
});

/* ============================ 生命周期 ============================ */

sw.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			// 迁移 sw-ts 时代持久化的语言设置，然后清掉旧缓存
			try {
				const old = await caches.open("app-meta-v1");
				const res = await old.match(LANG_KEY);
				if (res) {
					const v = normalizeLang(await res.text());
					if (v) {
						lastLang = v;
						langLoaded = true;
					}
				}
			} catch {
				/* noop */
			}
			for (const name of await caches.keys()) {
				if (OLD_CACHES.includes(name)) await caches.delete(name);
			}
			// 直接调 clients.claim()：clientsClaim() 是注册 activate 监听器的包装，
			// 在已经触发的 activate 事件里异步调用会错过分发时机
			await sw.clients.claim();
		})(),
	);
});
