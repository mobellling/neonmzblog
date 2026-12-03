/// <reference lib="webworker" />
/* ==========================================================================
 * manifest.ts —— /_hash 清单：严格解析、pragma、diff、增量更新
 *
 * 行格式：  <file> <hash>[,<pragma>[,<pragma>...]]
 *   - 分隔符取【最后一个】空白串，因此文件名可以包含空格
 *   - hash 之后以逗号分隔的是 pragma（为未来扩展预留）
 *   已实现：nocache / permanent / ttl=<秒> / status=<码>
 * ========================================================================== */

import type { Manifest, ManifestEntry, Pragmas } from "./config";
import {
	MANIFEST_KEY,
	MANIFEST_ONLY_INDEX_FILES,
	MANIFEST_ONLY_RESOLVE_DIRECTORY_INDEX,
	MANIFEST_ONLY_TRY_HTML_EXTENSION,
	MANIFEST_URL,
	MATCH_IGNORE_VARY,
	MEMORY_ENABLED,
	MEMORY_MAX_ENTRY_BYTES,
	MEMORY_WARM_MAX_BYTES,
	MEMORY_WARM_ON_INSTALL,
	NETWORK_TIMEOUT_MS,
	P,
	PRECACHE_ENTRY_PRIORITY,
	PRECACHE_REPORT_PROGRESS,
	PRECACHE_REST_PRIORITY,
	PRECACHE_WARM_PATHS,
	pOf,
	QUEUE_TIMEOUT_MS,
	REMOVED_KEY,
	REMOVED_TTL_MS,
} from "./config";
import {
	absUrl,
	broadcast,
	canonicalUrl,
	getCache,
	manifestKeyOf,
	manifestPathOf,
	memDel,
	memGet,
	memSet,
	metaGetJSON,
	metaPutJSON,
	ORIGIN,
	safeHeaders,
	sw,
	yieldTick,
} from "./core";
import {
	cacheModeFor,
	fetchWithTimeout,
	isReachable,
	markNetFail,
	markNetOk,
	scheduler,
} from "./net";

export const EMPTY_PRAGMAS: Pragmas = {
	nocache: false,
	noprefetch: false,
	permanent: false,
	ttl: null,
	status: null,
};

/* ============================ 解析 ============================ */

/** 行 → [file, hashAndPragmas]；分隔符是最后一个空白串，故文件名可含空格 */
const LINE_RE = /^(.*\S)\s+(\S+)$/;

function parsePragmas(parts: string[]): Pragmas {
	const p: Pragmas = { ...EMPTY_PRAGMAS };
	for (let i = 1; i < parts.length; i++) {
		const raw = parts[i].trim();
		if (!raw) continue;
		const eq = raw.indexOf("=");
		const key = (eq < 0 ? raw : raw.slice(0, eq)).trim().toLowerCase();
		const val = eq < 0 ? "" : raw.slice(eq + 1).trim();
		switch (key) {
			case "nocache":
				p.nocache = true;
				break;
			case "noprefetch":
			case "no-prefetch":
				p.noprefetch = true;
				break;
			case "permanent":
				p.permanent = true;
				break;
			case "ttl": {
				const n = Number(val);
				if (Number.isFinite(n) && n > 0) p.ttl = n;
				break;
			}
			case "status": {
				const n = Number(val);
				if (Number.isInteger(n) && n >= 100 && n <= 599) p.status = n;
				break;
			}
			default:
				// 未知 pragma：忽略，保证未来向前兼容
				break;
		}
	}
	return p;
}

/**
 * 严格按 "<file> <hash>[,pragma...]" 解析。
 * file 会经 canonicalUrl 做正确的 URL 转义，防止与请求 URL 对不上（mismatch）。
 */
