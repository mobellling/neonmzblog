/// <reference lib="webworker" />
/* ========================================================================== * messages.ts —— postMessage 接口 + 强制刷新
 * ========================================================================== */

import { LOCKED_RESOURCE_DIRECTORY, LOCKED_RESOURCE_ROUTE } from "../utils/locked-asset-format";
import {
	CACHE_NAME,
	MATCH_IGNORE_VARY,
	MEMORY_MAX_ENTRY_BYTES,
	META_CACHE_NAME,
	P,
	pOf,
	QUEUE_TIMEOUT_MS,
	routing,
	security,
} from "./config";
import {
	absUrl,
	broadcast,
	getCache,
	manifestPathOf,
	memClear,
	memDel,
	memGet,
	memSet,
	memStats,
	perf,
	resetCacheHandles,
	safeHeaders,
	sw,
	yieldTick,
} from "./core";
import { ensureHeaderRules, headerStats, reloadHeaderRules } from "./headers";
import {
	currentLang,
	defaultLangOf,
	prefetchErrorPages,
	setLang,
} from "./lang";
import {
	entryFor,
	fillMissing,
	loadStoredManifest,
	sync,
	warmMemory,
} from "./manifest";
import {
	bustUrl,
	cacheModeFor,
	canonicalKey,
	isOnline,
	markNetFail,
	markNetOk,
	netStats,
	resetOrigin,
	scheduledFetch,
	scheduler,
	setOnline,
	visibleClients,
} from "./net";
import {
	clearSecurityLog,
	getSecurityLog,
	resetSecurityRules,
	securityStats,
} from "./security";
import { cacheKeyOf, opaqueIndex, putOpaque } from "./serve";

export interface RefreshResult {
	url: string;
	ok: boolean;
	status: number;
	opaque: boolean;
	cached: boolean;
	inManifest: boolean;
	reason?: string;
}

/**
 * 强制刷新任意 URL（常用于清单外资源）：
 * - 网络请求用 forceRefreshMode（默认 reload）绕开一切缓存；若 appendCacheBuster 开启则加 _t
 * - 缓存 key 用原始 URL；opaque 响应原样存储，绝不改写
 */
export async function forceRefresh(
	urls: string[],
	options: Record<string, unknown> = {},
): Promise<RefreshResult[]> {
	const cache = await getCache();
	const priority = pOf(options.priority as string) ?? P.NORMAL;
	const queueTimeout = priority >= P.LOW ? QUEUE_TIMEOUT_MS : 0;
	const manifest = await loadStoredManifest();
	const dest = String(options.destination || "");
	const results: RefreshResult[] = [];

	await Promise.all(
		urls.map(async (raw) => {
			let u: URL;
			try {
				u = new URL(String(raw), sw.location.href);
			} catch {
				results.push({
					url: String(raw),
					ok: false,
					status: 0,
					opaque: false,
					cached: false,
					inManifest: false,
					reason: "invalid url",
				});
				return;
			}
			if (!/^https?:$/.test(u.protocol)) {
				results.push({
					url: String(raw),
					ok: false,
					status: 0,
					opaque: false,
					cached: false,
					inManifest: false,
					reason: "unsupported protocol",
				});
				return;
			}
			if (u.origin === sw.location.origin &&
				(u.pathname.startsWith(LOCKED_RESOURCE_DIRECTORY) || u.pathname.startsWith(LOCKED_RESOURCE_ROUTE))) {
				results.push({
					url: u.href, ok: false, status: 0, opaque: false, cached: false,
					inManifest: !!manifest[manifestPathOf(u.href)], reason: "locked resource",
				});
				return;
			}
			if (u.origin !== sw.location.origin && !isOnline()) {
				results.push({
					url: String(raw),
					ok: false,
					status: 0,
					opaque: false,
					cached: false,
					inManifest: false,
					reason: "offline",
				});
				return;
			}

			const key = cacheKeyOf(new URL(canonicalKey(u.href)), dest); // 缓存 key = 原始 URL
			const cross = u.origin !== sw.location.origin;
			const init: RequestInit = Object.assign(
				{ cache: cacheModeFor("forceRefresh") },
				cross
					? {
							mode: (options.mode as RequestMode) || "no-cors",
							credentials:
								(options.credentials as RequestCredentials) || "omit",
						}
					: {
							mode: (options.mode as RequestMode) || "cors",
							credentials:
								(options.credentials as RequestCredentials) || "same-origin",
						},
			);

			try {
				const res = await scheduledFetch(
					bustUrl(key),
					priority,
					init,
					queueTimeout,
				);
				const opaque = res.type === "opaque";
				if (res.ok || opaque) {
					if (opaque) await putOpaque(cache, key, res.clone());
					else await cache.put(key, res.clone()).catch(() => undefined);
					// 强刷写盘后丢弃内存旧副本，否则内存 LRU 会继续吐旧内容
					memDel(key);
				}
				markNetOk();
				results.push({
					url: key,
					ok: res.ok || opaque,
					status: opaque ? 0 : res.status,
					opaque,
					cached: res.ok || opaque,
					inManifest: Object.hasOwn(manifest, manifestPathOf(key)),
				});
			} catch (err) {
				markNetFail();
				results.push({
					url: key,
					ok: false,
					status: 0,
					opaque: false,
					cached: false,
					inManifest: false,
					reason: (err as Error)?.message || "fetch failed",
				});
			}
		}),
	);

	return results;
}

