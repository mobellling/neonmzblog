export interface RegisterSWOptions {
	url?: string;
	scope?: string;
	language?: string;
}

let registered = false;

/** 注册 Service Worker（Workbox 版）。预缓存与更新由 SW 自身处理 */
export function registerSW(options: RegisterSWOptions = {}): void {
	if (registered) return;
	registered = true;
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
		return;

	const url = options.url ?? "/sw.js";
	const scope = options.scope ?? "/";

	void navigator.serviceWorker
		.register(url, { scope })
		.then((registration) => {
			if (!options.language) return;
			const worker =
				registration.active ?? registration.waiting ?? registration.installing;
			worker?.postMessage({ type: "sw:lang", lang: options.language });
		})
		.catch(() => undefined);
}

/** 通知 SW 当前语言（多语言错误页用）；SW 不可用时静默 */
export function setLanguage(lang: string): void {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
		return;
	void navigator.serviceWorker.ready
		.then((registration) =>
			registration.active?.postMessage({ type: "sw:lang", lang }),
		)
		.catch(() => undefined);
}