export function parseManifest(text: string): Manifest {
	const out: Manifest = Object.create(null);
	for (const rawLine of String(text).split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const m = LINE_RE.exec(line);
		if (!m) continue;
		const file = m[1];
		const rest = m[2];
		const parts = rest.split(",");
		const hash = parts[0].trim();
		if (!hash) continue;
		// 关键：两侧用同一套归一化，消除「字面空格 vs %20」「%2f vs %2F」
		const key = manifestPathOf(canonicalUrl(file, sw.location.href));
		out[key] = { hash, pragmas: parsePragmas(parts) };
	}
	return out;
}

/** 反向序列化（用于写回 / 调试） */
export function serializeManifest(m: Manifest): string {
	const lines: string[] = [];
	for (const k of Object.keys(m)) {
		const e = m[k];
		const bits = [e.hash];
		if (e.pragmas.nocache) bits.push("nocache");
		if (e.pragmas.noprefetch) bits.push("noprefetch");
		if (e.pragmas.permanent) bits.push("permanent");
		if (e.pragmas.ttl != null) bits.push(`ttl=${e.pragmas.ttl}`);
		if (e.pragmas.status != null) bits.push(`status=${e.pragmas.status}`);
		lines.push(`${k} ${bits.join(",")}`);
	}
	return lines.join("\n");
}

/* ============================ 拉取 / 存储 ============================ */

export async function fetchRemoteManifest(): Promise<Manifest> {
	const url = MANIFEST_URL;
	const res = await fetch(url, {
		cache: cacheModeFor("manifest"),
		credentials: "same-origin",
		mode: "cors",
	});
	if (!res.ok) throw new Error(`manifest ${res.status}`);
	markNetOk(ORIGIN); // 清单拉取成功 = 本源可达
	return parseManifest(await res.text());
}

let manifestMemory: Manifest | null = null;

export async function loadStoredManifest(): Promise<Manifest> {
	if (manifestMemory) return manifestMemory;
	const raw = await metaGetJSON<Manifest | Record<string, string>>(
		MANIFEST_KEY,
	);
	manifestMemory = raw
		? normalizeStored(raw)
		: (Object.create(null) as Manifest);
	return manifestMemory;
}

/** 兼容旧格式（value 直接是 hash 字符串） */
function normalizeStored(raw: Manifest | Record<string, string>): Manifest {
	const out: Manifest = Object.create(null);
	for (const k of Object.keys(raw)) {
		const v = (raw as Record<string, unknown>)[k];
		if (typeof v === "string")
			out[k] = { hash: v, pragmas: { ...EMPTY_PRAGMAS } };
		else if (v && typeof v === "object") {
			const e = v as Partial<ManifestEntry>;
			out[k] = {
				hash: String(e.hash || ""),
				pragmas: Object.assign({ ...EMPTY_PRAGMAS }, e.pragmas || {}),
			};
		}
	}
	return out;
}

/** 清单保存时间戳：晚于它的「已下载记录」才有效 */
let manifestStamp = 0;
const manifestListeners: Array<() => void> = [];

export function onManifestChange(fn: () => void): void {
	manifestListeners.push(fn);
}

export async function saveManifest(map: Manifest): Promise<void> {
	manifestMemory = map;
	manifestStamp = Date.now();
	await metaPutJSON(MANIFEST_KEY, map);
	for (const fn of manifestListeners) {
		try {
			fn();
		} catch {
			/* noop */
		}
	}
}

/* ============================ 「已下载」记账（第 5 点） ============================ */
/**
 * 前台请求未命中缓存、走网络拿到响应后，若该 URL 已在清单里，就把它当作已缓存：
 * 写入缓存 + 记账，后续 prefetch 不再二次下载。
 */
const satisfied = new Map<string, number>();

export function noteSatisfied(manifestKey: string): void {
	satisfied.set(manifestKey, Date.now());
}

export function clearSatisfied(keys: string[]): void {
	for (const k of keys) satisfied.delete(k);
}

export function isSatisfied(manifestKey: string): boolean {
	const t = satisfied.get(manifestKey);
	return typeof t === "number" && t >= manifestStamp;
}

