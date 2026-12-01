/// <reference lib="webworker" />
/* ==========================================================================
 * routing.ts —— 多语言路由 fallback + 强制 URL 规范化
 *
 * 两件事：
 *  1) /about/ 在清单里查不到时，按 fallback 顺序找 /about/{lang}/index.html，
 *     命中则可「劫持」直接返回该语言版本的 HTML（URL 不变），或 302 过去。
 *  2) 把 /about、/about/index.html 强制 302 到规范形式（/about/ 或其它，可配）。
 *
 * 关键约束：
 *  - 模糊查找表由 config.routing.variants / langVariants 驱动，顺序即查找顺序
 *  - 直接形式命中就停，不再找语言版本
 *  - 路径末段已是语言代码时不再插语言，防止 /about/zh-cn/zh-cn/ 循环
 * ========================================================================== */

import type { ManifestEntry } from "./config";
import {
	ERROR_PAGE_DEFAULT_LANG,
	MATCH_IGNORE_VARY,
	NETWORK_TIMEOUT_MS,
	routing,
} from "./config";
import { absUrl, getCache, mark, ORIGIN, sw } from "./core";
import { canonicalLang, langForAsync, normalizeLang } from "./lang";
import { ensureManifestNonBlocking, noteSatisfied } from "./manifest";
import { fetchWithTimeout, isReachable, markNetFail, markNetOk } from "./net";
import type { FetchCtx } from "./serve";
import { applyPragmaStatus, finalize, materializeHit } from "./serve";

/* ============================ 路径工具 ============================ */

/** 模板渲染 + 路径整理（去重斜杠、保证前导 /） */
export function tidyPath(p: string): string {
	let s = p.startsWith("/") ? p : "/" + p;
	s = s.replace(/\/{2,}/g, "/");
	return s;
}

export function renderTemplate(
	t: string,
	vars: { path: string; lang: string },
): string {
	return tidyPath(
		t.replace(/\{path\}/g, vars.path).replace(/\{lang\}/g, vars.lang),
	);
}

/** 把任意页面 URL 还原成「裸页面路径」：/about/、/about/index.html、/about.html → /about */
export function basePathOf(pathname: string): string {
	let s = pathname;
	// 去尾斜杠（保留根）
	if (s.length > 1) s = s.replace(/\/+$/, "");
	if (s === "" || s === "/") return "";

	const idx = s.lastIndexOf("/");
	const seg = s.slice(idx + 1);

	// index.html / index.htm → 去掉整段
	if (routing.indexFiles.some((f) => f.toLowerCase() === seg.toLowerCase())) {
		s = s.slice(0, idx);
	} else if (routing.stripHtmlExtension && /\.html?$/i.test(seg)) {
		s = s.slice(0, idx + 1) + seg.replace(/\.html?$/i, "");
	}
	return s === "/" ? "" : s.replace(/\/+$/, "");
}

/** 按 variants 表生成直接候选 */
export function directCandidates(base: string): string[] {
	const out: string[] = [];
	for (const t of routing.variants) {
		const k = renderTemplate(t, { path: base, lang: "" });
		// 过滤掉空模板产生的畸形 key（如 '/.html'）
		if (/\/\.[a-z]/i.test(k)) continue;
		if (out.indexOf(k) < 0) out.push(k);
	}
	return out;
}

/** 按 langVariants 表生成某语言的候选 */
export function langCandidates(base: string, lang: string): string[] {
	const out: string[] = [];
	for (const t of routing.langVariants) {
		const k = renderTemplate(t, { path: base, lang });
		if (k.indexOf("{") < 0 && out.indexOf(k) < 0) out.push(k);
	}
	return out;
}

/**
 * 路径末段是否是语言代码（防循环）。
 * 传入 knownLangs 时还要求该段确实在清单的语言集合里 —— 避免普通单词被误判。
 */
export function endsWithLang(base: string, knownLangs?: string[]): boolean {
	if (!routing.guardAgainstLoop || !base) return false;
	const seg = base.slice(base.lastIndexOf("/") + 1);
	if (!routing.langPattern.test(seg)) return false;
	if (knownLangs && knownLangs.length) {
		const n = langNorm(seg);
		return knownLangs.some((l) => langNorm(l) === n);
	}
	return true;
}

/* ============================ 语言集合 ============================ */

/**
 * 从清单里扫出所有「疑似语言目录」。
 * 只认语言形态的段（zh-cn / zh_cn / en / ja），避免把 /posts/hello/ 的 hello 也算进去。
 * 误抓无害：后面还要检查 base/{L}/index.html 是否真在清单里。
 */
