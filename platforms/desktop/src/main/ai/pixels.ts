import type { EmbedInput } from './models'

/**
 * An image model's input from a square picture (`size`×`size`, 4 bytes a pixel: RGBA as a canvas
 * gives it, or BGRA as Chromium keeps its bitmaps), as the model declares it wants it: channels in
 * RGB or BGR order, channel first (nchw) or last (nhwc), in [-1, 1], [0, 1] or [0, 255].
 * Self-contained (no import at run time): the embed worker's page gets its source as it is.
 */
export function tensorOf(pixels: ArrayLike<number>, order: 'rgba' | 'bgra', input: EmbedInput): Float32Array {
	const size = input.size
	const plane = size * size
	if (pixels.length !== plane * 4) throw new Error(`a ${size}×${size} picture was expected (${pixels.length / 4} pixels)`)
	const out = new Float32Array(3 * plane)
	const r = order === 'rgba' ? 0 : 2
	const b = 2 - r
	// the model's channels, in its order: where each one is in a pixel
	const from = input.channels === 'rgb' ? [r, 1, b] : [b, 1, r]
	const scale = input.range === 'signed' ? 1 / 127.5 : input.range === 'unit' ? 1 / 255 : 1
	const shift = input.range === 'signed' ? -1 : 0
	const last = input.layout === 'nhwc'
	for (let i = 0; i < plane; i++) {
		for (let c = 0; c < 3; c++) out[last ? i * 3 + c : c * plane + i] = pixels[i * 4 + from[c]] * scale + shift
	}
	return out
}

/**
 * A picture (4 bytes a pixel, `width`×`height`) on a white square of its longest side, then resized
 * to `size`×`size` exactly as Pillow's bicubic does (fixed point, horizontal pass then vertical):
 * the preparation the reference taggers use (WD's), so the model sees the same pixels as where its
 * head was trained (a canvas's own scaling differs enough to move a tagger's probabilities).
 * Self-contained, like tensorOf.
 */
export function padResize(pixels: ArrayLike<number>, width: number, height: number, size: number): Uint8ClampedArray {
	const side = Math.max(width, height)
	const square = new Uint8ClampedArray(side * side * 4).fill(255)
	const x0 = Math.floor((side - width) / 2), y0 = Math.floor((side - height) / 2)
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width * 4; x++) square[((y0 + y) * side + x0) * 4 + x] = pixels[y * width * 4 + x]
	}
	if (side === size) return square
	const BITS = 22
	const ONE = 2 ** BITS
	// Pillow's coefficients (Resample.c precompute_coeffs + normalize_coeffs_8bpc), bicubic a = -0.5
	const cubic = (x: number): number => {
		x = Math.abs(x)
		if (x < 1) return ((-0.5 + 2) * x - (-0.5 + 3)) * x * x + 1
		if (x < 2) return (((x - 5) * x + 8) * x - 4) * -0.5
		return 0
	}
	const scale = side / size
	const filterScale = Math.max(1, scale)
	const support = 2 * filterScale
	const bounds: Array<[number, number[]]> = []
	for (let xx = 0; xx < size; xx++) {
		const center = (xx + 0.5) * scale
		const xmin = Math.max(0, Math.trunc(center - support + 0.5))
		const xmax = Math.min(side, Math.trunc(center + support + 0.5)) - xmin
		const k: number[] = []
		let sum = 0
		for (let x = 0; x < xmax; x++) { const w = cubic((x + xmin - center + 0.5) / filterScale); k.push(w); sum += w }
		bounds.push([xmin, k.map(w => {
			const v = sum !== 0 ? w / sum : w
			return v < 0 ? Math.trunc(-0.5 + v * ONE) : Math.trunc(0.5 + v * ONE)
		})])
	}
	const clip = (ss: number): number => { const v = Math.floor(ss / ONE); return v < 0 ? 0 : v > 255 ? 255 : v }
	// horizontal: side rows × size columns
	const mid = new Uint8ClampedArray(side * size * 4)
	for (let y = 0; y < side; y++) {
		for (let xx = 0; xx < size; xx++) {
			const [xmin, k] = bounds[xx]
			for (let c = 0; c < 3; c++) {
				let ss = ONE / 2
				for (let x = 0; x < k.length; x++) ss += square[(y * side + xmin + x) * 4 + c] * k[x]
				mid[(y * size + xx) * 4 + c] = clip(ss)
			}
			mid[(y * size + xx) * 4 + 3] = 255
		}
	}
	// vertical: size × size
	const out = new Uint8ClampedArray(size * size * 4)
	for (let yy = 0; yy < size; yy++) {
		const [ymin, k] = bounds[yy]
		for (let xx = 0; xx < size; xx++) {
			for (let c = 0; c < 3; c++) {
				let ss = ONE / 2
				for (let y = 0; y < k.length; y++) ss += mid[((ymin + y) * size + xx) * 4 + c] * k[y]
				out[(yy * size + xx) * 4 + c] = clip(ss)
			}
			out[(yy * size + xx) * 4 + 3] = 255
		}
	}
	return out
}