// 清单更新后旧的记账失效
onManifestChange(() => {
	for (const [k, t] of satisfied) if (t < manifestStamp) satisfied.delete(k);
});

/* ============================ 查询 ============================ */

let ensuring: Promise<Manifest> | null = null;

/** 清单未就位时（SW 刚装上就被用来处理 404）补拉一次 */
export async function ensureManifest(): Promise<Manifest> {
	const m = await loadStoredManifest();
	if (Object.keys(m).length) return m;
	if (!isReachable(ORIGIN)) return m; // 本源不可达 → 别浪费一次注定失败的请求
	if (ensuring) return ensuring;
	ensuring = (async () => {
		try {
			const remote = await fetchRemoteManifest();
			markNetOk();
			await saveManifest(remote);
			return remote;
		} catch {
			markNetFail(ORIGIN);
			return loadStoredManifest();
		} finally {
			ensuring = null;
		}
	})();
	return ensuring;
}

/**
 * 请求路径专用的非阻塞版本：清单未就位时立刻返回空清单（调用方按 failOpen
 * 直接透传），同时在后台补拉清单。请求不为清单拉取等待；透传的回源由
 * handleSameOrigin 强制 cache:'no-cache' 绕过 HTTP 缓存，保证写入的副本最新。
 */
export async function ensureManifestNonBlocking(): Promise<Manifest> {
	const m = await loadStoredManifest();
	if (Object.keys(m).length) return m;
	void ensureManifest().catch(() => undefined);
	return m;
}

/** 清单是否已就位（failOpen 透传窗口的判定） */
export function isManifestReady(): boolean {
	const m = manifestMemory;
	return !!m && Object.keys(m).length > 0;
}

/** 按请求 URL 查清单条目；先精确（含 search），再退到纯路径 */
export async function entryForUrl(href: string): Promise<ManifestEntry | null> {
	const m = await ensureManifestNonBlocking();
	const exact = manifestKeyOf(href);
	if (Object.hasOwn(m, exact)) return m[exact];
	const path = manifestPathOf(href);
	if (Object.hasOwn(m, path)) return m[path];
	return null;
}

/** 目录 URL 规范化后的候选 key：/about/ 与 /about → /about/index.html 等 */
export function directoryCandidates(key: string): string[] {
	if (!MANIFEST_ONLY_RESOLVE_DIRECTORY_INDEX) return [];
	const out: string[] = [];
	const push = (k: string): void => {
		if (k && k !== key && out.indexOf(k) < 0) out.push(k);
	};
	// 末段带扩展名的路径（/a.css）不是目录，不做目录规范化
	const lastSeg = key.slice(key.lastIndexOf("/") + 1);
	const looksLikeFile = lastSeg.indexOf(".") > 0;

	if (key.endsWith("/")) {
		for (const f of MANIFEST_ONLY_INDEX_FILES) push(key + f);
	} else if (!looksLikeFile) {
		for (const f of MANIFEST_ONLY_INDEX_FILES) push(key + "/" + f);
		if (MANIFEST_ONLY_TRY_HTML_EXTENSION) push(key + ".html");
	}
	return out;
}

export interface LookupResult {
	/** 清单为空（未加载）—— 调用方应放行回源 */
	empty: boolean;
	/** 命中的条目；null 表示确实没登记 */
	entry: ManifestEntry | null;
	/** 命中的 key（可能与传入的 key 不同，如目录规范化） */
	key: string | null;
}

/**
 * 查清单，含目录 URL 规范化。
 *
 * 为什么必须规范化：静态站生成器的清单里是 `/about/index.html`，
 * 而用户访问的是 `/about/` 或 `/about`。不规范化会把整个站点的目录 URL 全判成 404。
 */
