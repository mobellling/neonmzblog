import {
	LOCKED_RESOURCE_MARKER,
	LOCKED_RESOURCE_ROUTE,
	type LockedDocument,
} from "./locked-asset-format";

let clearPrevious: (() => void) | undefined;

function pagePath(): string {
	return location.pathname.replace(/\/(?:index\.html)?$/, "");
}

async function waitForController(
	container: ServiceWorkerContainer,
): Promise<ServiceWorker> {
	const current = container.controller;
	if (current) return current;
	return new Promise((resolve, reject) => {
		const timeout = window.setTimeout(() => {
			container.removeEventListener("controllerchange", onChange);
			reject(new Error("Resource worker is not controlling the page"));
		}, 8000);
		function onChange(): void {
			const controller = container.controller;
			if (!controller) return;
			container.removeEventListener("controllerchange", onChange);
			clearTimeout(timeout);
			resolve(controller);
		}
		container.addEventListener("controllerchange", onChange);
		onChange();
	});
}

async function checkWorker(worker: ServiceWorker): Promise<void> {
	const channel = new MessageChannel();
	try {
		await new Promise<void>((resolve, reject) => {
			const timeout = window.setTimeout(
				() => reject(new Error("Resource worker is unavailable")),
				2500,
			);
			channel.port1.onmessage = () => {
				clearTimeout(timeout);
				resolve();
			};
			worker.postMessage({ type: "locked-resource-ping" }, [channel.port2]);
		});
	} finally {
		channel.port1.close();
	}
}

export async function openLockedDocument({
	html,
	assets,
}: LockedDocument): Promise<string> {
	if (!assets.length || !html.includes(LOCKED_RESOURCE_MARKER))
		throw new Error("Invalid locked document");
	const container = navigator.serviceWorker;
	if (!container) throw new Error("Resource worker is unavailable");
	await checkWorker(await waitForController(container));

	clearPrevious?.();
	const session = crypto.randomUUID();
	const path = pagePath();
	const resources = new Map(assets.map((asset) => [asset.id, asset]));
	const prefix = LOCKED_RESOURCE_ROUTE + session + "/";
	const loadError = document.getElementById("locked-root")?.dataset.msgLoad;
	const downloads = new WeakSet<HTMLAnchorElement>();
	const observer = new MutationObserver(() => {
		if (pagePath() !== path) clear();
		else document.addEventListener("click", onDownload, true);
	});

	function clear(): void {
		container.removeEventListener("message", onRequest);
		window.removeEventListener("pagehide", clear);
		document.removeEventListener("click", onDownload, true);
		observer.disconnect();
		resources.clear();
	}

	function onDownload(event: MouseEvent): void {
		const link =
			event.target instanceof Element
				? event.target.closest<HTMLAnchorElement>("a[download]")
				: null;
		if (
			!link ||
			link.origin !== location.origin ||
			!link.pathname.startsWith(prefix)
		)
			return;
		const asset = resources.get(link.pathname.slice(prefix.length));
		if (!asset) return;
		event.preventDefault();
		if (downloads.has(link)) return;
		downloads.add(link);
		// Browser download navigations may bypass a page's service worker.
		void (async () => {
			try {
				const response = await fetch(link.href, { cache: "no-store" });
				if (!response.ok) throw new Error("Locked attachment unavailable");
				const blob = await response.blob();
				if (pagePath() !== path || !resources.has(asset.id)) return;
				const url = URL.createObjectURL(blob);
				const save = document.createElement("a");
				save.href = url;
				save.download = link.download || asset.name;
				save.click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			} catch {
				if (loadError) {
					const status = document.createElement("span");
					status.setAttribute("role", "alert");
					status.textContent = loadError;
					link.after(status);
				}
			} finally {
				downloads.delete(link);
			}
		})();
	}

	function onRequest(event: MessageEvent): void {
		const data = event.data;
		if (
			event.source !== container.controller ||
			data?.type !== "locked-resource-lookup" ||
			data.session !== session ||
			pagePath() !== path
		)
			return;
		// The existing non-Swup unlock path rewrites the document. Its new
		// Window listeners can be installed on the first resource request.
		window.addEventListener("pagehide", clear, { once: true });
		event.ports[0]?.postMessage(resources.get(data.id) ?? null);
	}

	clearPrevious = clear;
	container.addEventListener("message", onRequest);
	window.addEventListener("pagehide", clear, { once: true });
	document.addEventListener("click", onDownload, true);
	observer.observe(document, { childList: true, subtree: true });
	return html.replaceAll(
		LOCKED_RESOURCE_MARKER,
		LOCKED_RESOURCE_ROUTE + session + "/",
	);
}