/* ============================ 消息分发 ============================ */

type Reply = (msg: Record<string, unknown>) => void;

export function onMessage(event: ExtendableMessageEvent): void {
	const data = (event.data || {}) as Record<string, unknown>;
	const clientId =
		(event.source && (event.source as Client).id) ||
		(data.clientId as string) ||
		"";
	// 带上请求 id，页面侧据此把异步回执对应到发起的 Promise
	const id = typeof data.id === "number" ? data.id : 0;
	const reply: Reply = (msg) => {
		const out = id ? Object.assign({ id }, msg) : msg;
		if (event.source) (event.source as Client).postMessage(out);
		else broadcast(out);
	};

	switch (data.type) {
		case "sw:sync":
			event.waitUntil(sync({ mode: String(data.mode || "background") }));
			break;

		case "sw:visibility":
			if (data.visible) visibleClients.add(clientId);
			else visibleClients.delete(clientId);
			if (data.lang) setLang(data.lang, clientId);
			if (typeof data.online === "boolean") setOnline(data.online as boolean);
			break;

		case "sw:lang": {
			const lang = setLang(data.lang, clientId);
			reply({ type: "sw:lang", lang, clientId });
			break;
		}

		case "sw:net":
			if (typeof data.online === "boolean") setOnline(data.online as boolean);
			break;

		case "sw:refresh": {
			const urls = Array.isArray(data.urls)
				? (data.urls as string[])
				: data.url
					? [String(data.url)]
					: [];
			event.waitUntil(
				forceRefresh(urls, (data.options as Record<string, unknown>) || {})
					.then((results) => reply({ type: "sw:refreshed", results }))
					.catch((err: Error) =>
						reply({ type: "sw:refreshed", results: [], error: String(err) }),
					),
			);
			break;
		}

		case "sw:precache":
			event.waitUntil(sync({ mode: "install" }));
			break;

		case "sw:fill-missing":
			event.waitUntil(
				fillMissing().then((r) => reply({ type: "sw:filled", ...r })),
			);
			break;

		case "sw:prefetch-error-pages":
			event.waitUntil(
				prefetchErrorPages(data.lang || currentLang()).then((r) =>
					reply({ type: "sw:filled", ...r }),
				),
			);
			break;

		case "sw:headers-reload":
			event.waitUntil(
				reloadHeaderRules().then(() =>
					reply({ type: "sw:headers", ...headerStats() }),
				),
			);
			break;

		case "sw:warm":
			event.waitUntil(
				(async () => {
					const cache = await getCache();
					const list = Array.isArray(data.urls)
						? (data.urls as string[])
						: Object.keys(await loadStoredManifest()).filter((p) =>
								/\.(html?|js|mjs|css)$/i.test(p),
							);
					let warmed = 0;
					let n = 0;
					for (const p of list) {
						const key = absUrl(p);
						if (memGet(key)) continue;
						const res = await cache
							.match(key, { ignoreVary: MATCH_IGNORE_VARY })
							.catch(() => undefined);
						if (!res) continue;
						const buf = await res.arrayBuffer().catch(() => null);
						if (!buf || buf.byteLength > MEMORY_MAX_ENTRY_BYTES) continue;
						memSet(key, {
							body: buf,
							status: res.status,
							statusText: res.statusText,
							headers: safeHeaders(res.headers),
							bytes: buf.byteLength,
							ts: Date.now(),
						});
						warmed++;
						if (++n % 8 === 0) await yieldTick();
					}
					reply({ type: "sw:warmed", warmed });
				})(),
			);
			break;

		case "sw:perf":
			reply({
				type: "sw:perf",
				perf: Object.assign({}, perf, memStats()),
				scheduler: scheduler.stats(),
				online: isOnline(),
				net: netStats(),
				headers: headerStats(),
				lang: currentLang(),
				defaultLang: defaultLangOf(),
			});
			if (data.reset) {
				perf.requests =
					perf.memHit =
					perf.cacheHit =
					perf.miss =
					perf.net =
					perf.bypass =
						0;
				perf.slow.length = 0;
			}
			break;

		case "sw:security":
			reply({
				type: "sw:security",
				...securityStats(),
				log: getSecurityLog(),
			});
			if (data.reset) clearSecurityLog();
			break;

		case "sw:security-set": {
			// 运行时覆盖安全配置；改完必须重置编译缓存
			const patch = (data.security || {}) as Record<string, unknown>;
			Object.assign(security, patch);
			resetSecurityRules();
			reply({ type: "sw:security", ...securityStats() });
			break;
		}

		case "sw:routing-set": {
			// 运行时调整多语言路由 / 规范化（调试期切规范形式很有用，不必重新部署 SW）
			const patch = (data.routing || {}) as Record<string, unknown>;
			const { normalize, ...rest } = patch;
			Object.assign(routing, rest);
			if (normalize && typeof normalize === "object") {
				Object.assign(routing.normalize, normalize as Record<string, unknown>);
			}
			reply({
				type: "sw:routing",
				routing: Object.assign({}, routing, {
					normalize: Object.assign({}, routing.normalize),
					langPattern: String(routing.langPattern),
				}),
			});
			break;
		}

		case "sw:net-reset":
			// 用户点「重试」：重置指定 origin（默认本源）的可达状态
			resetOrigin(typeof data.origin === "string" ? data.origin : undefined);
			reply({ type: "sw:net", online: true, reachable: true, net: netStats() });
			break;

		case "sw:skip-waiting":
			sw.skipWaiting();
			break;

		case "sw:status":
			event.waitUntil(
				(async () => {
					const cache = await getCache();
					const keys = await cache.keys();
					const m = await loadStoredManifest();
					reply({
						type: "sw:status",
						manifest: Object.keys(m).length,
						manifestSample: Object.keys(m).slice(0, 5),
						cached: keys.map((r) => r.url),
						opaqueIndex: await opaqueIndex(),
						online: isOnline(),
						lang: currentLang(),
						defaultLang: defaultLangOf(),
						headers: headerStats(),
					});
				})(),
			);
			break;

		case "sw:clear":
			event.waitUntil(
				(async () => {
					memClear(); // 内存 LRU 一并清空，否则 warmMemory 会误判「已预热」而保留旧字节
					await Promise.all([
						caches.delete(CACHE_NAME),
						caches.delete(META_CACHE_NAME),
					]);
					await resetCacheHandles();
					await sync({ mode: "install" });
					await ensureHeaderRules();
				})(),
			);
			break;
	}
}

export { entryFor, P };