export async function manifestLookup(key: string): Promise<LookupResult> {
	const m = await ensureManifestNonBlocking();
	if (!m || !Object.keys(m).length)
		return { empty: true, entry: null, key: null };
	if (Object.hasOwn(m, key)) return { empty: false, entry: m[key], key };
	for (const c of directoryCandidates(key)) {
		if (Object.hasOwn(m, c)) return { empty: false, entry: m[c], key: c };
	}
	return { empty: false, entry: null, key: null };
}

/** 按清单 key 查条目（同步版本，要求清单已在内存） */
export function entryFor(key: string): ManifestEntry | null {
	const m = manifestMemory;
	if (!m) return null;
	if (Object.hasOwn(m, key)) return m[key];
	return null;
}

/* ============================ 下载 ============================ */

export interface DownloadResult {
	done: string[];
}

export interface DownloadOpts {
	/**
	 * 需要绕过浏览器 HTTP 缓存强制重新下载的清单 key 集合。
	 * hash 已变化的文件必须用 cache:'reload' 拉取 —— 默认策略下浏览器 HTTP 缓存
	 * （GH Pages 对 HTML 有 max-age）可能直接返回旧 body，导致「清单说变了、
	 * 实际下到的还是旧的」，更新永远落不了地。
	 */
	bustKeys?: Set<string>;
}

/**
 * 批量下载并写入缓存。
 * 单个失败不影响整体（下次 sync 重试）；跳过已缓存 / 已记账 / 标记 nocache 的项。
 */
export async function downloadIntoCache(
	urls: string[],
	priority: number,
	onProgress?: (done: number, total: number) => void,
	opts: DownloadOpts = {},
): Promise<string[]> {
	const cache = await getCache();
	const done: string[] = [];
	let finished = 0;
	const queueTimeout = priority >= P.LOW ? QUEUE_TIMEOUT_MS : 0;
	const total = urls.length;

	await Promise.all(
		urls.map((url) =>
			scheduler
				.add(
					priority,
					async () => {
						const key = manifestPathOf(url);
						// 已记账 = 前台请求刚下载过，别再拉一次
						if (isSatisfied(key)) {
							done.push(url);
							return;
						}
						const e = entryFor(key);
						if (e && (e.pragmas.nocache || e.pragmas.noprefetch)) return;
						const bust = opts.bustKeys ? opts.bustKeys.has(key) : false;
						const res = await fetchWithTimeout(url, NETWORK_TIMEOUT_MS, {
							cache: bust ? "reload" : cacheModeFor("normal"),
						});
						if (!res || !res.ok) throw new Error(`bad ${res && res.status}`);
						await cache.put(url, res.clone());
						// 关键修复：同步覆盖磁盘缓存后，立即丢弃内存 LRU 里的旧副本。
						// cacheMatch 先查内存，不失效的话 SW 进程存活期内会一直吐旧内容。
						memDel(url);
						noteSatisfied(key);
						done.push(url);
					},
					queueTimeout,
				)
				.catch(() => undefined)
				.finally(() => {
					finished++;
					if (onProgress) onProgress(finished, total);
				}),
		),
	);
	return done;
}

/* ============================ 同步 ============================ */

export const isEntryFile = (p: string): boolean =>
	p === "/" || p.endsWith("/") || /\.(html?|js|mjs|css)$/i.test(p);

async function cachedKeySet(): Promise<Set<string>> {
	const cache = await getCache();
	const keys = await cache.keys();
	const s = new Set<string>();
	for (const r of keys) s.add(r.url);
	return s;
}

let syncing: Promise<unknown> | null = null;
let pendingRest: Promise<void> | null = null;

export function sync(options: { mode?: string } = {}): Promise<unknown> {
	if (syncing) return syncing;
	syncing = (async () => {
		if (pendingRest) await pendingRest.catch(() => undefined);
		return doSync(options);
	})()
		.catch((err) => {
			console.warn("[sw] sync failed", err);
			return null;
		})
		.finally(() => {
			syncing = null;
		});
	return syncing;
}

