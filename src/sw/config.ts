/// <reference lib="webworker" />
/* ==========================================================================
 * config.ts —— 全部可调项集中在此
 *
 * 设计说明（tree-shaking 友好）：
 *  - 常量一律平铺为具名 export const：terser 可直接内联与常量折叠，
 *    未被引用的特性块整块消失，不再被单个巨型 CONFIG 对象拖着走。
 *  - 仅 security 与 routing 保留对象形态：messages.ts 的 sw:security-set /
 *    sw:routing-set 运行时补丁通过 Object.assign 原地修改，扁平化后无法热更新。
 * ========================================================================== */

/** 优先级：数值越小越先执行 */
export const P = { CRITICAL: 0, HIGH: 1, NORMAL: 2, LOW: 3, IDLE: 4 } as const;
export type PName = keyof typeof P;

const PNUM = P as unknown as Record<string, number>;

/** 名称 → 优先级数值（未知名称回落 NORMAL） */
export function pOf(name: string | number | undefined | null): number {
	if (typeof name === "number") return name;
	const v = name ? PNUM[name] : undefined;
	return typeof v === "number" ? v : P.NORMAL;
}

/** 后台任务（预下载 / 后台更新）—— 走独立额度，不侵占前台并发 */
export const isBackground = (p: number): boolean => p >= P.LOW;

/* ------------------------------ 类型 ------------------------------ */

/** 清单里 hash 之后、以逗号分隔的 pragma */
export interface Pragmas {
	/** 永不写入缓存，每次走网络 */
	nocache: boolean;
	/**
	 * 清单里登记但不预下载 / 不入缓存预热。
	 * 用于加密文章页与加密载荷：manifestOnly 仍能识别 URL，SW 不会主动缓存。
	 */
	noprefetch: boolean;
	/** 内容哈希资源，永不失效、不参与后台再校验 */
	permanent: boolean;
	/** 存活秒数；过期后 stale-while-revalidate */
	ttl: number | null;
	/** 强制以该状态码返回（如 status=404 用于静态托管的错误页） */
	status: number | null;
}

export interface ManifestEntry {
	hash: string;
	pragmas: Pragmas;
}

/** 清单快照：清单原始路径 → 条目 */
export type Manifest = Record<string, ManifestEntry>;

export interface HeaderRule {
	glob: string;
	matcher: RegExp;
	headers: [string, string][];
}

/** 请求来源，用于 X-SW-From 诊断头 */
export type From =
	| "memory"
	| "cache"
	| "network"
	| "miss"
	| "error-page"
	| "nav-fallback"
	| "offline-miss"
	| "passthrough"
	| "bypass"
	| "error"
	// —— 安全拦截 ——
	| "manifest-miss" // 清单里没登记，直接判 404（未回源）
	| "orphan" // 宽限期内的旧资源：清单已不登记但老 HTML 仍引用，用缓存伺服
	| "i18n" // 多语言劫持：直接返回该语言版本 HTML
	| "redirect" // URL 规范化 / 语言版本重定向（302）
	| "blocked" // 返回了 blockResponse（403 / 200 空等）
	| "blocked-drop" // Response.error()，网络级丢弃
	| "allow"; // 通过安全判定

/* ------------------------------ 清单与辅助文件 ------------------------------ */

export const MANIFEST_URL = "/_hash";
/** _headers 文件；它本身会被 _hash 索引，因此可直接从缓存读取 */
export const HEADERS_FILE = "/_headers";
export const CACHE_NAME = "app-static-v1";
export const META_CACHE_NAME = "app-meta-v1";
export const MANIFEST_KEY = "/__hash_manifest__.json";
export const HEADERS_KEY = "/__header_rules__.json";
export const TTL_PREFIX = "/__ttl__/";
export const LANG_KEY = "/__lang__.txt";
export const OPAQUE_INDEX_KEY = "/__opaque_index__.json";
/** 从清单移除但仍在宽限期内的旧资源名单（graveyard） */
export const REMOVED_KEY = "/__removed__.json";

