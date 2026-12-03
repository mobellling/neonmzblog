/// <reference lib="webworker" />
/* ==========================================================================
 * sw.ts —— Service Worker 入口
 *
 * 由 ../packages/sw-ts 合并而来（前台优先调度 / Cache First / _hash 清单增量更新 /
 * _headers 注入 / 多语言路由与错误页 / manifestOnly / 安全拦截）。
 * 构建流程见 scripts/postbuild/generate-sw.mjs：
 *   vite（terser，配置见根目录 vite.sw.config.ts）打包本文件 → dist/sw.js（IIFE），
 *   postbuild 再生成 dist/_hash 清单。
 * ========================================================================== */

import { LOCKED_RESOURCE_ROUTE } from "../utils/locked-asset-format";
import {
	CACHE_NAME,
	CLAIM_ON_ACTIVATE,
	MANIFEST_ONLY_ENABLED,
	META_CACHE_NAME,
	OPAQUE_DESTINATIONS,
	OPAQUE_ENABLED,
	PRECACHE_ALL_ON_INSTALL,
	PRECACHE_FILL_MISSING_ON_ACTIVATE,
	routing,
} from "./config";
import {
	broadcast,
	getCache,
	MANIFEST_PATH,
	mark,
	ORIGIN,
	perf,
	sw,
} from "./core";
import { handleManifestMiss, handleSameOrigin } from "./handlers";
import { ensureHeaderRules } from "./headers";
import { currentLang, prefetchErrorPages } from "./lang";
import { fillMissing, onManifestChange, sync, warmMemory } from "./manifest";
import { serveLockedAsset } from "./locked-assets";
import { onMessage } from "./messages";
import { priorityOf } from "./net";
import { handleRouting } from "./routing";
import { guard } from "./security";
import {
	handleOpaque,
	isStaticRoutesReady,
	matchesStaticPath,
	registerStaticRoutes,
	shouldBypassStatic,
} from "./serve";

/* ============================ 导航触发的兜底同步 ============================ */
/**
 * sw.js 与内容无关（内容清单在 /_hash），纯内容更新不会触发 install，
 * 更新只能靠运行时 sync。原版用 SW 内部 setTimeout 定时 sync —— 但 timer
 * 不延长 SW 生命周期，SW 空闲约 30s 即被浏览器终止，timer 永远等不到触发；
 * 而页面 JS 又可能因旧资源失效挂掉、发不出 sw:sync 消息，sync 就彻底停摆。
 *
 * 改为事件驱动：每次导航请求兜底触发一次（限流），生命周期由 waitUntil 保证，
 * 不依赖页面 JS 存活。页面侧的 register 仍会在注册时 / 每 60s（可见时）/ 网络恢复时
 * 主动 postMessage sw:sync，两者互补。
 */
const NAV_SYNC_INTERVAL_MS: number = 30 * 1000;
let lastNavSync = 0;

function maybeSyncOnNavigation(event: ExtendableEvent): void {
	const now = Date.now();
	if (now - lastNavSync < NAV_SYNC_INTERVAL_MS) return;
	lastNavSync = now;
	event.waitUntil(
		sync({ mode: "background" }).catch(() => undefined) as Promise<void>,
	);
}

async function cleanupOldCaches(): Promise<void> {
	const keep = new Set([CACHE_NAME, META_CACHE_NAME]);
	const names = await caches.keys();
	await Promise.all(
		names
			.filter(
				(n) =>
					!keep.has(n) &&
					// 本管线的旧版本
					(n.startsWith("app-static-") ||
						n.startsWith("app-meta-") ||
						// Workbox 时代的缓存（neonmz-meta/runtime/opaque-v1、workbox-precache-*）
						n.startsWith("neonmz-") ||
						n.startsWith("workbox-")),
			)
			.map((n) => caches.delete(n)),
	);
}

/* ============================ install ============================ */

