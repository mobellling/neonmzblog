/// <reference lib="webworker" />
/* ==========================================================================
 * net.ts —— 双额度优先级调度器 + 网络状态 + 带超时/合并的 fetch
 * ========================================================================== */

import {
	APPEND_CACHE_BUSTER,
	BACKGROUND_LIMIT,
	COALESCE,
	FORCE_REFRESH_MODE,
	isBackground,
	MANIFEST_CACHE_MODE,
	MANIFEST_URL,
	NET_BROADCAST,
	NETWORK_TIMEOUT_MS,
	NORMAL_FETCH_MODE,
	OFFLINE_THRESHOLD,
	P,
	pOf,
	QUEUE_TIMEOUT_MS,
	REALTIME_LIMIT,
	TRACK_CROSS_ORIGIN,
	USE_NAVIGATOR_ONLINE,
} from "./config";
import { broadcast, ORIGIN, sw } from "./core";

/* ============================ 调度器 ============================ */

interface QueueItem {
	priority: number;
	seq: number;
	task: () => Promise<unknown>;
	resolve: (v: unknown) => void;
	reject: (e: unknown) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * 双预算调度器：
 * - 实时任务（CRITICAL/HIGH/NORMAL）用 realtimeLimit 个槽
 * - 后台任务（LOW/IDLE，预下载/后台更新）用 backgroundLimit 个槽
 * 两类额度互不侵占：后台预取再猛，也堵不死实时请求（消除队头阻塞）。
 */
export class PriorityScheduler {
	private rtLimit: number;
	private bgLimit: number;
	private activeRt = 0;
	private activeBg = 0;
	private queue: QueueItem[] = [];
	private seq = 0;

	constructor(realtimeLimit: number, backgroundLimit: number) {
		this.rtLimit = realtimeLimit;
		this.bgLimit = backgroundLimit;
	}

	stats(): {
		activeRt: number;
		activeBg: number;
		queue: number;
		rtLimit: number;
		bgLimit: number;
	} {
		return {
			activeRt: this.activeRt,
			activeBg: this.activeBg,
			queue: this.queue.length,
			rtLimit: this.rtLimit,
			bgLimit: this.bgLimit,
		};
	}

	/** priority 越小越先执行；同优先级按入队顺序 FIFO（稳定） */
	add<T>(
		priority: number,
		task: () => Promise<T>,
		queueTimeoutMs = 0,
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const item: QueueItem = {
				priority,
				seq: this.seq++,
				task: task as () => Promise<unknown>,
				resolve: resolve as (v: unknown) => void,
				reject,
				timer: null,
			};
			if (queueTimeoutMs > 0) {
				item.timer = setTimeout(() => {
					const i = this.queue.indexOf(item);
					if (i >= 0) {
						this.queue.splice(i, 1);
						reject(new Error("queue timeout"));
					}
				}, queueTimeoutMs);
			}
			this.queue.push(item);
			this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
			this.pump();
		});
	}

	private pump(): void {
		let started = true;
		while (started) {
			started = false;
			for (let i = 0; i < this.queue.length; i++) {
				const item = this.queue[i];
				const bg = isBackground(item.priority);
				// 额度不够就往后找 —— 队头是实时任务但实时额度满时，后台任务仍能开工
				if (bg ? this.activeBg >= this.bgLimit : this.activeRt >= this.rtLimit)
					continue;
				this.queue.splice(i, 1);
				if (item.timer) clearTimeout(item.timer);
				started = true;
				this.run(item, bg);
				break;
			}
		}
	}

	private run(item: QueueItem, bg: boolean): void {
		if (bg) this.activeBg++;
		else this.activeRt++;
		Promise.resolve()
			.then(item.task)
			.then(item.resolve, item.reject)
			.finally(() => {
				if (bg) this.activeBg--;
				else this.activeRt--;
				this.pump();
			});
	}
}

export const scheduler: PriorityScheduler = new PriorityScheduler(
	REALTIME_LIMIT,
	BACKGROUND_LIMIT,
);

/* ============================ 前台可见性 ============================ */

/** 前台（可见）页面集合，由页面 postMessage 上报 */
export const visibleClients: Set<string> = new Set<string>();