/* ------------------------------ 调度：实时与后台分账 ------------------------------ */

/** CRITICAL/HIGH/NORMAL 可用槽位 */
export const REALTIME_LIMIT = 6;
/** LOW/IDLE（预下载、后台更新）可用槽位 */
export const BACKGROUND_LIMIT = 2;
export const NETWORK_TIMEOUT_MS = 10000;
export const QUEUE_TIMEOUT_MS = 15000;
/** 合并同一 URL 的并发网络请求 */
export const COALESCE = true;

/* ------------------------------ 预下载（清单全量） ------------------------------ */

export const PRECACHE_ALL_ON_INSTALL = true;
export const PRECACHE_REPORT_PROGRESS = true;
/** 入口走实时额度，install 会等它 */
export const PRECACHE_ENTRY_PRIORITY = "HIGH";
/** 其余走后台额度，install 不等 */
export const PRECACHE_REST_PRIORITY = "LOW";
export const PRECACHE_FILL_MISSING_ON_ACTIVATE = true;
export const PRECACHE_WARM_PATHS: string[] | null = null;
export const SYNC_INTERVAL_MS: number = 60 * 1000;

/** 清单外同源静态资源是否按需缓存 */
export const CACHE_OUTSIDE_MANIFEST = true;

/**
 * 从清单移除的旧资源的宽限期（graveyard TTL）。
 * 立即删除会让还在缓存的旧 HTML 引用的旧 JS/CSS 变成 404 —— 页面 JS 一死，
 * 就没人再触发 sync，更新彻底停摆（死亡螺旋）。宽限期内这些资源继续由缓存伺服，
 * 到期后的下一次 sync 才真正删除。
 */
export const REMOVED_TTL_MS: number = 24 * 60 * 60 * 1000;

/* ------------------------------ 再校验策略（允许 304 省流量） ------------------------------ */

/**
 * 拉清单时的浏览器缓存策略：
 *   'no-cache' —— 强制校验但允许服务端返回 304（省流量，推荐）
 *   'reload'   —— 完全绕过浏览器缓存，每次全量下载
 */
export const MANIFEST_CACHE_MODE: RequestCache = "no-cache";
/** 强制刷新（sw:refresh）用的策略；默认仍 reload，因为目的就是绕过一切缓存 */
export const FORCE_REFRESH_MODE: RequestCache = "reload";
/**
 * 是否给请求附加 _t=<时间戳>。
 * ⚠️ 开启会破坏 304（URL 每次都不同），仅在确实要绕过 CDN 缓存时开启。
 */
export const APPEND_CACHE_BUSTER = false;
/** 普通命中失败后的网络请求策略（null = 交给浏览器默认） */
export const NORMAL_FETCH_MODE: RequestCache | null = null;

/* ------------------------------ 内存二级缓存 ------------------------------ */

export const MEMORY_ENABLED = true;
export const MEMORY_MAX_BYTES: number = 24 * 1024 * 1024;
export const MEMORY_MAX_ENTRY_BYTES: number = 512 * 1024;
export const MEMORY_MAX_ENTRIES = 300;
export const MEMORY_DESTINATIONS: string[] = [
	"document",
	"script",
	"style",
	"font",
	"image",
];
export const MEMORY_WARM_ON_INSTALL = true;
export const MEMORY_WARM_MAX_BYTES: number = 4 * 1024 * 1024;

/** Vary 头导致的「假 miss」消除 */
export const MATCH_IGNORE_VARY = true;

/* ------------------------------ 直通：从不写缓存的请求 ------------------------------ */

/** fetch/XHR 接口类 */
export const PASSTHROUGH_DESTINATIONS: string[] = ["empty"];
export const RESPECT_NO_STORE = false;
/** Swup / SPA 用 fetch() 拉 HTML（destination 是 empty）时按 document 处理 */
export const HTML_FETCH_AS_DOCUMENT = true;

