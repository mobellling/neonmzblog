/// <reference lib="dom" />
/* ==========================================================================
 * register.ts —— 页面侧接入（纯 ESM）
 *
 * 约束：
 *  1) 不挂载任何 window.* 全局
 *  2) 不读写 localStorage —— 语言由外部通过 setLanguage() 传入
 *  3) 所有能力以具名导出的方式提供，业务侧 import 使用
 * ========================================================================== */

/* 消息类型常量：必须与 src/messages.ts 中的 case 分支保持一致 */
const MSG = {
	SYNC: "sw:sync",
	VISIBILITY: "sw:visibility",
	LANG: "sw:lang",
	NET: "sw:net",
	REFRESH: "sw:refresh",
	PRECACHE: "sw:precache",
	FILL_MISSING: "sw:fill-missing",
	PREFETCH_ERROR_PAGES: "sw:prefetch-error-pages",
	HEADERS_RELOAD: "sw:headers-reload",
	WARM: "sw:warm",
	PERF: "sw:perf",
	SKIP_WAITING: "sw:skip-waiting",
	STATUS: "sw:status",
	CLEAR: "sw:clear",
	NET_RESET: "sw:net-reset",
	ROUTING_SET: "sw:routing-set",
	SECURITY: "sw:security",
	SECURITY_SET: "sw:security-set",
} as const;

/* ============================ 类型 ============================ */

/** 安全拦截记录 */
export interface SecurityLogEntry {
	url: string;
	dest: string;
	action: string;
	reason: string;
	rule?: string;
	ts: number;
}

/** 安全策略统计 */
export interface SecurityStats {
	mode: string;
	domains: number;
	prefixes: number;
	paths: number;
	blocked: number;
}

/** 运行时可覆盖的多语言路由配置 */
export interface RoutingPatch {
	enabled?: boolean;
	preferLangVersion?: boolean;
	useClientLang?: boolean;
	langFallback?: string[] | null;
	hijackAction?: "serve" | "redirect" | "off";
	redirectStatus?: number;
	/** SW 重定向实现方式：'http' = 3xx（个别浏览器拒绝跟随）；'html' = 200 HTML 跳转页 */
	redirectMode?: "http" | "html";
	normalize?: {
		enabled?: boolean;
		canonical?: "slash" | "no-slash" | "index-html";
		canonicalTemplate?: string | null;
		status?: number;
		onlyForManifest?: boolean;
		skipIfLangPath?: boolean;
		skipRoot?: boolean;
		/** 带扩展名的文件类路径不做目录化归一（/rss.xml 不能变 /rss.xml/） */
		skipPathsWithExtension?: boolean;
		/** 仍参与页面归一化的扩展名（默认 html/htm） */
		normalizeExtensions?: string[];
	};
}

/** 运行时可覆盖的安全配置片段 */
export interface SecurityPatch {
	mode?: "off" | "allowlist" | "denylist";
	destinations?: string[];
	includeIframes?: boolean;
	includeNavigations?: boolean;
	allowSameOrigin?: boolean;
	domains?: string[];
	urlPrefixes?: string[];
	pathPatterns?: string[];
	action?: "block" | "drop" | "allow";
	blockResponse?: {
		status?: number;
		statusText?: string;
		body?: string;
		contentType?: string;
		headers?: Record<string, string>;
	};
	broadcast?: boolean;
	log?: boolean;
	paranoid?: { blockOpaqueExecutable?: boolean };
}

export interface RefreshResult {
	url: string;
	ok: boolean;
	status: number;
	opaque: boolean;
	cached: boolean;
	inManifest: boolean;
	reason?: string;
}

