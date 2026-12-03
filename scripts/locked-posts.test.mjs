import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { lockedBuild } from "./locked-build.mjs";
import { readLockedPosts } from "./locked-posts.mjs";

test("seal the complete rendered page with the password issued by the private repository", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "locked-post-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "posts");
	const dist = join(root, "dist");
	const master = "a deterministic key for this test only";
	const previous = { ...process.env };
	t.after(() => {
		process.env = previous;
	});
	process.env.LOCKED_POSTS_DIR = source;
	process.env.LOCKED_POSTS_KEY = master;
	await mkdir(source);
	await writeFile(join(source, "personal-title.md"), "# Private heading");
	const [post] = await readLockedPosts(source, master);
	assert.match(post.id, /^[a-f0-9]{32}$/);
	const hooks = lockedBuild().hooks;
	await hooks["astro:config:setup"]({
		command: "build",
		config: { root: pathToFileURL(root + sep) },
	});
	const dir = join(dist, "locked", post.id);
	const templateDir = join(dist, "locked", "unlock-template");
	await mkdir(dir, { recursive: true });
	await mkdir(templateDir);
	const html =
		"<html><head><title>Private title</title></head><body>Private heading</body></html>";
	await writeFile(join(dir, "index.html"), html);
	await writeFile(
		join(templateDir, "index.html"),
		"<main>__LOCKED_ARTICLE_CIPHERTEXT__</main>",
	);
	await hooks["astro:build:done"]({ dir: pathToFileURL(dist + sep) });
	const sealed = await readFile(join(dir, "index.html"), "utf8");
	assert.doesNotMatch(sealed, /Private|personal-title/);
	const bytes = Buffer.from(
		sealed.match(/^<main>([\w+/=]+)<\/main>$/)[1],
		"base64",
	);
	const subtle = webcrypto.subtle;
	const material = await subtle.importKey(
		"raw",
		Buffer.from(post.password),
		"PBKDF2",
		false,
		["deriveKey"],
	);
	const key = await subtle.deriveKey(
		{
			name: "PBKDF2",
			salt: bytes.subarray(0, 16),
			iterations: 600000,
			hash: "SHA-256",
		},
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["decrypt"],
	);
	const decrypt = () =>
		subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.subarray(16, 28) },
			key,
			bytes.subarray(28),
		);
	assert.equal(new TextDecoder().decode(await decrypt()), html);
	bytes[bytes.length - 1] ^= 1;
	await assert.rejects(decrypt);
	await writeFile(join(source, "personal-title.md"), "Updated text");
	const [updated] = await readLockedPosts(source, master);
	assert.equal(updated.id, post.id);
	assert.equal(updated.password, post.password);
	await writeFile(
		join(source, "personal-title.md"),
		"---\nalgorithm: none\n---\nSensitive",
	);
	await assert.rejects(
		readLockedPosts(source, master),
		/Unsupported algorithm/,
	);
});