/* ------------------------------ 同源缓存 key 策略 ------------------------------ */

/** 忽略 search string（/?a=1 与 / 视为同一份）；接口类永远不受影响 */
export const IGNORE_SEARCH = true;
export const IGNORE_SEARCH_APPLY_TO: string[] | null = null;
export const IGNORE_SEARCH_INCLUDE_PREFIX: string[] | null = null;
export const IGNORE_SEARCH_EXCLUDE_PREFIX: string[] | null = null;

/* ------------------------------ 网络状态探测（origin 级） ------------------------------ */

/** 连续失败几次判定该 origin 不可达 */
export const OFFLINE_THRESHOLD = 3;
export const PROBE_INTERVAL_MS = 15000;
export const USE_NAVIGATOR_ONLINE = true;
export const NET_BROADCAST = true;
/**
 * 是否对跨源 origin 也做独立的失败记账。
 * 默认 false：跨源资源始终尝试加载（只有浏览器层面 offline 才拒绝）。
 */
export const TRACK_CROSS_ORIGIN = false;
/**
 * 本源不可达时的行为：
 *   'cache-only' —— 同源请求只查缓存，未命中立即拒绝（不发请求）
 *   'probe'      —— 定期探测本源，恢复后自动放行（默认）
 */
export const SELF_UNREACHABLE: "probe" | "cache-only" = "probe";

/* ------------------------------ 跨源 opaque（no-cors 图片） ------------------------------ */

export const OPAQUE_ENABLED = true;
export const OPAQUE_DESTINATIONS: string[] = ["image"];
export const OPAQUE_TTL_MS: number = 600 * 1000;
export const OPAQUE_MAX_ENTRIES = 100;
export const OPAQUE_STALE_WHILE_REVALIDATE = true;
export const OPAQUE_REVALIDATE_PRIORITY = "IDLE";

/* ------------------------------ 错误页：/http/{status}/{lang}/index.html ------------------------------ */

export const ERROR_PAGE_ENABLED = true;
export const ERROR_PAGE_TEMPLATE = (status: number, lang: string): string =>
	`/http/${status}/${lang}/index.html`;
export const ERROR_PAGE_DEFAULT_LANG = "en";
export const ERROR_PAGE_FALLBACK_TO_DEFAULT_LANG = false;
export const ERROR_PAGE_PREFETCH_STATUSES: number[] = [
	400, 401, 403, 404, 410, 500, 502, 503, 504,
];
export const ERROR_PAGE_PREFETCH_ON_LANG_CHANGE = true;
export const ERROR_PAGE_STATUSES: number[] | null = null;
export const ERROR_PAGE_MIN_STATUS = 400;
export const ERROR_PAGE_MAX_STATUS = 599;
export const ERROR_PAGE_MATCH_CONTENT_TYPE: RegExp = /text\/html/i;
export const ERROR_PAGE_KEEP_ORIGINAL_STATUS = true;
export const ERROR_PAGE_CACHE_TEMPLATE = true;
export const ERROR_PAGE_IGNORE_CONTENT_TYPE_FOR_NAVIGATION = true;

/* ------------------------------ 导航回落（SPA 兜底） ------------------------------ */

/** 在线时不回落 —— 保住 404 语义 */
export const NAV_FALLBACK_ONLINE = false;
export const NAV_FALLBACK_SKIP_IF_HAS_EXTENSION = true;
/** 离线/网络失败才回落首页，避免白屏 */
export const NAV_FALLBACK_OFFLINE = true;

export const NAV_CANDIDATES: string[] = ["/", "/index.html"];
export const OFFLINE_FALLBACK = "/index.html";
export const CLAIM_ON_ACTIVATE = true;

/* ------------------------------ 静态路由（消除 Safari 唤醒 SW 进程的数百 ms） ------------------------------ */

