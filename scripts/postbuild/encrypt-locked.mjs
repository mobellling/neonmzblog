// scripts/postbuild/encrypt-locked.mjs
// Astro prebuilds each locked article as a full HTML page at
// /locked-source/<hash>/index.html. This step encrypts that HTML into
// /locked/<hash>.json, then deletes the temporary source page. The public
// /posts/<hash>/ page is the generic lock shell Astro already generated.
//
// Format must stay in sync with src/utils/locked-crypto.ts:
// AES-256-GCM, PBKDF2-SHA-256, 250000 iterations, 16-byte salt, 12-byte IV.

import {
	existsSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readLockedManifest } from "../locked-manifest.mjs";
import { prepareLockedAssets } from "./locked-assets.mjs";

const DIST = resolve(process.argv[2] || "dist");
const ITERATIONS = 250_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const encoder = new TextEncoder();

function toBase64(bytes) {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

function arrayBuffer(bytes) {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	);
}

async function encrypt(html, password, version) {
	const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const material = await globalThis.crypto.subtle.importKey(
		"raw",
		arrayBuffer(encoder.encode(password)),
		{ name: "PBKDF2" },
		false,
		["deriveKey"],
	);
	const key = await globalThis.crypto.subtle.deriveKey(
		{
			name: "PBKDF2",
			salt: arrayBuffer(salt),
			iterations: ITERATIONS,
			hash: "SHA-256",
		},
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt"],
	);
	const ciphertext = await globalThis.crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: arrayBuffer(iv) },
		key,
		arrayBuffer(encoder.encode(html)),
	);
	return {
		v: version,
		algorithm: "aes-256-gcm",
		kdf: {
			name: "PBKDF2",
			hash: "SHA-256",
			iterations: ITERATIONS,
			salt: toBase64(salt),
		},
		iv: toBase64(iv),
		ciphertext: toBase64(new Uint8Array(ciphertext)),
	};
}

const entries = readLockedManifest();
const sourceRoot = join(DIST, "locked-source");
if (!entries.length && existsSync(sourceRoot)) {
	throw new Error("[encrypt-locked] temporary pages exist without a locked manifest");
}
const { pages, prune } = await prepareLockedAssets(DIST, entries);
for (const entry of entries) {
	const source = join(DIST, entry.source.replace(/^\/+/, ""));
	const shell = join(DIST, entry.page.replace(/^\/+/, ""));
	if (!existsSync(source)) {
		throw new Error(
			`[encrypt-locked] missing prebuilt article: ${entry.source}`,
		);
	}
	if (!existsSync(shell)) {
		throw new Error(`[encrypt-locked] missing lock shell: ${entry.page}`);
	}
	if (!entry.password) {
		throw new Error(`[encrypt-locked] no password for ${entry.slug}`);
	}

	const page = pages.get(entry.urlSlug);
	const html = page.html;
	const payload = page.assets.length
		? await encrypt(JSON.stringify({ html, assets: page.assets }), entry.password, 2)
		: await encrypt(html, entry.password, 1);
	const payloadPath = join(DIST, entry.payload.replace(/^\/+/, ""));
	mkdirSync(dirname(payloadPath), { recursive: true });
	writeFileSync(payloadPath, JSON.stringify(payload));

	rmSync(dirname(source), { recursive: true, force: true });
	console.log(
		`[encrypt-locked] *** -> ${entry.urlSlug} (${(html.length / 1024).toFixed(1)} KB encrypted)`,
	);
}

await prune();
if (existsSync(sourceRoot))
	rmSync(sourceRoot, { recursive: true, force: true });
console.log(`[encrypt-locked] processed ${entries.length} article(s)`);