export function scanLangs(manifest: Record<string, ManifestEntry>): string[] {
	const set = new Set<string>();
	// 扫「每一段」而非倒数第二段：兼容语言在前的结构（/zh-cn/about/index.html）
	for (const k of Object.keys(manifest)) {
		for (const seg of k.split("/")) {
			if (routing.langPattern.test(seg)) set.add(seg);
		}
	}
	// 当前语言与显式 fallback 也加入候选
	const cur = normalizeLang(ERROR_PAGE_DEFAULT_LANG);
	set.add(cur);
	for (const l of routing.langFallback || []) set.add(normalizeLang(l));
	return Array.from(set);
}

/** 规范写法比较：zh_cn ≡ zh-CN ≡ zh-cn */
const langNorm = (s: string): string => canonicalLang(s).toLowerCase();

/**
 * 按 fallback 优先级排序可用语言：
 * 当前语言（精确/规范/同语系）→ 显式链 → 默认语言 → 清单里其它（按清单顺序）
 */
export function orderLangs(available: string[], wanted: string): string[] {
	const cfg = routing;
	const canon = langNorm(wanted);
	const base = canon.split("-")[0];
	const def = langNorm(normalizeLang(ERROR_PAGE_DEFAULT_LANG));
	const chain = (cfg.langFallback || []).map(langNorm);

	const score = (l: string): number => {
		const n = langNorm(l);
		if (n === canon) return 0;
		if (base && n.split("-")[0] === base) return 1; // 同语系
		const ci = chain.indexOf(n);
		if (ci >= 0) return 10 + ci;
		if (n === def) return cfg.preferDefaultLang ? 2 : 100;
		return 200;
	};
	return available.slice().sort((a, b) => score(a) - score(b));
}

/* ============================ 解析结果 ============================ */

export interface RouteResolution {
	/** 是否为空清单（未加载） */
	empty: boolean;
	/** 裸页面路径 */
	base: string;
	/** 命中的清单 key（direct 或 viaLang） */
	key: string | null;
	entry: ManifestEntry | null;
	/** 命中的语言（仅 viaLang） */
	lang: string | null;
	/** 是否通过语言回退命中 */
	viaLang: boolean;
	/** 按 fallback 顺序实际尝试过的语言（诊断用） */
	triedLangs: string[];
	/** 规范形式路径（按 normalize 配置计算） */
	canonicalPath: string;
	/** 是否需要规范化重定向 */
	needNormalize: boolean;
	/** 是否落在语言版本路径上（用于跳过规范化） */
	isLangPath: boolean;
}

const CANON_TEMPLATES: Record<string, string> = {
	slash: "/{path}/",
	"no-slash": "/{path}",
	"index-html": "/{path}/index.html",
};

/** 按配置算出规范路径 */
export function canonicalPathOf(base: string): string {
	const n = routing.normalize;
	const t = n.canonicalTemplate || CANON_TEMPLATES[n.canonical] || "/{path}/";
	// 根路径恒为 /：即使 canonical 是 index-html 或自定义模板，
	// 也不允许 / 被规范化成 /index.html
	return base === "" ? "/" : renderTemplate(t, { path: base, lang: "" });
}

/**
 * 解析一个同源页面 URL。
 * 顺序：直接候选 → （防循环判定）→ 语言候选（按 fallback 顺序）→ 判定是否需要规范化。
 */