export const STATIC_ROUTING_ENABLED = true;
export const STATIC_ROUTING_CACHE_NAME: string | null = null;
export const STATIC_ROUTING_PATHNAMES: string[] = ["/_astro/*"];
export const STATIC_ROUTING_DESTINATIONS: string[] | null = null;
export const STATIC_ROUTING_PASSTHROUGH_WHEN_UNSUPPORTED = false;
export const STATIC_ROUTING_REQUIRE_ONLINE = true;

/* ------------------------------ 多语言路由 + URL 规范化 ------------------------------
 * 保持对象形态：sw:routing-set 运行时补丁需要 Object.assign 原地修改。
 */

export const routing = {
	enabled: true,

	/* ---- 1. 模糊查找表 ---- */
	/**
	 * 「页面路径等价形式」模板表。{path} = 无尾斜杠、无 index.html 的裸路径。
	 * 按顺序生成候选清单 key，命中即停止 —— 这就是 /url、/url/、/url/index.html 的模糊查找。
	 */
	variants: [
		"{path}",
		"{path}/",
		"{path}/index.html",
		"{path}.html",
	] as string[],
	/**
	 * 「语言版本」模板表。{lang} = 语言目录。默认语言目录插在页面路径之后。
	 * 想用语言在前的结构（/zh-cn/about/）就加上 '{lang}/{path}/index.html'。
	 */
	langVariants: [
		"{path}/{lang}/",
		"{path}/{lang}/index.html",
		"{path}/{lang}",
	] as string[],
	/** /about.html 归一成 /about 后再查表 */
	stripHtmlExtension: true,
	/** index 文件名（用于把 /about/index.html 还原成 /about） */
	indexFiles: ["index.html"] as string[],

	/* ---- 2. 语言 fallback 顺序 ---- */
	/**
	 * 直接形式（/about/index.html）与语言版本（/about/zh-cn/index.html）同时存在时：
	 *   false —— 严格按「/url/ 不存在才找语言版本」，直接形式优先（默认）
	 *   true  —— 语言版本优先，即使直接形式存在也劫持返回它
	 */
	preferLangVersion: true,
	/** 优先用页面上报的语言（register.setLanguage） */
	useClientLang: true,
	/**
	 * 显式 fallback 顺序；null = 自动：
	 * 当前语言 → 同语系（zh-hk → zh-cn）→ 显式链 → 默认语言 → 清单里其它（按清单顺序）
	 */
	langFallback: null as string[] | null,
	/** 自动排序时是否把默认语言提到最前（当前语言之后） */
	preferDefaultLang: false,

	/* ---- 3. 防循环 ---- */
	/** 路径末段已是语言代码时，不再插语言目录（防止 /about/zh-cn/zh-cn/） */
	guardAgainstLoop: true,
	/**
	 * 语言目录的判定形态。
	 * 收紧到「2-3 字母 + 可选 2-3 字母/3 数字地区码」：zh-cn / zh_tw / en / pt-br / en-US。
	 */
	langPattern: /^[a-z]{2,3}(?:[-_](?:[a-z]{2,3}|\d{3}))?$/i as RegExp,

	/* ---- 4. 命中语言版本后的动作 ---- */
	/**
	 * 'serve'    —— 劫持：URL 不变，直接返回该语言版本的 HTML（默认）
	 * 'redirect' —— 302 到该语言 URL（URL 变化，浏览器地址栏可见）
	 * 'off'      —— 不处理，交给后续流程（manifestOnly 会按未登记判 404）
	 */
	hijackAction: "serve" as "serve" | "redirect" | "off",
	redirectStatus: 302,
	/**
	 * SW 重定向的实现方式（normalize 与语言跳转共用）：
	 *   'http' —— respondWith 返回 3xx。个别浏览器会拒绝跟随 SW 发起的 3xx
	 *             重定向（跳转失败 / 白屏）。
	 *   'html' —— 返回 200 的 HTML 跳转页：<meta refresh> + <script>location.replace>
	 *             + <link rel=canonical> + noscript 兜底链接，兼容性最好（默认）。
	 */
	redirectMode: "html" as "http" | "html",

	/* ---- 5. 强制 URL 规范化 ---- */
	normalize: {
		// 跳转目标统一为目录形式 /xxx/（canonical: 'slash'）；根路径 / 恒为 /，
		// 绝不会变成 /index.html（canonicalPathOf 已硬编码）。
		enabled: true,
		/** 规范形式；也可用 canonicalTemplate 自定义覆盖 */
		canonical: "slash" as "slash" | "no-slash" | "index-html",
		/** 自定义模板：'/{path}/'、'/{path}'、'/{path}/index.html' */
		canonicalTemplate: null as string | null,
		status: 302,
		/** 只对清单里能查到（含语言版本）的路径做规范化，避免把 404 也 302 */
		onlyForManifest: true,
		/** 已是语言版本路径时跳过规范化 */
		skipIfLangPath: true,
		/** 根路径不做规范化（避免 / ↔ /index.html 来回跳） */
		skipRoot: true,
		/**
		 * 带扩展名的文件类路径（/rss.xml、/robots.txt、/favicon.svg 等）
		 * 不做目录化归一，否则 /rss.xml 会被改成 /rss.xml/ 导致 404。
		 */
		skipPathsWithExtension: true,
		/** 仍参与页面归一化的扩展名（/about.html → /about/） */
		normalizeExtensions: ["html", "htm"] as string[],
	},

	/** 诊断响应头 */
	markHeader: true,
};

