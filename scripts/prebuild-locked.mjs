// scripts/prebuild-locked.mjs
// Reset the locked-post manifest, optionally clear this repo's local posts,
// then seed the manifest from frontmatter in src/content/posts.
//
// CLEAR_LOCAL_POSTS=1 (or --clear-local-posts) makes this repo a pure framework:
// src/content/posts is emptied before content repos are expected to populate it.

import { rmSync } from "node:fs";
import { imageOutputsPath } from "./locked-image-outputs.mjs";
import {
	clearLockedManifest,
	discoverLockedPosts,
	writeLockedManifest,
} from "./locked-manifest.mjs";

clearLockedManifest();
rmSync(imageOutputsPath, { force: true });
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
		file: post.file,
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
