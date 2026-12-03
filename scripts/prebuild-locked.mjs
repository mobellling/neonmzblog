// scripts/prebuild-locked.mjs
// Reset the locked-post manifest, optionally clear this repo's local posts,
// then seed the manifest from frontmatter in src/content/posts.
//
// CLEAR_LOCAL_POSTS=1 (or --clear-local-posts) makes this repo a pure framework:
// src/content/posts is emptied before content repos are expected to populate it.

import { existsSync, rmSync } from "node:fs";
import {
	clearLockedManifest,
	discoverLockedPosts,
	POSTS_ROOT,
	writeLockedManifest,
} from "./locked-manifest.mjs";

const clearLocal =
	process.argv.includes("--clear-local-posts") ||
	["1", "true", "yes", "on"].includes(
		(process.env.CLEAR_LOCAL_POSTS || "").trim().toLowerCase(),
	);

if (clearLocal) {
	if (existsSync(POSTS_ROOT))
		rmSync(POSTS_ROOT, { recursive: true, force: true });
	console.log("[locked-posts] cleared local src/content/posts");
}

clearLockedManifest();
const posts = discoverLockedPosts();

const byUrlSlug = new Map();
for (const post of posts) {
	if (byUrlSlug.has(post.urlSlug)) {
		throw new Error(
			`Locked URL hash collision: ${post.slug} and ${byUrlSlug.get(post.urlSlug)} both map to ${post.urlSlug}`,
		);
	}
	byUrlSlug.set(post.urlSlug, post.slug);
}

writeLockedManifest(
	posts.map((post) => ({
		slug: post.slug,
		urlSlug: post.urlSlug,
		algorithm: post.algorithm,
		password: post.password,
		page: `/posts/${post.urlSlug}/index.html`,
		source: `/locked-source/${post.urlSlug}/index.html`,
		payload: `/locked/${post.urlSlug}.json`,
	})),
);

console.log(
	`[locked-posts] discovered ${posts.length} encrypted article(s): ${
		posts.map((p) => `***->${p.urlSlug}`).join(", ") || "none"
	}`,
);