export interface RegisterOptions {
	/** sw.js 的 URL，默认 '/sw.js' */
	url?: string;
	/** 注册 scope，默认 '/' */
	scope?: string;
	/** 定时检测更新间隔（ms），默认 60000；0 表示不自动轮询 */
	syncIntervalMs?: number;
	/** 初始语言；不传则等外部调用 setLanguage() */
	language?: string;
	/** 是否上报页面可见性（用于 SW 的前台优先调度），默认 true */
	reportVisibility?: boolean;
	/** 是否上报网络状态，默认 true */
	reportNetwork?: boolean;
	/** 注册成功后是否立即触发一次更新检查，默认 true */
	syncOnRegister?: boolean;
}

/** 可订阅的事件名 */
export type SwEventType =
	| "update"
	| "refreshed"
	| "filled"
	| "warmed"
	| "perf"
	| "status"
	| "lang"
	| "headers"
	| "net"
	| "precache-progress"
	| "precache-done"
	| "ready"
	| "error"
	| "security"
	| "routing";

export interface SwEventMap {
	update: { updated: string[]; removed: string[]; hasEntryUpdate: boolean };
	refreshed: { results: RefreshResult[] };
	filled: { filled: string[] };
	warmed: { warmed: number };
	perf: Record<string, unknown>;
	status: Record<string, unknown>;
	lang: { lang: string };
	headers: Record<string, unknown>;
	net: { online: boolean };
	"precache-progress": { done: number; total: number; mode?: string };
	"precache-done": { total: number; mode?: string };
	ready: { registration: ServiceWorkerRegistration };
	error: { message: string; error?: unknown };
	security: SecurityStats & { log: SecurityLogEntry[] };
	routing: Record<string, unknown>;
}

type Handler<T> = (payload: T) => void;

/* ============================ 内部状态 ============================ */

const DEFAULTS: Required<RegisterOptions> = {
	url: "/sw.js",
	scope: "/",
	syncIntervalMs: 60 * 1000,
	language: "",
	reportVisibility: true,
	reportNetwork: true,
	syncOnRegister: true,
};

let opts: Required<RegisterOptions> = { ...DEFAULTS };
let registration: ServiceWorkerRegistration | null = null;
/** 外部通过 setLanguage() 传入的语言；仅存内存，绝不落 storage */
let currentLang = "";
let listenersInstalled = false;
let timer: ReturnType<typeof setInterval> | null = null;
let seq = 0;

const handlers = new Map<string, Set<Handler<unknown>>>();
/** 带 id 的请求，等待 SW 回执 */
const pending = new Map<
	number,
	{ resolve: (v: unknown) => void; event: string }
>();

/* ============================ 事件 ============================ */

/** 订阅 SW 推送的事件，返回取消订阅函数 */
export function on<K extends SwEventType>(
	type: K,
	handler: Handler<SwEventMap[K]>,
): () => void {
	let set = handlers.get(type);
	if (!set) {
		set = new Set();
		handlers.set(type, set);
	}
	set.add(handler as Handler<unknown>);
	return () => {
		const s = handlers.get(type);
		if (s) s.delete(handler as Handler<unknown>);
	};
}

/** 一次性订阅 */
export function once<K extends SwEventType>(
	type: K,
	handler: Handler<SwEventMap[K]>,
): () => void {
	const off = on(type, (p) => {
		off();
		handler(p);
	});
	return off;
}

function emit(type: string, payload: unknown): void {
	const set = handlers.get(type);
	if (!set) return;
	for (const h of Array.from(set)) {
		try {
			h(payload);
		} catch (err) {
			console.error("[sw-register] listener error", err);
		}
	}
}

/* ============================ 通信 ============================ */

function supported(): boolean {
	return typeof navigator !== "undefined" && "serviceWorker" in navigator;
}

async function target(): Promise<ServiceWorker | null> {
	if (!supported()) return null;
	const c = navigator.serviceWorker.controller;
	if (c) return c;
	try {
		const r = await navigator.serviceWorker.ready;
		return r.active || null;
	} catch {
		return null;
	}
}