export async function doSync({
	mode = "background",
}: {
	mode?: string;
} = {}): Promise<{
	updated: string[];
	removed: string[];
}> {
	const remote = await fetchRemoteManifest();
	markNetOk();
	const local = await loadStoredManifest();
	const cached = await cachedKeySet();

	// hash 变化（或新出现）的条目：必须绕过 HTTP 缓存重新下载
	const hashChanged = new Set(
		Object.keys(remote).filter((k) => {
			const prev = local[k];
			return !prev || prev.hash !== remote[k].hash;
		}),
	);
	// 透传窗口（failOpen）写入的副本无需专门验证：窗口期回源强制 cache:'no-cache'
	// （见 handleSameOrigin），写入即服务器校验过的最新内容；且本地清单为空时
	// 首次 sync 的 hashChanged = 全量，会绕过 HTTP 缓存把所有条目重新下载一遍。

	// diff：hash 变了、或清单里有但缓存里没有（且未被前台请求记账）
	const changedSet = new Set(
		Object.keys(remote).filter((k) => {
			if (hashChanged.has(k)) return true;
			return !cached.has(absUrl(k)) && !isSatisfied(k);
		}),
	);
	// hash 变化的条目绕过 HTTP 缓存强制重新下载
	const bustKeys = new Set(hashChanged);
	const removed = Object.keys(local).filter((k) => !(k in remote));

	// 旧资源不立即删除：还在缓存的旧 HTML 引用着它们，立刻删会让旧页面变成
	// 「HTML 还在、JS/CSS 全 404」的死页 —— 页面 JS 一死就没人再触发 sync，
	// 更新彻底停摆（死亡螺旋）。先进宽限期名单，到期后的下一次 sync 再真正删除。
	await purgeRemoved();
	if (removed.length) await deferRemoval(removed);

	const next: Manifest = Object.create(null);
	for (const k of Object.keys(remote)) next[k] = remote[k];

	const changed = Array.from(changedSet).filter(
		(k) => !remote[k].pragmas.nocache && !remote[k].pragmas.noprefetch,
	);
	// hash 已变的项必须重新下载，清掉旧的「已下载」记账
	clearSatisfied(changed);
	if (changed.length) {
		const entries = changed.filter(isEntryFile);
		const rest = changed.filter((k) => !isEntryFile(k));

		const entryPriority =
			mode === "background" ? P.LOW : pOf(PRECACHE_ENTRY_PRIORITY);
		const restPriority =
			mode === "background" ? P.IDLE : pOf(PRECACHE_REST_PRIORITY);

		let finished = 0;
		const total = changed.length;
		const onProgress =
			PRECACHE_REPORT_PROGRESS && mode !== "background"
				? () =>
						broadcast({
							type: "sw:precache-progress",
							done: ++finished,
							total,
							mode,
						})
				: undefined;

		await downloadIntoCache(entries.map(absUrl), entryPriority, onProgress, {
			bustKeys,
		});

		// install：只等入口文件（首屏不能被 install 拖住），其余丢后台慢慢下完
		if (mode === "install" && rest.length) {
			await saveManifest(next);
			pendingRest = (async () => {
				await downloadIntoCache(rest.map(absUrl), restPriority, onProgress, {
					bustKeys,
				});
				broadcast({ type: "sw:precache-done", total, mode: "rest" });
				pendingRest = null;
			})().catch(() => {
				pendingRest = null;
			});
			return { updated: Array.from(changedSet), removed };
		}

		await downloadIntoCache(rest.map(absUrl), restPriority, onProgress, {
			bustKeys,
		});
	}

	await saveManifest(next);

	const updated = Array.from(changedSet);
	if (updated.length) {
		broadcast({
			type: "sw:update",
			updated,
			removed,
			hasEntryUpdate: updated.some(isEntryFile),
		});
	}
	if (PRECACHE_REPORT_PROGRESS && mode !== "background") {
		broadcast({ type: "sw:precache-done", total: changed.length, mode });
	}
	return { updated, removed };
}

