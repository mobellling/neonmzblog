import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { parse, parseFragment, serialize } from "parse5";
import values from "postcss-value-parser";
import {
	LOCKED_CHUNK_BYTES,
	LOCKED_CHUNK_IV_BYTES,
	LOCKED_RESOURCE_MARKER,
	lockedChunkContext,
	lockedChunkPath,
} from "../../src/utils/locked-asset-format.ts";
import { imageOutputsPath } from "../locked-image-outputs.mjs";
import { POSTS_ROOT } from "../locked-manifest.mjs";

const types = new Map(
	Object.entries({
		avif: "image/avif",
		bmp: "image/bmp",
		gif: "image/gif",
		ico: "image/x-icon",
		jpeg: "image/jpeg",
		jpg: "image/jpeg",
		png: "image/png",
		svg: "image/svg+xml",
		webp: "image/webp",
		apng: "image/apng",
		mp4: "video/mp4",
		m4v: "video/mp4",
		webm: "video/webm",
		ogv: "video/ogg",
		mov: "video/quicktime",
		mp3: "audio/mpeg",
		m4a: "audio/mp4",
		ogg: "audio/ogg",
		oga: "audio/ogg",
		opus: "audio/ogg",
		wav: "audio/wav",
		aac: "audio/aac",
		flac: "audio/flac",
		vtt: "text/vtt",
	}),
);

const mediaTags = new Set([
	"img",
	"image",
	"video",
	"audio",
	"source",
	"track",
	"input",
	"embed",
	"object",
]);
const mediaAttrs = new Set(["src", "poster", "data", "href"]);
const publicDir = resolve("public");

function isBilibili(value, base) {
	try {
		return /(?:^|\.)(?:bilibili\.com|bilivideo\.com|bilivideo\.cn|hdslb\.com|b23\.tv)$/i.test(
			new URL(value, base).hostname,
		);
	} catch {
		return false;
	}
}

function under(root, file) {
	const rel = relative(root, file);
	return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function fileAt(root, file) {
	if (!under(root, file))
		throw new Error("[locked-assets] path outside resource root");
	try {
		const actual = await realpath(file);
		if (!under(await realpath(root), actual))
			throw new Error("[locked-assets] resource symlink escapes its root");
		return (await stat(actual)).isFile() ? actual : null;
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
		throw error;
	}
}

function localUrl(value, base) {
	if (!value || value.startsWith("#")) return null;
	const url = new URL(value, base);
	if (url.origin !== new URL(base).origin) return null;
	const path = decodeURIComponent(url.pathname);
	if (
		/[\\\0]/.test(path) ||
		path.split("/").some((part) => part === "." || part === "..")
	) {
		throw new Error("[locked-assets] invalid resource path");
	}
	return { url, path };
}

function cssReferences(css, visit) {
	const parsed = values(css);
	parsed.walk((node) => {
		if (node.type !== "function" || node.value.toLowerCase() !== "url") return;
		const value = node.nodes[0];
		if (value && (value.type === "word" || value.type === "string"))
			visit(value.value, (next) => {
				value.value = next;
			});
		return false;
	});
	return () => parsed.toString();
}

// HTML srcset allows commas inside URLs (including data URLs). Delimit the
// URL at whitespace, then read descriptors until the next candidate.
function srcsetReferences(text, visit) {
	const candidates = [];
	let rest = text.replace(/^[\s,]+/, "");
	while (rest) {
		const [token] = /^\S+/.exec(rest);
		rest = rest.slice(token.length);
		const candidate = { url: token.replace(/,+$/, ""), descriptor: "" };
		if (candidate.url === token) {
			const end = rest.indexOf(",");
			candidate.descriptor = (end < 0 ? rest : rest.slice(0, end)).trim();
			rest = end < 0 ? "" : rest.slice(end + 1);
		}
		visit(candidate.url, (next) => {
			candidate.url = next;
		});
		candidates.push(candidate);
		rest = rest.replace(/^[\s,]+/, "");
	}
	return () =>
		candidates
			.map(({ url, descriptor }) => (descriptor ? url + " " + descriptor : url))
			.join(", ");
}

/** Returns references and delayed attribute writers for one parsed document. */
function htmlReferences(document, includeAll) {
	const refs = [];
	const apply = [];
	function walk(node, insideArticle = false) {
		const tag = node.tagName;
		const attrs = node.attrs ?? [];
		const attribute = (name) => attrs.find((attr) => attr.name === name);
		const article =
			insideArticle || attribute("id")?.value === "post-container";
		function emit(value, set, mode = "media") {
			refs.push({ value, set, mode, node });
		}
		if (tag && (includeAll || article)) {
			for (const attr of attrs) {
				const { name, value } = attr;
				const set = (next) => {
					attr.value = next;
				};
				if (
					name === "style" ||
					name === "srcset" ||
					(includeAll && name === "imagesrcset")
				) {
					const read = name === "style" ? cssReferences : srcsetReferences;
					const render = read(value, emit);
					apply.push(() => set(render()));
				} else if (
					includeAll &&
					(mediaAttrs.has(name) ||
						["content", "url", "background"].includes(name))
				) {
					if (
						name !== "content" ||
						/(?:^|:)(?:image|video|audio)(?::|$)/.test(
							attribute("property")?.value || "",
						)
					)
						emit(value, set);
				} else if (mediaTags.has(tag) && mediaAttrs.has(name)) {
					emit(
						value,
						set,
						tag === "embed" || tag === "object" ? "unsupported" : "media",
					);
				} else if (tag === "a" && name === "href") {
					emit(value, set, attribute("download") ? "download" : "link");
				} else if (tag === "iframe" && name === "src") {
					emit(value, set, "frame");
				}
			}
			if (tag === "style") {
				for (const text of node.childNodes ?? []) {
					if (text.nodeName !== "#text") continue;
					const render = cssReferences(text.value, emit);
					apply.push(() => {
						text.value = render();
					});
				}
			}
		}
		for (const child of node.childNodes ?? []) walk(child, article);
		if (includeAll && node.content) walk(node.content, article);
	}
	walk(document);
	return {
		refs,
		finish: () => {
			for (const write of apply) write();
		},
	};
}

async function* filesIn(root, prefix = "") {
	for (const item of await readdir(join(root, prefix), {
		withFileTypes: true,
	})) {
		const path = prefix + item.name;
		if (item.isDirectory() && !item.name.startsWith("."))
			yield* filesIn(root, path + "/");
		else if (item.isFile()) yield path;
	}
}

async function publicReferences(dist, origin) {
	const paths = new Set();
	for await (const path of filesIn(dist)) {
		if (path.startsWith("locked-source/")) continue;
		const ext = extname(path).toLowerCase();
		if (![".html", ".css", ".xml"].includes(ext)) continue;
		const base = new URL(
			path.split("/").map(encodeURIComponent).join("/"),
			origin,
		).href;
		function mark(value) {
			try {
				const ref = localUrl(value, base);
				if (ref) paths.add(ref.path);
			} catch {
				/* Ignore malformed URLs in public output. */
			}
		}
		const text = await readFile(join(dist, path), "utf8");
		if (ext === ".css") cssReferences(text, mark);
		else {
			const scan = (doc) => {
				for (const { value } of htmlReferences(doc, true).refs) mark(value);
			};
			scan(parse(text));
			if (ext === ".xml") {
				for (const match of text.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g))
					scan(parseFragment(match[1]));
			}
		}
	}
	return paths;
}

