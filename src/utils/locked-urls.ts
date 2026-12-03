import { url } from "@utils/url-utils";

/** Client-safe helpers: no astro:content import, so Svelte can bundle them. */

export function isLockedAlgorithm(algorithm: string | undefined): boolean {
	return (
		typeof algorithm === "string" &&
		algorithm.trim().length > 0 &&
		algorithm.trim().toLowerCase() !== "none"
	);
}

/** `hash` is the hashed public slug, never the real post slug. */
export function lockedPayloadUrl(hash: string): string {
	return url(`/locked/${hash}.json`);
}
