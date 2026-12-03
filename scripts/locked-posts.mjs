// Shared by the public build and the private repository's password report.

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

async function* markdownFiles(root, prefix = "") {
	for (const item of await readdir(join(root, prefix), {
		withFileTypes: true,
	})) {
		const path = prefix + item.name;
		if (item.isDirectory()) yield* markdownFiles(root, path + "/");
		else if (item.isFile() && path.endsWith(".md")) yield path;
	}
}

async function publishedDate(root, path) {
	try {
		const dates = execFileSync(
			"git",
			["log", "--follow", "--format=%as", "--", path],
			{
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		if (dates) return dates.split(/\r?\n/).at(-1);
	} catch {
		/* A local preview can use an unversioned directory. */
	}
	return (await stat(join(root, path))).mtime.toISOString().slice(0, 10);
}

export async function readLockedPosts(root, key) {
	if (!key || Buffer.byteLength(key) < 32)
		throw new Error("LOCKED_POSTS_KEY must contain at least 32 bytes.");
	const posts = [];
	const derive = (purpose, path) =>
		createHmac("sha256", key)
			.update(purpose + "\0" + path)
			.digest();
	for await (const path of markdownFiles(root)) {
		const id = derive("locked-route-v1", path).subarray(0, 16).toString("hex");
		const source = (await readFile(join(root, path), "utf8")).replace(
			/^\uFEFF/,
			"",
		);
		const front = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$(?:\n|$)/m.exec(
			source,
		);
		let data = {};
		let body = source;
		if (/^---[ \t]*\r?\n/.test(source)) {
			try {
				if (!front || front.index !== 0) throw new Error();
				data = parse(front[1]) ?? {};
				if (typeof data !== "object" || Array.isArray(data)) throw new Error();
				body = source.slice(front[0].length);
			} catch {
				throw new Error("Invalid frontmatter for locked page " + id);
			}
		}
		if (data.draft === true) continue;
		if (data.algorithm !== undefined && data.algorithm !== "aes-256-gcm")
			throw new Error("Unsupported algorithm for locked page " + id);
		const password =
			data.password ??
			derive("locked-reader-v1", path).subarray(0, 24).toString("base64url");
		if (typeof password !== "string" || !password.trim())
			throw new Error("Invalid password for locked page " + id);
		delete data.password;
		data.algorithm = "aes-256-gcm";
		data.title ??= basename(path, ".md");
		data.published ??= await publishedDate(root, path);
		posts.push({ id, password, data, body, path });
	}
	return posts;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const [root, destination] = process.argv.slice(2);
	const posts = await readLockedPosts(root, process.env.LOCKED_POSTS_KEY);
	const report = posts.map(({ path, id, password }) => ({
		file: path,
		url: "/locked/" + id + "/",
		password,
	}));
	await writeFile(destination, JSON.stringify(report, null, 2), {
		mode: 0o600,
	});
}
