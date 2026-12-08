const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BMP_BITS_PER_PIXEL = [1, 4, 8, 16, 24, 32];

/**
 * The image type the first bytes of a file show, by the rules of Pi's own `detectSupportedImageMimeType`, which
 * Pi lets an extension reach only for a file on disk: a JPEG that is not JPEG-LS, a PNG that is not animated, a
 * GIF, a WebP, or a BMP. Null for anything else.
 */
export function imageTypeOf(head: Uint8Array): string | null {
	const byte = (at: number): number => head[at] ?? 0;
	const uint16LE = (at: number): number => byte(at) + (byte(at + 1) << 8);
	const uint32LE = (at: number): number => uint16LE(at) + uint16LE(at + 2) * 0x10000;
	const uint32BE = (at: number): number =>
		byte(at) * 0x1000000 + (byte(at + 1) << 16) + (byte(at + 2) << 8) + byte(at + 3);
	const startsWith = (bytes: readonly number[]): boolean => bytes.every((value, at) => head[at] === value);
	const reads = (at: number, text: string): boolean =>
		Buffer.from(text, "latin1").equals(head.subarray(at, at + text.length));

	const isPng = (): boolean => head.length >= 16 && uint32BE(PNG_SIGNATURE.length) === 13 && reads(12, "IHDR");
	const isAnimatedPng = (): boolean => {
		for (let chunk = PNG_SIGNATURE.length; chunk + 8 <= head.length;) {
			if (reads(chunk + 4, "acTL")) return true;
			if (reads(chunk + 4, "IDAT")) return false;
			const next = chunk + 8 + uint32BE(chunk) + 4;
			if (next <= chunk || next > head.length) return false;
			chunk = next;
		}
		return false;
	};
	const isBmp = (): boolean => {
		if (head.length < 26) return false;
		const [declaredSize, pixelsAt, headerSize] = [uint32LE(2), uint32LE(10), uint32LE(14)];
		if (declaredSize !== 0 && (declaredSize < 26 || pixelsAt >= declaredSize)) return false;
		if (pixelsAt < 14 + headerSize) return false;
		if (headerSize === 12) return uint16LE(22) === 1 && BMP_BITS_PER_PIXEL.includes(uint16LE(24));
		if (headerSize < 40 || headerSize > 124 || head.length < 30) return false;
		return uint16LE(26) === 1 && BMP_BITS_PER_PIXEL.includes(uint16LE(28));
	};

	if (startsWith([0xff, 0xd8, 0xff])) return byte(3) === 0xf7 ? null : "image/jpeg";
	if (startsWith(PNG_SIGNATURE)) return isPng() && !isAnimatedPng() ? "image/png" : null;
	if (reads(0, "GIF87a") || reads(0, "GIF89a")) return "image/gif";
	if (reads(0, "RIFF") && reads(8, "WEBP")) return "image/webp";
	if (reads(0, "BM") && isBmp()) return "image/bmp";
	return null;
}