/**
 * 发消息给 SW。
 * controller 就绪时同步发送（零延迟）；否则等 ready 后补发（首次注册场景）。
 */
function post(msg: Record<string, unknown>): Promise<boolean> {
	if (!supported()) return Promise.resolve(false);
	const c = navigator.serviceWorker.controller;
	if (c) {
		c.postMessage(msg);
		return Promise.resolve(true);
	}
	return target().then((t) => {
		if (!t) return false;
		t.postMessage(msg);
		return true;
	});
}

/** 发消息并等待带同一 id 的回执 */
function request<T>(
	event: string,
	msg: Record<string, unknown>,
): Promise<T | null> {
	const id = ++seq;
	return new Promise<T | null>((resolve) => {
		pending.set(id, { resolve: resolve as (v: unknown) => void, event });
		void post(Object.assign({ id }, msg));
	});
}

function dispatch(data: Record<string, unknown>): void {
	const id = typeof data.id === "number" ? data.id : 0;
	if (id) {
		const p = pending.get(id);
		if (p) {
			pending.delete(id);
			p.resolve(data);
		}
	}
	const type = String(data.type || "");
	if (!type.startsWith("sw:")) return;
	emit(type.slice(3), data); // 'sw:update' → 'update'
}

/* ============================ 生命周期 ============================ */

function installListeners(): void {
	if (listenersInstalled || !supported()) return;
	listenersInstalled = true;

	navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
		dispatch((event.data || {}) as Record<string, unknown>);
	});

	// SW 进程被回收后重新接管：把内存里的语言再发一次（不读 storage）
	navigator.serviceWorker.addEventListener("controllerchange", () => {
		if (currentLang) void post({ type: MSG.LANG, lang: currentLang });
	});

	if (opts.reportVisibility && typeof document !== "undefined") {
		const report = (): void => {
			void post({
				type: MSG.VISIBILITY,
				visible: document.visibilityState === "visible",
				lang: currentLang || undefined,
				online:
					typeof navigator === "undefined" ? true : navigator.onLine !== false,
			});
		};
		document.addEventListener("visibilitychange", report);
		report();
	}

	if (opts.reportNetwork && typeof window !== "undefined") {
		window.addEventListener("online", () => {
			void post({ type: MSG.NET, online: true });
			void post({ type: MSG.SYNC });
		});
		window.addEventListener("offline", () => {
			void post({ type: MSG.NET, online: false });
		});
	}

	if (opts.syncIntervalMs > 0 && typeof document !== "undefined") {
		timer = setInterval(() => {
			if (document.visibilityState === "visible") void post({ type: MSG.SYNC });
		}, opts.syncIntervalMs);
	}
}

/**
 * 注册 Service Worker。
 * 不读 storage、不写 storage，语言完全由外部 setLanguage() 驱动。
 */
export function registerSW(
	options: RegisterOptions = {},
): Promise<ServiceWorkerRegistration | null> {
	opts = Object.assign({}, DEFAULTS, options);
	if (!supported()) {
		emit("error", { message: "serviceWorker not supported" });
		return Promise.resolve(null);
	}
	installListeners();

	return navigator.serviceWorker
		.register(opts.url, { scope: opts.scope })
		.then((r) => {
			registration = r;
			// 注册完成时 controller 可能还是 null，等 ready 再补发语言
			if (currentLang) void post({ type: MSG.LANG, lang: currentLang });
			if (opts.syncOnRegister) void post({ type: MSG.SYNC });
			emit("ready", { registration: r });
			return r;
		})
		.catch((err: unknown) => {
			emit("error", { message: "register failed", error: err });
			return null;
		});
}

/** 注销 SW 并清理本模块安装的监听 */
export function unregisterSW(): Promise<boolean> {
	if (timer) {
		clearInterval(timer);
		timer = null;
	}
	listenersInstalled = false;
	handlers.clear();
	pending.clear();
	const r = registration;
	registration = null;
	if (!r) return Promise.resolve(false);
	return r.unregister().catch(() => false);
}