/* ------------------------------ _headers 注入 ------------------------------ */

export const MANUAL_HEADERS_ENABLED = true;
/** 覆盖式注入（true）还是仅在缺失时补齐（false） */
export const MANUAL_HEADERS_OVERRIDE = true;
/** 是否也作用于进缓存时的存储副本（false = 只在响应时注入，改 _headers 无需清缓存） */
export const MANUAL_HEADERS_APPLY_ON_STORE = false;

/* ------------------------------ 「清单即全部」 ------------------------------ */

export const MANIFEST_ONLY_ENABLED = true;
/**
 * 清单尚未加载（SW 刚装上、sync 未跑完）时放行回源。
 * 强烈建议 true —— 否则会把整个站点判成 404。
 */
export const MANIFEST_ONLY_FAIL_OPEN = true;
/** 作用范围；null = 全部 destination */
export const MANIFEST_ONLY_DESTINATIONS: string[] | null = null;
/** 是否作用于导航请求（页面跳转 / Swup 路由切换） */
export const MANIFEST_ONLY_INCLUDE_NAVIGATION = true;
/** 路径白名单（前缀）；null = 全部同源路径 */
export const MANIFEST_ONLY_INCLUDE_PREFIX: string[] | null = null;
/**
 * 路径黑名单（前缀）；这些路径始终回源。
 * 默认排除 /http/ —— 错误页自身的请求若被判 404 会造成自指。
 */
export const MANIFEST_ONLY_EXCLUDE_PREFIX: string[] = ["/http/", "/mct/"];
/** 视为 404 的状态码 */
export const MANIFEST_ONLY_STATUS = 404;
/**
 * 目录 URL 规范化：/about/ 与 /about 都尝试 /about/index.html。
 * 必须开启 —— 静态站生成的清单里只有 /about/index.html，没有 /about/。
 */
export const MANIFEST_ONLY_RESOLVE_DIRECTORY_INDEX = true;
/** 目录 URL 依次尝试的索引文件名 */
export const MANIFEST_ONLY_INDEX_FILES: string[] = ["index.html"];
/** 无扩展名路径是否尝试补 .html */
export const MANIFEST_ONLY_TRY_HTML_EXTENSION = true;
/** 响应头标记，便于排查 */
export const MANIFEST_ONLY_MARK_HEADER = true;

