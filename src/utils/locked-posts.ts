import { type CollectionEntry, getCollection } from "astro:content";
import { createHash } from "node:crypto";
import { isLockedAlgorithm } from "@utils/locked-urls";

export type LockedPostEntry = CollectionEntry<"posts">;

export { isLockedAlgorithm } from "@utils/locked-urls";

/** Public URL slug for a locked post; the real slug never appears in URLs. */
export function hashedSlug(slug: string): string {
	return createHash("sha256").update(slug).digest("hex").slice(0, 16);
}

/**
 * Same collection as public posts — locked is just the inverted filter, so a
 * private content repo can contribute both public and encrypted articles.
 */
export async function getLockedPosts(): Promise<LockedPostEntry[]> {
	const posts = await getCollection("posts", ({ data }) => {
		const draftOk = import.meta.env.PROD ? data.draft !== true : true;
		return (
			draftOk &&
			isLockedAlgorithm(data.algorithm) &&
			typeof data.password === "string" &&
			data.password.length > 0
		);
	});
	return posts;
}

export async function getLockedPostByHash(
	hash: string,
): Promise<LockedPostEntry | null> {
	const posts = await getLockedPosts();
	return posts.find((post) => hashedSlug(post.id) === hash) ?? null;
}
