import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { readLockedPosts } from "./locked-posts.mjs";

const marker = "__LOCKED_ARTICLE_CIPHERTEXT__";

function encrypt(html, password) {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const key = pbkdf2Sync(password, salt, 600000, 32, "sha256");
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	return Buffer.concat([
		salt,
		iv,
		cipher.update(html),
		cipher.final(),
		cipher.getAuthTag(),
	]).toString("base64");
}

export function lockedBuild() {
	const passwords = new Map();
	let stage;
	function cleanup() {
		if (stage) rmSync(stage, { recursive: true, force: true });
		stage = undefined;
		passwords.clear();
		delete process.env.LOCKED_BUILD_DIR;
	}
	return {
		name: "locked-posts",
		hooks: {
			"astro:config:setup": async ({ command, config }) => {
				delete process.env.LOCKED_BUILD_DIR;
				if (command !== "build" || !process.env.LOCKED_POSTS_DIR) return;
				const posts = await readLockedPosts(
					process.env.LOCKED_POSTS_DIR,
					process.env.LOCKED_POSTS_KEY,
				);
				if (!posts.length) return;
				const temp = fileURLToPath(new URL(".astro/", config.root));
				await mkdir(temp, { recursive: true });
				stage = await mkdtemp(join(temp, "locked-"));
				process.once("exit", cleanup);
				for (const { id, data, body, password } of posts) {
					await writeFile(
						join(stage, id + ".md"),
						"---\n" + stringify(data) + "---\n" + body,
						{ mode: 0o600 },
					);
					passwords.set(id, password);
				}
				process.env.LOCKED_BUILD_DIR = stage;
			},
			"astro:build:done": async ({ dir }) => {
				if (!stage) return;
				const locked = fileURLToPath(new URL("locked/", dir));
				const templateFile = join(locked, "unlock-template", "index.html");
				try {
					const template = await readFile(templateFile, "utf8");
					if (template.split(marker).length !== 2)
						throw new Error("Invalid unlock template");
					const entries = await readdir(locked, { withFileTypes: true });
					if (
						entries.length !== passwords.size + 1 ||
						entries.some(
							(entry) =>
								!entry.isDirectory() ||
								(entry.name !== "unlock-template" &&
									!passwords.has(entry.name)),
						)
					)
						throw new Error("Unexpected locked build output");
					for (const [id, password] of passwords) {
						const page = join(locked, id, "index.html");
						const ciphertext = encrypt(await readFile(page), password);
						await writeFile(page, template.replace(marker, ciphertext));
					}
					await unlink(templateFile);
					await rmdir(join(locked, "unlock-template"));
				} finally {
					process.off("exit", cleanup);
					cleanup();
				}
			},
		},
	};
}