async function rawOutputCopies(dist, sources, keep) {
	const bySize = new Map();
	for (const source of sources) {
		const size = (await stat(source)).size;
		if (!bySize.has(size)) bySize.set(size, []);
		bySize.get(size).push(source);
	}
	if (!bySize.size) return new Set();
	async function digest(file) {
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(file)) hash.update(chunk);
		return hash.digest("hex");
	}
	const hashes = new Map();
	const result = new Set();
	const dir = join(dist, "_astro");
	try {
		await stat(dir);
	} catch (error) {
		if (error.code === "ENOENT") return result;
		throw error;
	}
	for await (const name of filesIn(dir)) {
		const path = "/_astro/" + name;
		if (keep.has(path)) continue;
		const file = join(dir, name);
		const sources = bySize.get((await stat(file)).size);
		if (!sources) continue;
		const outputHash = await digest(file);
		for (const source of sources) {
			if (!hashes.has(source)) hashes.set(source, await digest(source));
			if (hashes.get(source) === outputHash) {
				result.add(path);
				break;
			}
		}
	}
	return result;
}

async function sealAsset(dist, file, name) {
	const id = randomBytes(16).toString("hex");
	const key = randomBytes(32);
	const size = (await stat(file)).size;
	const mime = types.get(extname(name).slice(1).toLowerCase());
	let index = 0;
	const path = (part) => join(dist, "." + lockedChunkPath(id, part));
	await mkdir(dirname(path(0)), { recursive: true });
	for await (const block of createReadStream(file, {
		highWaterMark: LOCKED_CHUNK_BYTES,
	})) {
		if (
			block.length !==
			Math.min(LOCKED_CHUNK_BYTES, size - index * LOCKED_CHUNK_BYTES)
		) {
			throw new Error("[locked-assets] source changed while sealing");
		}
		const iv = randomBytes(LOCKED_CHUNK_IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(lockedChunkContext(id, index));
		await writeFile(
			path(index++),
			Buffer.concat([
				iv,
				cipher.update(block),
				cipher.final(),
				cipher.getAuthTag(),
			]),
		);
	}
	return {
		id,
		key: key.toString("base64"),
		size,
		name,
		type: mime ?? "application/octet-stream",
		download: !mime,
	};
}

export async function prepareLockedAssets(dist, entries) {
	const pages = new Map();
	if (!entries.length) return { pages, prune: async () => {} };
	const { groups, origin, dir } = JSON.parse(
		await readFile(imageOutputsPath, "utf8"),
	);
	if (pathToFileURL(dist + sep).href !== dir)
		throw new Error(
			"[locked-assets] image build record does not match output directory",
		);
	const keep = await publicReferences(dist, origin);
	const imageGroups = new Map();
	for (const group of groups)
		for (const path of group) imageGroups.set(decodeURIComponent(path), group);
	const sealed = new Map();
	const localSources = new Set();
	const remove = new Set();

	for (const entry of entries) {
		// The image component can emit unreferenced imports from a post bundle.
		// Include its files when checking for byte-for-byte public copies.
		if (
			/^_?index\.mdx?$/i.test(basename(entry.file)) &&
			dirname(entry.file) !== "."
		) {
			const bundle = join(POSTS_ROOT, dirname(entry.file));
			for await (const name of filesIn(bundle)) {
				if (/\.mdx?$/i.test(name)) continue;
				const file = await fileAt(POSTS_ROOT, join(bundle, name));
				if (file) localSources.add(file);
			}
		}
		const document = parse(
			await readFile(join(dist, "." + entry.source), "utf8"),
		);
		const page = new URL(entry.page.slice(0, -"index.html".length), origin)
			.href;
		const { refs, finish } = htmlReferences(document, false);
		const assets = new Map();
		for (const { value, node, set, mode } of refs) {
			if (isBilibili(value, page) && ["img", "iframe"].includes(node.tagName)) {
				const policy = node.attrs.find(
					(attr) => attr.name === "referrerpolicy",
				);
				if (policy) policy.value = "no-referrer";
				else node.attrs.push({ name: "referrerpolicy", value: "no-referrer" });
			}
			const ref = localUrl(value, page);
			if (!ref || keep.has(ref.path)) continue;
			const extension = extname(ref.path).toLowerCase();
			if (
				mode === "link" &&
				(!extension || [".html", ".htm", ".md", ".mdx"].includes(extension))
			)
				continue;
			if (await fileAt(publicDir, join(publicDir, "." + ref.path))) continue;
			const output = await fileAt(dist, join(dist, "." + ref.path));
			let source = output;
			const relativeUrl = !/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(value);
			if (!source && relativeUrl) {
				const decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
				source = await fileAt(
					POSTS_ROOT,
					resolve(POSTS_ROOT, dirname(entry.file), decoded),
				);
			}
			if (mode === "link" && !source && !relativeUrl) continue;
			if (!source || mode === "frame" || mode === "unsupported") {
				throw new Error(
					"[locked-assets] missing or unsupported resource for " +
						entry.urlSlug +
						": " +
						value,
				);
			}
			if (
				mode === "media" &&
				!types.has(extname(source).slice(1).toLowerCase())
			) {
				throw new Error(
					"[locked-assets] unsupported media type for " +
						entry.urlSlug +
						": " +
						value,
				);
			}
			const group = imageGroups.get(ref.path);
			localSources.add(source);
			if (!sealed.has(source))
				sealed.set(source, await sealAsset(dist, source, basename(source)));
			const asset = sealed.get(source);
			assets.set(asset.id, asset);
			set(LOCKED_RESOURCE_MARKER + asset.id + ref.url.hash);
			if (mode === "download" || mode === "link") {
				if (!node.attrs.some((attr) => attr.name === "download"))
					node.attrs.push({ name: "download", value: asset.name });
				if (!node.attrs.some((attr) => attr.name === "data-no-swup"))
					node.attrs.push({ name: "data-no-swup", value: "" });
			}
			if (output) remove.add(ref.path);
			for (const related of group ?? [])
				remove.add(decodeURIComponent(related));
		}
		finish();
		const html = refs.some(({ value }) => isBilibili(value, page))
			? serialize(document).replace(
					/<meta name="referrer" content="[^"]*">/i,
					'<meta name="referrer" content="no-referrer">',
				)
			: serialize(document);
		pages.set(entry.urlSlug, { html, assets: [...assets.values()] });
	}
	for (const copy of await rawOutputCopies(dist, localSources, keep))
		remove.add(copy);
	return {
		pages,
		prune: async () => {
			for (const path of remove) {
				if (
					keep.has(path) ||
					(await fileAt(publicDir, join(publicDir, "." + path)))
				)
					continue;
				const file = await fileAt(dist, join(dist, "." + path));
				if (file) await unlink(file);
			}
		},
	};
}