sw.addEventListener("install", (event) => {
	// 必须在 install 处理器里同步调用：规则属于这个 SW 版本，装完就不能改了
	registerStaticRoutes(event);
	event.waitUntil(
		(async () => {
			await getCache();
			await sync({ mode: PRECACHE_ALL_ON_INSTALL ? "install" : "background" });
			if (!PRECACHE_ALL_ON_INSTALL) await warmMemory();
			await ensureHeaderRules();
		})(),
	);
});

/* ============================ activate ============================ */

sw.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			await cleanupOldCaches();
			if (CLAIM_ON_ACTIVATE) await sw.clients.claim();
			await sync({ mode: "background" });
			if (PRECACHE_FILL_MISSING_ON_ACTIVATE) await fillMissing();
			await prefetchErrorPages(currentLang());
			await ensureHeaderRules();
			await warmMemory();
		})(),
	);
});

/* ============================ fetch ============================ */

sw.addEventListener("fetch", (event) => {
	const req = event.request;
	const url = new URL(req.url);
	if (url.origin === ORIGIN && url.pathname.startsWith(LOCKED_RESOURCE_ROUTE)) {
		if (req.method === "GET" || req.method === "HEAD") event.respondWith(serveLockedAsset(event, url));
		return;
	}
	if (req.method !== "GET") return;
	if (!/^https?:$/.test(url.protocol)) return;
	const pathname = url.pathname;
	if (pathname === MANIFEST_PATH) return; // 清单本身不走缓存策略
	if (pathname.endsWith("/sw.js")) return;
	if (req.headers.has("range")) return; // 分片请求（音视频）放行

	// Swup / SPA 用 fetch() 拉 HTML 时 destination 是 empty，这里也要接管
	const acceptHtml = /text\/html/i.test(req.headers.get("accept") || "");
	const dest = acceptHtml ? "document" : String(req.destination);

	// 导航请求兜底触发一次限流 sync（不依赖页面 JS 存活）
	if (req.mode === "navigate") maybeSyncOnNavigation(event);

	// —— 安全判定：必须在缓存/网络之前，否则缓存里已有的恶意脚本会被直接命中 ——
	const blocked = guard(event, url, dest);
	if (blocked) {
		event.respondWith(blocked);
		return;
	}

	// B 档：老浏览器 —— 不可变资源完全不接管，交给浏览器原生 HTTP 缓存
	// 同源且开启 manifestOnly / routing 时不走 B 档：否则规范化与语言劫持会被原生缓存绕过
	const skipBypass =
		url.origin === ORIGIN && (MANIFEST_ONLY_ENABLED || routing.enabled);
	if (!skipBypass && shouldBypassStatic(url, dest, acceptHtml)) {
		mark("bypass", 0, req.url, req.destination);
		return; // ← 故意不 respondWith
	}

	const ctx = {
		clientId: event.clientId,
		waitUntil: (p: Promise<unknown>) => event.waitUntil(p as Promise<void>),
	};

	let p: Promise<Response>;
	if (url.origin === ORIGIN) {
		// 顺序：URL 规范化 / 多语言劫持 → 「清单即全部」404 → 正常缓存+网络
		p = (async () => {
			const routed = await handleRouting(ctx, url, req, dest, acceptHtml);
			if (routed) return routed;
			const miss = await handleManifestMiss(
				ctx,
				url,
				dest,
				req.mode === "navigate" || acceptHtml,
			);
			return miss || handleSameOrigin(ctx, url, req);
		})();
	} else if (OPAQUE_ENABLED && OPAQUE_DESTINATIONS.indexOf(dest) >= 0) {
		p = handleOpaque(
			ctx,
			url,
			priorityOf({ request: req, clientId: event.clientId }),
		);
	} else {
		return; // 其余跨域请求交给浏览器
	}

	event.respondWith(p);
});

/* ============================ message ============================ */

sw.addEventListener("message", (event) => {
	if (event.data?.type === "locked-resource-ping") {
		event.ports[0]?.postMessage(true);
		return;
	}
	onMessage(event);
});

/* ============================ 联动 ============================ */

// 清单变化后重载 _headers 规则（_headers 本身被 _hash 索引）
onManifestChange(() => {
	void ensureHeaderRules();
});

export { broadcast, isStaticRoutesReady, matchesStaticPath, perf };