export async function resolveRoute(
	url: URL,
	clientId?: string | null,
): Promise<RouteResolution> {
	const cfg = routing;
	// 非阻塞：清单未就位时立即返回空 → blank.empty → 调用方直接透传，不为清单等待
	const manifest = await ensureManifestNonBlocking();
	const pathname = url.pathname;
	const base = basePathOf(pathname);
	const canonical = canonicalPathOf(base);
	const knownLangs = scanLangs(manifest || {});
	const isLangPath = endsWithLang(base, knownLangs);

	const blank: RouteResolution = {
		empty: false,
		base,
		key: null,
		entry: null,
		lang: null,
		viaLang: false,
		triedLangs: [],
		canonicalPath: canonical,
		needNormalize: false,
		isLangPath,
	};

	if (!manifest || !Object.keys(manifest).length) {
		blank.empty = true;
		return blank;
	}

	const has = (k: string): boolean => Object.hasOwn(manifest, k);

	const fillDirect = (): boolean => {
		for (const k of directCandidates(base)) {
			if (has(k)) {
				blank.key = k;
				blank.entry = manifest[k];
				blank.viaLang = false;
				blank.lang = null;
				return true;
			}
		}
		return false;
	};

	// ① 严格模式：直接形式命中就停，不再找语言版本
	if (!cfg.preferLangVersion) fillDirect();

	// ② 语言形式（路径末段不是语言时才插语言目录）
	if (!blank.entry && !isLangPath) {
		const wanted = cfg.useClientLang
			? await langForAsync(clientId)
			: normalizeLang(ERROR_PAGE_DEFAULT_LANG);
		const allLangs = scanLangs(manifest);

		// 找出 base 下真实存在语言版本的 langs
		const available: string[] = [];
		for (const l of allLangs) {
			if (langCandidates(base, l).some(has)) available.push(l);
		}
		// wanted 也要试（可能不在扫描集合里）
		if (available.indexOf(wanted) < 0 && langCandidates(base, wanted).some(has))
			available.push(wanted);

		const ordered = orderLangs(available, wanted);
		for (const l of ordered) {
			blank.triedLangs.push(l);
			const hit = langCandidates(base, l).find(has);
			if (hit) {
				blank.key = hit;
				blank.entry = manifest[hit];
				blank.lang = l;
				blank.viaLang = true;
				break;
			}
		}
	}

	// ③ preferLangVersion 模式下语言没命中 → 补查直接形式，避免把普通页判成 miss
	if (cfg.preferLangVersion && !blank.entry) fillDirect();

	// ④ 是否需要强制规范化
	const n = cfg.normalize;
	if (n.enabled) {
		// 根跳过只针对字面根 /：/index.html 仍会归一到 /（canonical 恒为 /，
		// 不会出现 / ↔ /index.html 来回跳）
		const rootSkip = n.skipRoot && pathname === "/";
		const langSkip = n.skipIfLangPath && isLangPath;
		const manifestOk = !n.onlyForManifest || !!blank.entry;
		// 文件类路径（/rss.xml、/robots.txt、/favicon.svg…）不能目录化：
		// 它们虽是导航请求，但补尾斜杠只会得到 404。仅 html/htm 参与页面归一。
		const lastSeg = pathname.slice(pathname.lastIndexOf("/") + 1);
		const extMatch = /\.([a-z0-9]+)$/i.exec(lastSeg);
		const ext = extMatch ? extMatch[1].toLowerCase() : "";
		const skipExt = n.skipPathsWithExtension !== false;
		const allowedExt = n.normalizeExtensions ?? ["html", "htm"];
		const fileSkip =
			skipExt && ext !== "" && !allowedExt.includes(ext);
		// 已命中就直接规范化；未命中但 onlyForManifest=false 时也规范化
		blank.needNormalize =
			!rootSkip &&
			!langSkip &&
			!fileSkip &&
			manifestOk &&
			pathname !== canonical;
	}

	return blank;
}

/* ============================ 构造响应 ============================ */

function head(extra: Record<string, string>): Headers {
	const h = new Headers(extra);
	h.set("cache-control", "no-store"); // 规范化/语言重定向不能被缓存成永久状态
	return h;
}

/** 重定向响应（不用 Response.redirect，以便加诊断头与 no-store） */
export function redirectResponse(
	to: string,
	status: number,
	reason: string,
): Response {
	const headers = head({ Location: to });
	if (routing.markHeader) headers.set("X-SW-Route", reason);
	return new Response(null, {
		status,
		statusText: status === 302 ? "Found" : "Moved Permanently",
		headers,
	});
}

/**
 * HTML 重定向页：`<meta refresh>` + `<script>location.replace>` 双保险。
 *
 * 个别浏览器会拒绝跟随 SW respondWith 返回的 3xx 重定向（跳转失败/白屏），
 * 返回 200 的 HTML 跳转页兼容性最好：script 即刻 replace（不污染历史记录），
 * meta refresh 兜底，noscript 提供手动链接。
 */
export function htmlRedirectResponse(to: string, reason: string): Response {
	const meta = to.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
	// JSON.stringify 转义引号；再把 `<` 转成 unicode 转义，防止 </script> 提前闭合
	const js = JSON.stringify(to).replace(/</g, "\\u003c");
	const html =
		'<!doctype html><html><head><meta charset="utf-8">' +
		`<meta http-equiv="refresh" content="0; url=${meta}">` +
		`<link rel="canonical" href="${meta}">` +
		"<title>Redirecting…</title>" +
		`<script>location.replace(${js})</script>` +
		"</head><body>" +
		`<noscript><a href="${meta}">Redirect</a></noscript>` +
		"</body></html>";
	const headers = head({ "content-type": "text/html; charset=utf-8" });
	if (routing.markHeader) headers.set("X-SW-Route", reason);
	return new Response(html, { status: 200, headers });
}