/** 当前注册对象 */
export function getRegistration(): ServiceWorkerRegistration | null {
	return registration;
}

/* ============================ API ============================ */

/**
 * 设置语言。由外部在切换语言时调用（本模块不碰 localStorage）。
 * 例：setLanguage(localStorage.getItem('language') ?? 'en') —— storage 读写由业务侧负责。
 */
export function setLanguage(lang: string): void {
	const l = String(lang == null ? "" : lang).trim();
	if (!l) return;
	currentLang = l;
	void post({ type: MSG.LANG, lang: l });
}

/** 读取当前语言（内存态，非 storage） */
export function getLanguage(): string {
	return currentLang;
}

/** 立即触发一次更新检查 */
export function syncNow(mode: "background" | "install" = "background"): void {
	void post({ type: MSG.SYNC, mode });
}

/**
 * 强制刷新任意 URL（常用于清单外资源）。
 * 缓存 key 恒为原始 URL，opaque 响应原样存储。
 */
export function refresh(
	urls: string | string[],
	options: {
		priority?: string;
		destination?: string;
		mode?: string;
		credentials?: string;
	} = {},
): Promise<RefreshResult[]> {
	const list = Array.isArray(urls) ? urls : [urls];
	return request<{ results: RefreshResult[] }>("refreshed", {
		type: MSG.REFRESH,
		urls: list,
		options,
	}).then((d) => (d && Array.isArray(d.results) ? d.results : []));
}

/** 补全清单里有但缓存缺失的文件 */
export function fillMissing(): void {
	void post({ type: MSG.FILL_MISSING });
}

/** 预取某语言（默认当前语言）的错误页 */
export function prefetchErrorPages(lang?: string): void {
	void post({
		type: MSG.PREFETCH_ERROR_PAGES,
		lang: lang || currentLang || undefined,
	});
}

/** 重新加载 _headers 规则 */
export function reloadHeaders(): void {
	void post({ type: MSG.HEADERS_RELOAD });
}

/** 预热内存缓存；不传 urls 则按清单入口文件预热 */
export function warm(urls?: string[]): void {
	void post({ type: MSG.WARM, urls });
}

/** 取性能与状态快照 */
export function getPerf(reset = false): void {
	void post({ type: MSG.PERF, reset });
}

/** 取缓存与清单状态 */
export function getStatus(): void {
	void post({ type: MSG.STATUS });
}

/** 让等待中的新 SW 立即接管（刷新动作由业务侧决定） */
export function applyUpdate(): void {
	void post({ type: MSG.SKIP_WAITING });
}

/** 清空缓存并重装（慎用） */
export function clearAll(): void {
	void post({ type: MSG.CLEAR });
}

/**
 * 运行时覆盖安全策略（改完立即生效，无需重新部署 SW）。
 * 例：迁移期先观察，只记录不拦截 → setSecurity({ mode: 'off' })
 *     收紧 → setSecurity({ mode: 'allowlist', domains: ['cdn.mine.com'] })
 */
export function setRouting(patch: RoutingPatch): void {
	void post({ type: MSG.ROUTING_SET, routing: patch });
}

export function setSecurity(patch: SecurityPatch): void {
	void post({ type: MSG.SECURITY_SET, security: patch });
}

/** 查询安全策略统计与拦截记录（通过 on('security') 接收） */
export function getSecurity(reset = false): void {
	void post({ type: MSG.SECURITY, reset });
}

/**
 * 重置可达状态（用户点「重试」时调用）。
 * 不传 origin 则重置本源；网站恢复后跨源资源不受影响，无需调用。
 */
export function retryOrigin(origin?: string): void {
	void post({ type: MSG.NET_RESET, origin });
}

/** 全量预缓存 */
export function precache(): void {
	void post({ type: MSG.PRECACHE });
}