export function priorityOf(event: {
	request: Request;
	clientId: string;
}): number {
	const req = event.request;
	if (req.mode === "navigate" || req.destination === "document")
		return P.CRITICAL;

	const purpose =
		req.headers.get("sec-purpose") || req.headers.get("purpose") || "";
	if (/prefetch|prerender/i.test(purpose)) return P.IDLE;

	let level: number = P.NORMAL;
	if (
		req.destination === "script" ||
		req.destination === "style" ||
		req.destination === "font"
	) {
		level = P.HIGH;
	}
	if (event.clientId && visibleClients.has(event.clientId)) level -= 1;
	return Math.max(P.CRITICAL, level);
}

export const queueTimeoutFor = (p: number): number =>
	isBackground(p) ? QUEUE_TIMEOUT_MS : 0;

/* ============================ 网络状态（origin 级） ============================ */
/**
 * 关键语义：全局「在线」与「本源可达」是两件事。
 *
 * 连不上本站（服务器挂了 / DNS 挂了 / 机场 WiFi 拦截）时，不代表整个网络不可用 ——
 * 跨源 CDN 图片、字体往往照样能加载。用全局在线状态一律拒绝，会让离线页上的
 * 第三方资源也全部裂掉。所以可达性按 origin 分开记账。
 */

interface OriginState {
	/** 本 origin 是否可达（null = 未知，视为可达） */
	reachable: boolean;
	failStreak: number;
	lastFail: number;
}

const origins = new Map<string, OriginState>();

/** 全局在线（浏览器层面的 onLine） */
const net: { online: boolean } = { online: true };

function stateOf(origin: string): OriginState {
	let s = origins.get(origin);
	if (!s) {
		s = { reachable: true, failStreak: 0, lastFail: 0 };
		origins.set(origin, s);
	}
	return s;
}

/** 浏览器层面的全局在线状态 */
export function isOnline(): boolean {
	if (
		USE_NAVIGATOR_ONLINE &&
		typeof navigator !== "undefined" &&
		navigator.onLine === false
	) {
		return false;
	}
	return net.online;
}

/**
 * 某 origin 是否可达。
 * originOf 为 undefined 时返回全局在线状态。
 */
export function isReachable(originOf?: string): boolean {
	if (!isOnline()) return false;
	// 跨源：只有显式开启「跨源也按 origin 记账」才受该 origin 失败影响
	if (originOf && originOf !== ORIGIN) {
		if (!TRACK_CROSS_ORIGIN) return true;
		return stateOf(originOf).reachable;
	}
	// 本源：始终按 origin 记账
	return stateOf(ORIGIN).reachable;
}

/** 本源是否可达（常用快捷方式） */
export function isSelfReachable(): boolean {
	return isReachable(ORIGIN);
}

function broadcastNet(payload: Record<string, unknown>): void {
	if (NET_BROADCAST) broadcast(payload);
}

/** 请求成功：重置对应 origin 的失败计数 */
export function markNetOk(originOf?: string): void {
	const o = originOf || ORIGIN;
	const s = stateOf(o);
	const changed = !s.reachable;
	s.failStreak = 0;
	s.reachable = true;
	if (changed)
		broadcastNet({
			type: "sw:net",
			online: net.online,
			reachable: true,
			origin: o,
		});
}

/** 请求失败：仅累记对应 origin */
export function markNetFail(originOf?: string): void {
	const o = originOf || ORIGIN;
	const s = stateOf(o);
	s.failStreak++;
	s.lastFail = Date.now();

	if (s.reachable && s.failStreak >= OFFLINE_THRESHOLD) {
		s.reachable = false;
		// 注意：不要把 net.online 置 false —— 那是「设备联网」语义，
		// 本源挂了不代表断网，跨源资源必须继续尝试加载。
		broadcastNet({
			type: "sw:net",
			online: net.online,
			reachable: false,
			origin: o,
		});
	}
}

/** 页面上报的全局开关（navigator.onLine 变化 / 手动设置） */
export function setOnline(v: boolean): void {
	const changed = v !== net.online;
	net.online = v;
	if (v) {
		// 恢复时清空所有 origin 的失败计数，给大家一次重试机会
		for (const s of origins.values()) {
			s.failStreak = 0;
			s.reachable = true;
		}
	}
	if (changed || v) broadcastNet({ type: "sw:net", online: v });
}