/* ------------------------------ XSS / 第三方注入防护 ------------------------------
 * 保持对象形态：sw:security-set 运行时补丁需要 Object.assign 原地修改。
 */

export const security = {
	/** off = 关闭；allowlist = 仅放行名单内；denylist = 仅拦截名单内 */
	mode: "off" as "off" | "allowlist" | "denylist",
	/**
	 * 受管控的资源类型。
	 * 默认只管「能执行代码 / 能改写页面结构」的几类 —— 这是注入攻击的实际载体。
	 */
	destinations: [
		"script",
		"style",
		"worker",
		"sharedworker",
		"embed",
		"object",
	] as string[],
	/** 是否一并管控 iframe（destination=document 且非导航）。默认关：误伤率高 */
	includeIframes: false,
	/** 是否管控顶级导航（点击链接跳转）。强烈建议 false —— 拦了会让用户完全无法跳转 */
	includeNavigations: false,
	/** 同源请求是否免检。默认 true：注入风险主要来自第三方 */
	allowSameOrigin: true,

	/** 域名规则；支持前导通配：'*.example.com' 匹配任意子域（不含 example.com 自身） */
	domains: [] as string[],
	/** URL 前缀规则（含协议，如 'https://cdn.example.com/'） */
	urlPrefixes: [] as string[],
	/** pathname glob 规则，仅在 allowSameOrigin=false 时常用（如 '/vendor/*'） */
	pathPatterns: [] as string[],

	/**
	 * 命中后的动作：
	 *   'drop'    —— Response.error()，网络级失败（脚本/样式加载中断，最贴近「丢弃」）
	 *   'block'   —— 返回 blockResponse 配置的响应（200 空 / 403 / 404 等）
	 *   'allow'   —— 放行（用于给 denylist 开洞，配合更高优先级的 rules 使用）
	 */
	action: "block" as "block" | "drop" | "allow",

	/** action='block' 时返回的响应 */
	blockResponse: {
		status: 403,
		statusText: "Forbidden",
		/** 空 body 最安全；script/style 拿到空内容即等价于「什么都没加载」 */
		body: "",
		contentType: "text/plain; charset=utf-8",
		/** 额外响应头，如 CSP 报告用 */
		headers: {} as Record<string, string>,
	},

	/** 放行时是否在响应头打标记，便于排查 */
	markAllowed: false,
	/** 拦截事件是否广播给页面（sw:security） */
	broadcast: true,
	/** 拦截时是否输出到控制台 */
	log: true,
	/** 最多保留多少条拦截记录供 sw:perf / sw:security 查询 */
	keepLog: 50,

	/**
	 * 运行时可覆盖的「安全默认」：即使名单判定放行，也拒绝这些明显的危险组合。
	 * 例：script 请求带 no-cors 且来自未备案域名。
	 */
	paranoid: {
		/**
		 * 拒绝 no-cors 的可执行资源。
		 * ⚠️ 默认 false：浏览器加载跨源 <script>/<link> 时 mode 本身就是 'no-cors'，
		 *    开启后会把 CDN 上的 jQuery/字体等正常第三方库一并拦掉。
		 *    仅在「完全禁止任何跨源代码」的 lock-down 场景开启。
		 */
		blockOpaqueExecutable: false,
	},
};

/* ------------------------------ 诊断 ------------------------------ */

export const DEBUG_HEADER = false;
export const DEBUG_LOG_SLOW_MS = 100;
export const DEBUG_KEEP_SLOW = 50;

/** 会被写进缓存的 destination */
export const CACHEABLE_DESTINATIONS: Set<string> = new Set([
	"document",
	"script",
	"style",
	"font",
	"image",
	"audio",
	"video",
	"manifest",
	"worker",
	"sharedworker",
]);

const STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	410: "Gone",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
};

export function statusTextFor(code: number): string {
	return STATUS_TEXT[code] || "";
}
