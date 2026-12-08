import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSupportedImageMimeTypeFromFile } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { imageTypeOf } from "./image-type.ts";

const bytes = (...parts: (number[] | string | Buffer)[]): Buffer =>
	Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));
const uint32BE = (value: number): number[] => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const uint32LE = (value: number): number[] => uint32BE(value).reverse();
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngChunk = (name: string, length: number): Buffer => bytes(uint32BE(length), name, Buffer.alloc(length + 4));
const bmp = (bitsPerPixel: number): Buffer =>
	bytes(
		"BM",
		uint32LE(70),
		[0, 0, 0, 0],
		uint32LE(54),
		uint32LE(40),
		uint32LE(1),
		uint32LE(1),
		[1, 0],
		[bitsPerPixel, 0],
	);

const HEADS: [string, Buffer, string | null][] = [
	["a JPEG", bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF"), "image/jpeg"],
	["a JPEG-LS, which no model reads", bytes([0xff, 0xd8, 0xff, 0xf7]), null],
	["a PNG", bytes(PNG, pngChunk("IHDR", 13), pngChunk("IDAT", 4)), "image/png"],
	["an animated PNG", bytes(PNG, pngChunk("IHDR", 13), pngChunk("acTL", 8), pngChunk("IDAT", 4)), null],
	["a PNG signature with no header after it", bytes(PNG, "not a header at all"), null],
	["a GIF", bytes("GIF89a", [1, 0, 1, 0]), "image/gif"],
	["a WebP", bytes("RIFF", uint32LE(20), "WEBPVP8 "), "image/webp"],
	["a BMP", bmp(24), "image/bmp"],
	["a BMP with a pixel size no BMP has", bmp(7), null],
	["text that starts like a BMP", bytes("BM is short for bitmap, and this is a sentence."), null],
	["plain text", bytes("hello\n"), null],
	["nothing", bytes(), null],
];

describe("the image type of a file's first bytes", () => {
	it.each(HEADS)("for %s", (_name, head, type) => {
		expect(imageTypeOf(head)).toBe(type);
	});

	it.each(HEADS)("is what Pi finds in a file that starts with %s", async (_name, head, _type) => {
		const folder = mkdtempSync(join(tmpdir(), "sandbox-image-type-"));
		try {
			writeFileSync(join(folder, "head"), head);
			expect(imageTypeOf(head)).toBe(await detectSupportedImageMimeTypeFromFile(join(folder, "head")));
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
});
