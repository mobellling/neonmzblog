
const scripts = [
	"./postbuild/copy-404.mjs",
	"./postbuild/merge-ec-css.mjs",
	"./postbuild/encrypt-locked.mjs",
	"./postbuild/pagefind.mjs",
	"./postbuild/generate-sw.mjs",
];

for (const script of scripts) {
	await import(script);
}