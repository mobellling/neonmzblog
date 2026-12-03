// scripts/ci/checkout-content-repos.mjs
// Checkout one or more content repositories before Astro builds.
//
// Secret format (JSON string in CONTENT_REPOS):
// [
//   {
//     "repository": "owner/private-posts",   // required: owner/repo or git URL
//     "token": "ghp_...",                    // optional: required for private repos
//     "target": "src/content/posts",         // optional, default: src/content/posts
//     "source": "content/posts",             // optional: subdir inside the repo
//     "ref": "main",                         // optional: branch/tag
//     "mode": "merge"                        // "merge" (default) | "replace"
//   }
// ]
//
// Public and private repos can write into the same target. Duplicate relative
// paths are a hard error — no silent overwrite.
// Legacy fallback: LOCKED_POSTS_REPO + LOCKED_POSTS_TOKEN -> one repo merged
// into src/content/posts.
//
// Checkout happens before `pnpm build`, so pagefind / _hash / all postbuild
// scripts see the final content tree.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(process.cwd());
const CONTENT_ROOT = resolve(ROOT, "src/content");
const DEFAULT_TARGET = "src/content/posts";
const TEMP_ROOT = resolve(ROOT, ".content-repos");

function mask(value) {
	if (!value) return;
	process.stdout.write(`::add-mask::${value}\n`);
}

function parseRepos() {
	const raw = (process.env.CONTENT_REPOS || "").trim();
	if (raw) {
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new Error(`CONTENT_REPOS is not valid JSON: ${error.message}`);
		}
		if (!Array.isArray(parsed))
			throw new Error("CONTENT_REPOS must be a JSON array");
		return parsed
			.filter((item) => item?.repository)
			.map((item) => ({ ...item, target: item.target || DEFAULT_TARGET }));
	}

	const legacyRepo = (process.env.LOCKED_POSTS_REPO || "").trim();
	if (!legacyRepo) return [];
	return [
		{
			repository: legacyRepo,
			token: process.env.LOCKED_POSTS_TOKEN || "",
			target: DEFAULT_TARGET,
			mode: "merge",
		},
	];
}

function validateTarget(target) {
	if (typeof target !== "string" || !target.trim()) {
		throw new Error("Each content repo needs a target directory");
	}
	const full = resolve(ROOT, target);
	if (full !== CONTENT_ROOT && !full.startsWith(CONTENT_ROOT + sep)) {
		throw new Error(`Refusing to write outside src/content/: ${target}`);
	}
	return full;
}

function cloneUrl(repository, token) {
	const repo = repository.trim();
	mask(token);
	// Local paths are handy for offline testing and monorepo layouts.
	if (/^(?:\/|\.{1,2}\/|file:)/.test(repo)) return repo;
	if (/^git@/i.test(repo)) return repo;
	if (!/^https?:\/\//i.test(repo)) {
		return token
			? `https://x-access-token:${encodeURIComponent(token)}@github.com/${repo}.git`
			: `https://github.com/${repo}.git`;
	}
	if (!token) return repo;
	const url = new URL(repo);
	url.username = "x-access-token";
	url.password = token;
	return url.toString();
}

/** @returns {string[]} relative file paths, excluding the framework placeholder */
function listFiles(dir, base = dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	// withFileTypes + dotfile skip: hidden files/dirs (.github, .git, .obsidian,
	// .DS_Store...) are workflow metadata, never site content.
	for (const dirent of readdirSync(dir, { withFileTypes: true })) {
		if (dirent.name.startsWith(".")) continue;
		const full = join(dir, dirent.name);
		if (dirent.isSymbolicLink()) {
			console.warn(`[content-repos] skipping symlink: ${full}`);
		} else if (dirent.isDirectory()) out.push(...listFiles(full, base));
		else if (dirent.name !== ".gitkeep")
			out.push(relative(base, full).replace(/\\/g, "/"));
	}
	return out;
}

function copyFile(source, target, rel) {
	const from = join(source, rel);
	const to = join(target, rel);
	mkdirSync(dirname(to), { recursive: true });
	cpSync(from, to);
}

const repos = parseRepos();
if (!repos.length) {
	console.log("[content-repos] no repositories configured; skipping");
} else {
	rmSync(TEMP_ROOT, { recursive: true, force: true });
	mkdirSync(TEMP_ROOT, { recursive: true });

	// Content repos own src/content/posts. Clear the framework repo's local
	// copy before the first clone so tracked legacy posts cannot collide.
	// Set CLEAR_LOCAL_POSTS=0 to keep them (e.g. for local hybrid testing).
	const targetsPosts = repos.some(
		(item) => validateTarget(item.target) === resolve(ROOT, DEFAULT_TARGET),
	);
	const clearLocal =
		targetsPosts &&
		!["0", "false", "no", "off"].includes(
			(process.env.CLEAR_LOCAL_POSTS || "").trim().toLowerCase(),
		);
	if (clearLocal) {
		const postsDir = validateTarget(DEFAULT_TARGET);
		rmSync(postsDir, { recursive: true, force: true });
		console.log(`[content-repos] cleared local ${DEFAULT_TARGET}`);
	}

	/** target absolute path -> relative paths already written there */
	const written = new Map();

	for (const [index, item] of repos.entries()) {
		const repository = String(item.repository);
		const token = String(item.token || "");
		const target = validateTarget(item.target);
		const sourceSubdir = String(item.source || "").replace(/^\/+/, "");
		const ref = String(item.ref || "").trim();
		const mode = String(item.mode || "merge").toLowerCase();
		if (mode !== "merge" && mode !== "replace") {
			throw new Error(`Invalid mode for ${repository}: ${mode}`);
		}

		const temp = join(TEMP_ROOT, String(index));
		const args = ["clone", "--depth", "1"];
		if (ref) args.push("--branch", ref);
		args.push(cloneUrl(repository, token), temp);
		console.log(`[content-repos] ${repository} -> ${item.target} (${mode})`);
		execFileSync("git", args, { cwd: ROOT, stdio: "inherit" });

		const source = sourceSubdir ? resolve(temp, sourceSubdir) : temp;
		const safeSource = resolve(source);
		if (
			safeSource !== resolve(temp) &&
			!safeSource.startsWith(resolve(temp) + sep)
		) {
			throw new Error(`source escapes repository: ${sourceSubdir}`);
		}
		if (!existsSync(safeSource))
			throw new Error(`Source path not found in repo: ${sourceSubdir}`);

		if (mode === "replace" || !written.has(target)) {
			const set = new Set(mode === "replace" ? [] : listFiles(target));
			written.set(target, set);
		}
		if (mode === "replace") rmSync(target, { recursive: true, force: true });

		const owned = written.get(target);
		for (const rel of listFiles(safeSource)) {
			if (owned.has(rel)) {
				throw new Error(
					`Duplicate content path "${rel}" in ${item.target} (from ${repository}); refusing to overwrite`,
				);
			}
			owned.add(rel);
			copyFile(safeSource, target, rel);
		}
	}

	rmSync(TEMP_ROOT, { recursive: true, force: true });
	console.log(`[content-repos] checked out ${repos.length} repo(s)`);
}