/** 命中的语言 key → 对外 URL（重定向目标用目录形式更友好） */
export function langUrlOf(key: string, lang: string): string {
	let p = key;
	if (/\/index\.html?$/i.test(p)) p = p.replace(/\/index\.html?$/i, "/");
	if (!p.endsWith("/")) p += "/";
	return absUrl(p);
}

/**
 * 劫持：直接返回语言版本的 HTML 内容（URL 不变）。
 * 走缓存优先；未命中且本源可达才回源，并记账避免 prefetch 二次下载。
 */
export async function serveLangPage(
	r: RouteResolution,
	ctx: FetchCtx,
	url: URL,
): Promise<Response> {
	const t0 = Date.now();
	const cache = await getCache();
	const key = r.key!;
	const cacheUrl = absUrl(key);
	let res = await cache
		.match(cacheUrl, { ignoreVary: MATCH_IGNORE_VARY })
		.catch(() => undefined);
	if (res) res = await materializeHit(res); // 物化，绕开 WebKit 流式 bug

	if (!res) {
		if (!isReachable(ORIGIN)) {
			return new Response("origin unreachable", {
				status: 503,
				statusText: "Service Unavailable",
			});
		}
		try {
			const fresh = await fetchWithTimeout(cacheUrl, NETWORK_TIMEOUT_MS, {
				credentials: "same-origin",
			});
			markNetOk(ORIGIN);
			if (!fresh.ok) return fresh; // 让调用方回落到正常流程
			res = fresh;
			await cache.put(cacheUrl, fresh.clone()).catch(() => undefined);
			noteSatisfied(key);
		} catch {
			markNetFail(ORIGIN);
			return new Response("origin unreachable", {
				status: 503,
				statusText: "Service Unavailable",
			});
		}
	}

	let out = res;
	if (r.entry && r.entry.pragmas.status != null)
		out = applyPragmaStatus(out, r.entry.pragmas.status);
	const ms = Date.now() - t0;
	mark("i18n", ms, url.href, "document");

	const final = finalize(out, url.href, "i18n", ms);
	if (routing.markHeader && final.type !== "opaque") {
		const h = new Headers(final.headers);
		h.set("X-SW-Route", `lang:${r.lang}`);
		h.set("X-SW-Lang", r.lang || "");
		return new Response(final.body, {
			status: final.status,
			statusText: final.statusText,
			headers: h,
		});
	}
	return final;
}

/**
 * fetch 事件入口。返回 Response 表示 SW 直接接管，null 表示继续正常流程。
 */
export async function handleRouting(
	ctx: FetchCtx,
	url: URL,
	req: Request,
	dest: string,
	acceptHtml: boolean,
): Promise<Response | null> {
	const cfg = routing;
	if (!cfg.enabled || url.origin !== ORIGIN) return null;

	// 只处理页面类请求：CSS/JS/图片走原来的缓存链路，避免每个资源都扫一遍清单语言表
	const isPage =
		req.mode === "navigate" ||
		dest === "document" ||
		acceptHtml ||
		/text\/html/i.test(req.headers.get("accept") || "");
	if (!isPage) return null;

	const r = await resolveRoute(url, ctx.clientId);
	if (r.empty) return null; // 清单未加载，别乱重定向

	// ① 强制 URL 规范化优先：先跳转，下一次请求再命中劫持
	if (r.needNormalize) {
		const to = new URL(r.canonicalPath, url.origin).href + url.search;
		mark("redirect", 0, req.url, req.destination);
		return routing.redirectMode === "html"
			? htmlRedirectResponse(to, "normalize")
			: redirectResponse(to, cfg.normalize.status, "normalize");
	}

	// ② 只有「通过语言回退命中」才需要处理；直接命中的交给正常流程
	if (!r.viaLang || !r.entry) return null;

	if (cfg.hijackAction === "off") return null;

	if (cfg.hijackAction === "redirect") {
		const to = langUrlOf(r.key!, r.lang!);
		mark("redirect", 0, req.url, req.destination);
		return routing.redirectMode === "html"
			? htmlRedirectResponse(to, `lang-redirect:${r.lang}`)
			: redirectResponse(to, cfg.redirectStatus, `lang-redirect:${r.lang}`);
	}

	// 'serve'：劫持返回内容
	return serveLangPage(r, ctx, url);
}

export { sw };
