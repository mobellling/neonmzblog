/* eslint-disable no-restricted-globals */
// Service Worker（Workbox 版）
// 生成流程见 scripts/postbuild/generate-sw.mjs：
//   esbuild 打包本文件 → workbox-build.injectManifest 把 self.__WB_MANIFEST
//   替换成带 revision 的预缓存清单 → dist/sw.js

import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { ExpirationPlugin } from "workbox-expiration";
import { matchPrecache, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, StaleWhileRevalidate } from "workbox-strategies";

const CACHE_META = "neonmz-meta-v1"; // 语言等元数据
const CACHE_RUNTIME = "neonmz-runtime-v1"; // 非预缓存资源的按需缓存
const CACHE_OPAQUE = "neonmz-opaque-v1"; // 跨源 opaque 图片
const LANG_KEY = "/__lang__.txt";
const OLD_CACHES = ["app-static-v1", "app-meta-v1"]; // sw-ts 时代的旧缓存
const ERROR_PAGE_RE = /^\/http\/(\d{3})\/([^/]+)\/index\.html$/;
const DEFAULT_LANG = "en";

/* ============================ 预缓存 ============================ */

const manifest = self.__WB_MANIFEST;
precacheAndRoute(manifest);

/** 预缓存 URL 集合（归一化成 pathname，供目录 URL 解析用） */
const precachePaths = new Set(
	manifest.map((e) => new URL(e.url, self.location.href).pathname),
);

/**
 * 把页面 URL 解析成预缓存清单里的真实 key。
 * /archive/ → /archive/index.html；/about → /about/index.html 或 /about.html。
 * 这是防止「预缓存的 index.html 永远不被导航命中」的关键。
 */
function resolvePage(pathname) {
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

const normalizeLang = (v) => {
	const s = String(v ?? "")
		.trim()
		.toLowerCase();
	return /^[a-z0-9_-]{1,16}$/.test(s) ? s : DEFAULT_LANG;
};

let langLoaded = false;
let lastLang = DEFAULT_LANG;
const clientLangs = new Map();

/** 语言持久化在 Cache Storage 里，SW 进程被回收后仍能恢复 */
async function persistedLang() {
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

function langFor(clientId) {
	return (clientId && clientLangs.get(clientId)) || lastLang;
}

async function setLang(lang, clientId) {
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

let langIndex = null;
/** 从预缓存清单里抽出每个 status 实际存在的语言目录 */
function buildLangIndex() {
	if (langIndex) return langIndex;
	const idx = Object.create(null);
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
function resolveLang(status, wanted) {
	const index = buildLangIndex();
	const available = index[String(status)] || [];
	if (!available.length) return null;

	const canon = String(wanted ?? "")
		.trim()
		.toLowerCase()
		.replace(/[_\s]+/g, "-");
	const norm = (s) => s.toLowerCase().replace(/[_\s]+/g, "-");

	let hit = available.find((a) => a === canon || norm(a) === canon);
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
		hit = region
			? family.find((a) => norm(a).split("-")[1] === region)
			: family[0];
		return {
			lang: hit,
			path: `/http/${status}/${hit}/index.html`,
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
async function getErrorPage(status, clientId, isNavigation) {
	const wanted = clientId ? langFor(clientId) : await persistedLang();
	const primary = resolveLang(status, wanted);
	if (!primary) return null;
	if (!isNavigation && primary.fallback) return null;

	const candidates = [primary];
	for (const l of buildLangIndex()[String(status)] || []) {
		const r = resolveLang(status, l);
		if (r && !candidates.some((c) => c.path === r.path)) candidates.push(r);
	}

	for (const c of candidates) {
		const cached = await matchPrecache(
			new URL(c.path, self.location.href),
		).catch(() => undefined);
		if (!cached) continue;
		const body = await cached.clone().arrayBuffer();
		const headers = new Headers(cached.headers);
		headers.set("content-type", "text/html; charset=utf-8");
		headers.set("x-sw-lang", c.lang || "");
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
async function offlineFallback() {
	const key = resolvePage("/");
	if (key) {
		const res = await matchPrecache(new URL(key, self.location.href)).catch(
			() => undefined,
		);
		if (res) return res;
	}
	return new Response("offline", {
		status: 503,
		statusText: "Service Unavailable",
	});
}

async function handleNavigation({ request, event }) {
	const url = new URL(request.url);
	const key = resolvePage(url.pathname);
	if (key) {
		const res = await matchPrecache(new URL(key, self.location.href)).catch(
			() => undefined,
		);
		if (res) return res;
	}

	if (!self.navigator.onLine) return offlineFallback();

	let res;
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
	handleNavigation,
);

/* ============================ 同源静态资源 ============================ */

// /_astro/* 自带内容哈希，其余同源文件也只增不改，CacheFirst 即可。
// 预缓存命中的 URL 会被 workbox-precaching 的路由优先接管，走不到这里。
registerRoute(
	({ request, url }) =>
		url.origin === self.location.origin &&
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
// SWR：命中先返回（离线也照常），后台再校验；带过期与容量上限。
// 行为对齐 sw-ts 的 handleOpaque：TTL 600s + maxEntries 100 + 离线时宁可给旧的。
registerRoute(
	({ request, url }) =>
		url.origin !== self.location.origin && request.destination === "image",
	new StaleWhileRevalidate({
		cacheName: CACHE_OPAQUE,
		plugins: [
			new CacheableResponsePlugin({ statuses: [0, 200] }),
			new ExpirationPlugin({
				maxEntries: 100,
				maxAgeSeconds: 600,
				purgeOnQuotaError: true,
			}),
		],
	}),
);

/* ============================ 消息 ============================ */

self.addEventListener("message", (event) => {
	const data = event.data || {};
	if (data.type === "sw:lang" && data.lang) {
		const source = event.source;
		void setLang(data.lang, source?.id).then((lang) => {
			source?.postMessage({ type: "sw:lang", lang, clientId: source?.id });
		});
	}
});

/* ============================ 生命周期 ============================ */

self.addEventListener("activate", (event) => {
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
			await self.clients.claim();
		})(),
	);
});
