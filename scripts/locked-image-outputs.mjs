import { mkdirSync, writeFileSync } from "node:fs";

export const imageOutputsPath = ".astro/locked-image-outputs.json";

export function lockedImageOutputs(site) {
	return {
		name: "locked-image-outputs",
		hooks: {
			"astro:build:done": ({ dir }) => {
				// Astro's route assets map contains pages, not emitted image variants.
				const images = globalThis.astroAsset?.staticImages;
				const groups = Array.from(
					images ?? [],
					([original, { transforms }]) => [
						original,
						...Array.from(transforms.values(), (item) => item.finalPath),
					],
				);
				mkdirSync(".astro", { recursive: true });
				writeFileSync(
					imageOutputsPath,
					JSON.stringify({
						groups,
						origin: new URL(site).origin,
						dir: dir.href,
					}),
				);
			},
		},
	};
}
