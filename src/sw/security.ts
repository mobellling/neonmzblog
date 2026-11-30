/// <reference lib="webworker" />
/* ==========================================================================
 * security.ts —— XSS / 第三方注入防护
 *
 * 场景：页面被注入了 <script src="https://evil.com/x.js">，或样式被第三方改写。
 * SW 是唯一能在「代码执行之前」拦下这类请求的位置 —— CSP 需要服务端配合，
 * 而 SW 可以在客户端独立生效。
 *
 * 判定顺序：
 *   1) 是否受管控（destination / 同源 / 导航）
 *   2) paranoid 硬性规则
 *   3) 名单判定（allowlist / denylist）
 *   4) 命中 → action；未命中 → 放行
 * ========================================================================== */

import type { From } from "./config";
import { security } from "./config";
import { broadcast, globToRegExp, mark, ORIGIN, sw } from "./core";
export type SecurityAction = "block" | "drop" | "allow";

export interface SecurityVerdict {
	/** 最终结果 */
	action: SecurityAction;
	/** 判定依据，便于排查 */
	reason: string;
	/** 命中的规则（若有） */
	rule?: string;
	/** 是否需要 SW 接管响应（'allow' 时不需要） */
	handled: boolean;
}

interface CompiledRules {
	domains: { raw: string; exact: string; suffix: string }[];
	urlPrefixes: string[];
	pathMatchers: RegExp[];
}

let compiled: CompiledRules | null = null;
let compiledFor: unknown = null;

/* ============================ 规则编译 ============================ */

/**
 * 域名规则 → { exact, suffix }
 *   'example.com'     → exact = 'example.com'（只匹配自身）
 *   '*.example.com'   → suffix = '.example.com'（匹配子域，不匹配自身）
 *   '*'               → 匹配所有域名
 */
function compile(): CompiledRules {
	const cfg = security;
	return {
		domains: cfg.domains.map((raw) => {
			const d = String(raw).trim().toLowerCase().replace(/:\d+$/, ""); // 去掉端口
			if (d === "*") return { raw, exact: "", suffix: "*" };
			if (d.startsWith("*.")) return { raw, exact: "", suffix: d.slice(1) }; // '.example.com'
			return { raw, exact: d, suffix: "" };
		}),
		urlPrefixes: cfg.urlPrefixes.map((p) => String(p).trim()),
		pathMatchers: cfg.pathPatterns.map(globToRegExp),
	};
}

function rules(): CompiledRules {
	const cfg = security;
	if (compiled && compiledFor === cfg) return compiled;
	compiled = compile();
	compiledFor = cfg;
	return compiled;
}

/** 供运行时改配置后重置 */
export function resetSecurityRules(): void {
	compiled = null;
	compiledFor = null;
}

/* ============================ 匹配 ============================ */

function domainMatches(hostname: string): string | null {
	const r = rules();
	const h = hostname.toLowerCase();
	for (const d of r.domains) {
		if (d.suffix === "*") return d.raw;
		if (d.exact && h === d.exact) return d.raw;
		if (d.suffix && h.endsWith(d.suffix)) return d.raw; // '.example.com' → a.example.com
	}
	return null;
}

function prefixMatches(href: string): string | null {
	const r = rules();
	for (const p of r.urlPrefixes) {
		if (p && href.startsWith(p)) return p;
	}
	return null;
}

function pathMatches(pathname: string): string | null {
	const r = rules();
	for (let i = 0; i < r.pathMatchers.length; i++) {
		if (r.pathMatchers[i].test(pathname)) return security.pathPatterns[i];
	}
	return null;
}

/** 任一规则命中则返回规则原文 */
export function matchedRule(url: URL): string | null {
	return (
		prefixMatches(url.href) ||
		domainMatches(url.hostname) ||
		pathMatches(url.pathname)
	);
}

/* ============================ 主判定 ============================ */

/** 该请求是否在管控范围内 */
export function inScope(
	url: URL,
	dest: string,
	isNavigation: boolean,
): boolean {
	const cfg = security;
	if (cfg.mode === "off") return false;

	if (isNavigation) return cfg.includeNavigations;
	if (dest === "document") return cfg.includeIframes; // 非导航的 document = iframe
	if (url.origin === ORIGIN && cfg.allowSameOrigin) return false;

	return cfg.destinations.indexOf(dest) >= 0;
}