/** 供页面强制重置某 origin（如用户点「重试」） */
export function resetOrigin(originOf?: string): void {
	const o = originOf || ORIGIN;
	const s = stateOf(o);
	s.failStreak = 0;
	s.reachable = true;
	broadcastNet({ type: "sw:net", online: true, reachable: true, origin: o });
}

/** 诊断快照 */
export function netStats(): {
	online: boolean;
	origins: Record<string, { reachable: boolean; failStreak: number }>;
} {
	const out: Record<string, { reachable: boolean; failStreak: number }> = {};
	for (const [o, s] of origins)
		out[o] = { reachable: s.reachable, failStreak: s.failStreak };
	return { online: net.online, origins: out };
}

/** 探测某 origin 是否恢复（离线时定期调用） */
export async function probeOrigin(originOf?: string): Promise<boolean> {
	const o = originOf || ORIGIN;
	try {
		// 用清单做探针：体积极小，且成功即说明服务端正常
		const url = o === ORIGIN ? MANIFEST_URL : o + "/";
		const res = await fetchWithTimeout(
			url,
			Math.min(NETWORK_TIMEOUT_MS, 8000),
			{
				cache: cacheModeFor("manifest"),
				credentials: o === ORIGIN ? "same-origin" : "omit",
				mode: o === ORIGIN ? "cors" : "no-cors",
			},
		);
		markNetOk(o);
		return !!res;
	} catch {
		markNetFail(o);
		return false;
	}
}

/* ============================ fetch ============================ */

export async function fetchWithTimeout(
	url: string,
	ms: number,
	init?: RequestInit,
): Promise<Response> {
	const ctrl = new AbortController();
	const timer = ms > 0 ? setTimeout(() => ctrl.abort(), ms) : null;
	try {
		return await fetch(url, Object.assign({ signal: ctrl.signal }, init));
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 合并同一 URL 的并发请求；全程只入队一次，避免嵌套排队死锁 */
const inflight = new Map<string, Promise<Response>>();

export function scheduledFetch(
	url: string,
	priority: number,
	init?: RequestInit,
	queueTimeoutMs = 0,
): Promise<Response> {
	if (!COALESCE) {
		return scheduler.add(
			priority,
			() => fetchWithTimeout(url, NETWORK_TIMEOUT_MS, init),
			queueTimeoutMs,
		);
	}
	let p = inflight.get(url);
	if (!p) {
		p = scheduler
			.add(
				priority,
				() => fetchWithTimeout(url, NETWORK_TIMEOUT_MS, init),
				queueTimeoutMs,
			)
			.finally(
				() => setTimeout(() => inflight.delete(url), 0) as unknown as void,
			);
		inflight.set(url, p);
	}
	return p.then((res) => res.clone()); // 每个调用方各拿一份 clone
}

/**
 * pragma 感知的缓存策略：
 * 默认不强制 reload —— 用 no-cache 让服务端有机会返回 304，避免 mismatch 造成的大量流量。
 */
export function cacheModeFor(
	kind: "manifest" | "forceRefresh" | "normal",
): RequestCache | undefined {
	if (kind === "manifest") return MANIFEST_CACHE_MODE;
	if (kind === "forceRefresh") return FORCE_REFRESH_MODE;
	return NORMAL_FETCH_MODE || undefined;
}

/** 是否需要附加 _t=<时间戳>（默认关闭，否则会破坏 304） */
export function shouldBust(): boolean {
	return APPEND_CACHE_BUSTER;
}

export function bustUrl(href: string): string {
	if (!shouldBust()) return href;
	try {
		const u = new URL(href);
		u.searchParams.set("_t", String(Date.now()));
		return u.href;
	} catch {
		return href;
	}
}

/** 去掉 _t，得到「页面发来的原始 URL」作为缓存 key */
export function canonicalKey(input: string): string {
	try {
		const u = new URL(input, sw.location.href);
		if (u.searchParams.has("_t")) {
			u.searchParams.delete("_t");
			const q = u.searchParams.toString();
			u.search = q ? `?${q}` : "";
		}
		return u.href;
	} catch {
		return input;
	}
}

export const isCrossOrigin = (url: URL): boolean => url.origin !== ORIGIN;

export { pOf };