/* ============================ 旧资源宽限期（graveyard） ============================ */

interface GraveyardEntry {
	url: string;
	ts: number;
}

let graveyardCache: GraveyardEntry[] | null = null;

async function loadGraveyard(): Promise<GraveyardEntry[]> {
	if (graveyardCache) return graveyardCache;
	const v = await metaGetJSON<GraveyardEntry[]>(REMOVED_KEY);
	graveyardCache = Array.isArray(v) ? v : [];
	return graveyardCache;
}

async function saveGraveyard(list: GraveyardEntry[]): Promise<void> {
	graveyardCache = list;
	await metaPutJSON(REMOVED_KEY, list);
}

/** 每次 sync 开头调用：把宽限期已到的旧资源真正删掉 */
async function purgeRemoved(): Promise<void> {
	const list = await loadGraveyard();
	if (!list.length) return;
	const now = Date.now();
	const keep: GraveyardEntry[] = [];
	const cache = await getCache();
	let changed = false;
	for (const e of list) {
		if (now - e.ts >= REMOVED_TTL_MS) {
			await cache.delete(e.url).catch(() => false);
			memDel(e.url);
			changed = true;
		} else {
			keep.push(e);
		}
	}
	if (changed) await saveGraveyard(keep);
}

/** 新移除的条目进入宽限期 */
async function deferRemoval(keys: string[]): Promise<void> {
	const list = await loadGraveyard();
	const known = new Set(list.map((e) => e.url));
	const now = Date.now();
	let changed = false;
	for (const k of keys) {
		const url = absUrl(k);
		if (!known.has(url)) {
			list.push({ url, ts: now });
			changed = true;
		}
	}
	if (changed) await saveGraveyard(list);
}

/** 该 key 是否处于宽限期（清单已不登记、但老 HTML 仍引用的旧资源） */
export async function isDeferredRemoved(key: string): Promise<boolean> {
	const list = await loadGraveyard();
	return list.some((e) => e.url === absUrl(key));
}

/** 只补漏：清单里有但缓存缺失的文件 */
export async function fillMissing(): Promise<{ filled: string[] }> {
	if (!isReachable()) return { filled: [] };
	const m = await loadStoredManifest();
	const cached = await cachedKeySet();
	const missing = Object.keys(m).filter(
		(k) =>
			!m[k].pragmas.nocache &&
			!m[k].pragmas.noprefetch &&
			!cached.has(absUrl(k)) &&
			!isSatisfied(k),
	);
	if (!missing.length) return { filled: [] };
	const filled = await downloadIntoCache(missing.map(absUrl), P.IDLE);
	return { filled };
}

/* ============================ 内存预热 ============================ */

export async function warmMemory(): Promise<{ warmed: number; bytes: number }> {
	if (!MEMORY_ENABLED || !MEMORY_WARM_ON_INSTALL)
		return { warmed: 0, bytes: 0 };
	const m = await loadStoredManifest();
	const cache = await getCache();
	let warmed = 0;
	let bytes = 0;
	let sinceYield = 0;
	for (const path of Object.keys(m)) {
		if (bytes > MEMORY_WARM_MAX_BYTES) break;
		if (m[path].pragmas.noprefetch || m[path].pragmas.nocache) continue;
		if (!/\.(html?|js|mjs|css)$/i.test(path)) continue;
		if (
			PRECACHE_WARM_PATHS &&
			!PRECACHE_WARM_PATHS.some((p) => path.startsWith(p))
		)
			continue;
		const key = absUrl(path);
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
		bytes += buf.byteLength;
		// 每 8 个（或累计 1MB）让出一次，保证实时 fetch 能立刻被处理
		if (++sinceYield >= 8 || bytes > 1024 * 1024) {
			sinceYield = 0;
			await yieldTick();
		}
	}
	return { warmed, bytes };
}