export function evaluate(
	url: URL,
	dest: string,
	isNavigation: boolean,
	requestMode: string,
): SecurityVerdict {
	const cfg = security;

	if (!inScope(url, dest, isNavigation)) {
		return { action: "allow", reason: "out-of-scope", handled: false };
	}

	// 硬性规则：no-cors 的可执行资源无法审计，默认拒绝
	if (
		cfg.paranoid.blockOpaqueExecutable &&
		requestMode === "no-cors" &&
		(dest === "script" || dest === "style")
	) {
		return {
			action: cfg.action === "allow" ? "drop" : cfg.action,
			reason: "opaque-executable",
			handled: true,
		};
	}

	const rule = matchedRule(url);

	if (cfg.mode === "allowlist") {
		// 白名单：命中才放行，其余一律拦截
		if (!rule) {
			return {
				action: cfg.action === "allow" ? "block" : cfg.action,
				reason: "not-in-allowlist",
				handled: true,
			};
		}
		return { action: "allow", reason: "allowlist-hit", rule, handled: false };
	}

	// 黑名单：命中才拦截
	if (rule) {
		return {
			action: cfg.action === "allow" ? "block" : cfg.action,
			reason: "denylist-hit",
			rule,
			handled: true,
		};
	}
	return { action: "allow", reason: "not-in-denylist", handled: false };
}

/* ============================ 响应构造 ============================ */

const securityLog: {
	url: string;
	dest: string;
	action: string;
	reason: string;
	rule?: string;
	ts: number;
}[] = [];

export function getSecurityLog(): typeof securityLog {
	return securityLog.slice();
}

export function clearSecurityLog(): void {
	securityLog.length = 0;
}

function record(url: string, dest: string, v: SecurityVerdict): void {
	securityLog.push({
		url,
		dest,
		action: v.action,
		reason: v.reason,
		rule: v.rule,
		ts: Date.now(),
	});
	if (securityLog.length > security.keepLog) securityLog.shift();

	if (security.log) {
		console.warn(
			`[sw:security] ${v.action} ${dest} ${url} (${v.reason}${v.rule ? ", rule=" + v.rule : ""})`,
		);
	}
	if (security.broadcast) {
		broadcast({
			type: "sw:security",
			action: v.action,
			reason: v.reason,
			rule: v.rule,
			url,
			dest,
		});
	}
}

/** 按 action 构造响应 */
export function buildResponse(
	v: SecurityVerdict,
	url: URL,
	dest: string,
): Response {
	record(url.href, dest, v);

	if (v.action === "drop") {
		// 网络级失败：脚本/样式加载中断，等价于「请求被丢弃」
		// 不要用 204/空 200 —— 那会让 <script> 拿到一个"成功但空"的模块，可能触发 TypeError 掩盖真实原因
		return Response.error();
	}

	const b = security.blockResponse;
	const headers = new Headers(b.headers || {});
	if (b.contentType && !headers.has("content-type"))
		headers.set("content-type", b.contentType);
	// 明确不可缓存，避免被 CDN / 浏览器后续复用成一个"永久 403"
	if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
	headers.set("X-SW-Security", `${v.action}:${v.reason}`);

	return new Response(b.body, {
		status: b.status,
		statusText: b.statusText || "",
		headers,
	});
}

/**
 * 在 fetch 事件里做安全判定。
 * 返回 Response 表示需要 SW 接管（拦截）；返回 null 表示放行。
 */
export function guard(
	event: { request: Request },
	url: URL,
	dest: string,
): Response | null {
	const cfg = security;
	if (cfg.mode === "off") return null;

	const req = event.request;
	const isNavigation = req.mode === "navigate";
	const v = evaluate(url, dest, isNavigation, String(req.mode));

	// 放行：不做 mark，交给后续流程统计，避免每个请求都被计两次
	if (v.action === "allow" || !v.handled) return null;

	mark(
		(v.action === "drop" ? "blocked-drop" : "blocked") as From,
		0,
		req.url,
		req.destination,
	);
	return buildResponse(v, url, dest);
}

/** 放行标记：便于在 DevTools 里确认某资源确实通过了安全判定 */
export function allowHeaders(): Record<string, string> {
	return security.markAllowed ? { "X-SW-Security": "allow" } : {};
}

/** 供 sw:perf / 调试查询 */
export function securityStats(): {
	mode: string;
	domains: number;
	prefixes: number;
	paths: number;
	blocked: number;
} {
	const cfg = security;
	return {
		mode: cfg.mode,
		domains: cfg.domains.length,
		prefixes: cfg.urlPrefixes.length,
		paths: cfg.pathPatterns.length,
		blocked: securityLog.length,
	};
}

export { sw };
