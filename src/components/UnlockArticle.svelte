<script lang="ts">
	import { onMount } from "svelte";
	import { lockedLabels } from "@/i18n/locked";

	let { lang }: { lang: string } = $props();
	let labels = $state(lockedLabels(lang));
	let password = $state("");
	let busy = $state(false);
	let failed = $state(false);

	onMount(() => {
		const language = localStorage.getItem("language") || lang;
		labels = lockedLabels(language);
		document.documentElement.lang = language.replace("_", "-");
		document.title = labels.title;
	});

	async function unlock(event: SubmitEvent) {
		event.preventDefault();
		if (busy) return;
		busy = true;
		failed = false;
		try {
			const encoded = document.getElementById("locked-data")?.textContent?.trim();
			if (!encoded) throw new Error("Missing encrypted document");
			const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
			const material = await crypto.subtle.importKey(
				"raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"],
			);
			const key = await crypto.subtle.deriveKey(
				{ name: "PBKDF2", hash: "SHA-256", salt: bytes.subarray(0, 16), iterations: 600000 },
				material, { name: "AES-GCM", length: 256 }, false, ["decrypt"],
			);
			const html = await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: bytes.subarray(16, 28) }, key, bytes.subarray(28),
			);
			password = "";
			// Restore the authenticated document including its head, styles and Astro scripts.
			document.open();
			document.write(new TextDecoder().decode(html));
			document.close();
			window.addEventListener("pageshow", event => {
				if (event.persisted) location.reload();
			});
		} catch {
			failed = true;
		} finally {
			busy = false;
		}
	}
</script>

<form onsubmit={unlock} class="grid gap-4">
	<h1 class="text-2xl font-bold text-90">{labels.title}</h1>
	<label class="grid gap-2 text-75">
		{labels.password}
		<input type="password" bind:value={password} required autocomplete="off" class="rounded-lg border px-3 py-2 text-90" />
	</label>
	<button type="submit" disabled={busy} class="btn-regular rounded-lg px-4 py-2">{labels.unlock}</button>
	{#if failed}<p role="alert">{labels.error}</p>{/if}
</form>
