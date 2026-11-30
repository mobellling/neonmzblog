/// <reference lib="webworker" />
/* ==========================================================================
 * lang.ts —— 语言解析与错误页
 *
 * 关键：目录名是连字符（zh-cn），而站点存的语言可能是下划线（zh_cn）。
 * 因此不再盲拼路径，而是先从清单里扫出「真实存在的语言目录」再做解析。
 * ========================================================================== */

import {
	ERROR_PAGE_CACHE_TEMPLATE,
	ERROR_PAGE_DEFAULT_LANG,
	ERROR_PAGE_ENABLED,
	ERROR_PAGE_PREFETCH_ON_LANG_CHANGE,
	ERROR_PAGE_PREFETCH_STATUSES,
	ERROR_PAGE_TEMPLATE,
	LANG_KEY,
	NETWORK_TIMEOUT_MS,
	P,
} from "./config";
import { absUrl, getCache, getMeta, metaGet, metaPut, sw } from "./core";
import { ensureManifest } from "./manifest";
import { fetchWithTimeout, isOnline } from "./net";

export function normalizeLang(v: unknown): string {
	const s = String(v == null ? "" : v)
		.trim()
		.toLowerCase();
	return /^[a-z0-9_-]{1,16}$/.test(s)
		? s
		: normalizeLang(ERROR_PAGE_DEFAULT_LANG || "en");
}

/** 下划线 / 空格 → 连字符，用于跨写法匹配（zh_cn ≡ zh-CN ≡ zh-cn） */
export function canonicalLang(v: unknown): string {
	return String(v == null ? "" : v)
		.trim()
		.toLowerCase()
		.replace(/[_\s]+/g, "-");
}

const defaultLang = normalizeLang(ERROR_PAGE_DEFAULT_LANG);
let lastLang = defaultLang; // 兜底：导航请求 clientId 常为空
const clientLangs = new Map<string, string>();

/* ------------------------------ 持久化 ------------------------------ */
/**
 * SW 进程会被系统回收（Safari App Nap 尤其频繁），内存里的语言会丢回默认值。
 * 这里把语言写进 Cache Storage，重启后恢复。
 */
let langLoaded = false;

export async function loadPersistedLang(): Promise<string> {
	if (langLoaded) return lastLang;
	langLoaded = true;
	try {
		const meta = await getMeta();
		const res = await meta.match(LANG_KEY);
		if (res) {
			const v = normalizeLang((await res.text()).trim());
			if (v) lastLang = v;
		}
	} catch {
		/* noop */
	}
	return lastLang;
}

async function persistLang(lang: string): Promise<void> {
	try {
		await metaPut(LANG_KEY, lang);
	} catch {
		/* noop */
	}
}

export function langFor(clientId?: string | null): string {
	return (clientId && clientLangs.get(clientId)) || lastLang || defaultLang;
}

export async function langForAsync(clientId?: string | null): Promise<string> {
	await loadPersistedLang();
	return langFor(clientId);
}

export function setLang(lang: unknown, clientId?: string | null): string {
	const l = normalizeLang(lang);
	lastLang = l;
	langLoaded = true;
	if (clientId) clientLangs.set(clientId, l);
	void persistLang(l);
	if (ERROR_PAGE_PREFETCH_ON_LANG_CHANGE) {
		void prefetchErrorPages(l); // 异步补下该语言的错误页，不阻塞
	}
	return l;
}

/**
 * 预取某语言的错误页。
 * 用 resolveLang 得到清单里真实存在的目录，避免 zh_cn 拼出不存在的路径而一个都下不到。
 */
export async function prefetchErrorPages(
	lang: unknown,
): Promise<{ filled: string[] }> {
	if (!ERROR_PAGE_ENABLED || !ERROR_PAGE_PREFETCH_STATUSES.length)
		return { filled: [] };
	const { downloadIntoCache } = await import("./manifest");
	const manifest = await ensureManifest();
	const paths: string[] = [];
	for (const s of ERROR_PAGE_PREFETCH_STATUSES) {
		const r = await resolveLang(s, lang);
		if (r.path && Object.hasOwn(manifest, r.path)) paths.push(absUrl(r.path));
	}
	if (!paths.length) return { filled: [] };
	const filled = await downloadIntoCache(paths, P.IDLE);
	return { filled };
}

/* ------------------------------ 语言索引 ------------------------------ */

let langIndexCache: Record<string, string[]> | null = null;
let langIndexSource: unknown = null;

/** 从清单里抽出每个 status 实际可用的语言目录 */
export async function buildLangIndex(): Promise<Record<string, string[]>> {
	const manifest = await ensureManifest();
	if (langIndexCache && langIndexSource === manifest) return langIndexCache;
	const index: Record<string, string[]> = Object.create(null);
	for (const p of Object.keys(manifest || {})) {
		const m = /^\/http\/(\d{3})\/([^/]+)\/index\.html$/.exec(p);
		if (!m) continue;
		const statusKey = m[1];
		if (!index[statusKey]) index[statusKey] = [];
		index[statusKey].push(m[2]);
	}
	langIndexCache = index;
	langIndexSource = manifest;
	return index;
}

