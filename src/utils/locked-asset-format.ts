export const LOCKED_CHUNK_BYTES: number = 1024 * 1024;
export const LOCKED_CHUNK_IV_BYTES: number = 12;
export const LOCKED_RESOURCE_ROUTE: string = "/_locked-resource/";
export const LOCKED_RESOURCE_MARKER: string = "/_locked-resource/@SESSION@/";
export const LOCKED_RESOURCE_DIRECTORY: string = "/locked-assets/";

export interface LockedAsset {
	id: string;
	key: string;
	size: number;
	type: string;
	name: string;
	download: boolean;
}

export interface LockedDocument {
	html: string;
	assets: LockedAsset[];
}

export function lockedChunkPath(id: string, index: number): string {
	return LOCKED_RESOURCE_DIRECTORY + id + "/" + index + ".bin";
}

export function lockedChunkContext(
	id: string,
	index: number,
): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(id + ":" + index);
}