const norm = (s: string): string => s.toLowerCase().replace(/[_\s]+/g, "-");

export interface ResolvedLang {
	lang: string | null;
	path: string;
	fallback: boolean;
}

/**
 * 把「页面上报的语言」解析成「清单里真实存在的语言目录」。
 * 精确 → 规范写法 → 逐个比对 → 同语系 → 默认语言 → 任取一个
 */
export async function resolveLang(
	status: number,
	wanted: unknown,
): Promise<ResolvedLang> {
	const index = await buildLangIndex();
	const available = index[String(status)] || [];
	if (!available.length) {
		return {
			lang: null,
			path: ERROR_PAGE_TEMPLATE(status, normalizeLang(wanted)),
			fallback: true,
		};
	}

	const raw = String(wanted == null ? "" : wanted).trim();
	const canon = canonicalLang(raw);

	// 1) 原样 & 规范写法
	let hit = available.find((a) => a === raw || a === canon);
	if (hit)
		return {
			lang: hit,
			path: ERROR_PAGE_TEMPLATE(status, hit),
			fallback: false,
		};

	// 2) 忽略大小写 / 下划线 / 连字符后比对
	hit = available.find((a) => norm(a) === canon);
	if (hit)
		return {
			lang: hit,
			path: ERROR_PAGE_TEMPLATE(status, hit),
			fallback: false,
		};

	// 3) 同语系：zh → zh-cn / zh-tw
	const base = canon.split("-")[0];
	if (base) {
		const family = available.filter((a) => norm(a).split("-")[0] === base);
		if (family.length) {
			const region = canon.split("-")[1];
			const better = region
				? family.find((a) => norm(a).split("-")[1] === region)
				: undefined;
			hit = better || family[0];
			return {
				lang: hit,
				path: ERROR_PAGE_TEMPLATE(status, hit),
				fallback: false,
			};
		}
	}

	// 4) 默认语言
	const def = normalizeLang(ERROR_PAGE_DEFAULT_LANG);
	const defHit = available.find((a) => norm(a) === norm(def));
	if (defHit)
		return {
			lang: defHit,
			path: ERROR_PAGE_TEMPLATE(status, defHit),
			fallback: true,
		};

	// 5) 任取一个
	const any = available[0];
	return { lang: any, path: ERROR_PAGE_TEMPLATE(status, any), fallback: true };
}

/* ------------------------------ 错误页 ------------------------------ */

export interface ErrorPage {
	body: ArrayBuffer;
	headers: [string, string][];
	path: string;
	lang: string | null;
}

/** 取错误页内容；清单里没有对应路径则返回 null（调用方原样返回且不缓存） */
export async function getErrorPage(
	status: number,
	clientId: string | null,
	isNavigation: boolean,
): Promise<ErrorPage | null> {
	if (!ERROR_PAGE_ENABLED) return null;

	const wanted = await langForAsync(clientId);
	const primary = await resolveLang(status, wanted);

	// 非导航（脚本/CSS 404）保持严格：只对真实存在的语言目录替换
	if (!isNavigation && primary.fallback) return null;

	const candidates: { lang: string | null; path: string }[] = [
		{ lang: primary.lang, path: primary.path },
	];
	if (!primary.fallback) {
		const def = await resolveLang(status, ERROR_PAGE_DEFAULT_LANG);
		if (def.path !== primary.path)
			candidates.push({ lang: def.lang, path: def.path });
	}
	if (isNavigation) {
		const index = await buildLangIndex();
		for (const l of index[String(status)] || []) {
			const p = ERROR_PAGE_TEMPLATE(status, l);
			if (!candidates.some((c) => c.path === p))
				candidates.push({ lang: l, path: p });
		}
	}

	const manifest = await ensureManifest();
	const cache = await getCache();

	for (const { lang, path } of candidates) {
		if (!path || !Object.hasOwn(manifest, path)) continue;

		const url = absUrl(path);
		let res = await cache.match(url).catch(() => undefined);
		if (!res) {
			if (!isOnline()) continue;
			try {
				// 不走调度队列，避免占槽
				res = await fetchWithTimeout(url, NETWORK_TIMEOUT_MS);
			} catch {
				continue;
			}
			if (!res || !res.ok) continue;
			if (ERROR_PAGE_CACHE_TEMPLATE)
				await cache.put(url, res.clone()).catch(() => undefined);
		}

		const body = await res.clone().arrayBuffer();
		const headers: [string, string][] = [
			["content-type", "text/html; charset=utf-8"],
		];
		const cc = res.headers.get("cache-control");
		if (cc) headers.push(["cache-control", cc]);
		if (lang) headers.push(["X-SW-Lang", lang]); // 诊断：实际用了哪个语言
		return { body, headers, path, lang };
	}
	return null;
}

export function currentLang(): string {
	return lastLang;
}

export function defaultLangOf(): string {
	return defaultLang;
}

export { sw };
