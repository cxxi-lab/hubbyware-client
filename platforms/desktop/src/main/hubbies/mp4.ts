import { closeSync, openSync, readSync, writeSync, fstatSync } from 'node:fs'

/**
 * A fragmented MP4 (what Chromium's MediaRecorder writes: an empty index, then fragments) rewritten
 * as a plain one: one index up front (durations, sample tables, key frames), the samples copied as
 * they are (no re-encoding). Players then know the duration and seek anywhere; many read only the
 * index of a fragmented file, which says nothing (no duration, a timeline that won't seek).
 */

interface Box { type: string, start: number, size: number, header: number }

interface Track {
	id: number
	/** the trak's boxes kept as they are, but its media's sample table rebuilt */
	tkhd: Buffer
	mdhd: Buffer
	hdlr: Buffer
	minfOthers: Buffer[]
	stsd: Buffer
	otherTrak: Buffer[]
	otherMdia: Buffer[]
	timescale: number
	video: boolean
	defaults: { duration: number, size: number, flags: number }
	durations: number[]
	sizes: number[]
	offsets: number[]
	ctos: number[]
	sync: number[]
	/** chunks: [first sample, count, file offset] */
	chunks: Array<[number, number, number]>
}

class Reader {
	constructor(private readonly fd: number, readonly length: number) {}
	read(at: number, size: number): Buffer {
		const out = Buffer.alloc(size)
		let done = 0
		while (done < size) {
			const n = readSync(this.fd, out, done, size - done, at + done)
			if (n <= 0) throw new Error('unexpected end of file')
			done += n
		}
		return out
	}
	boxes(from: number, to: number): Box[] {
		const out: Box[] = []
		let at = from
		while (at + 8 <= to) {
			const h = this.read(at, 16 <= to - at ? 16 : 8)
			let size = h.readUInt32BE(0)
			const type = h.toString('latin1', 4, 8)
			let header = 8
			if (size === 1) { size = Number(h.readBigUInt64BE(8)); header = 16 }
			else if (size === 0) size = to - at
			if (size < header || at + size > to) throw new Error(`bad box ${type}`)
			out.push({ type, start: at, size, header })
			at += size
		}
		return out
	}
	body(b: Box): Buffer { return this.read(b.start + b.header, b.size - b.header) }
	whole(b: Box): Buffer { return this.read(b.start, b.size) }
}

function box(type: string, ...parts: Buffer[]): Buffer {
	const body = Buffer.concat(parts)
	const head = Buffer.alloc(8)
	head.writeUInt32BE(8 + body.length, 0)
	head.write(type, 4, 'latin1')
	return Buffer.concat([head, body])
}

function full(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
	const vf = Buffer.alloc(4)
	vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0)
	return box(type, vf, ...parts)
}

function u32s(values: number[]): Buffer {
	const b = Buffer.alloc(values.length * 4)
	values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4))
	return b
}

/** A box's duration field set (mvhd, tkhd, mdhd: version 0 or 1, at a known place). */
function withDuration(whole: Buffer, duration: number, at0: number, at1: number): Buffer {
	const out = Buffer.from(whole)
	const version = out[8]
	if (version === 1) out.writeBigUInt64BE(BigInt(duration), 8 + at1)
	else out.writeUInt32BE(Math.min(duration, 0xffffffff), 8 + at0)
	return out
}

function sampleTable(t: Track): Buffer {
	// stts: durations, run-length
	const stts: number[] = []
	for (const d of t.durations) {
		if (stts.length && stts[stts.length - 1] === d) stts[stts.length - 2]++
		else stts.push(1, d)
	}
	const parts = [box('stsd', t.stsd), full('stts', 0, 0, u32s([stts.length / 2, ...stts]))]
	if (t.ctos.some(c => c !== 0)) {
		const ctts: number[] = []
		for (const c of t.ctos) {
			if (ctts.length && ctts[ctts.length - 1] === c) ctts[ctts.length - 2]++
			else ctts.push(1, c)
		}
		const b = Buffer.alloc(4 + ctts.length * 4)
		b.writeUInt32BE(ctts.length / 2, 0)
		for (let i = 0; i < ctts.length; i += 2) { b.writeUInt32BE(ctts[i], 4 + i * 4); b.writeInt32BE(ctts[i + 1], 8 + i * 4) }
		parts.push(full('ctts', 1, 0, b))
	}
	if (t.video && t.sync.length < t.sizes.length) parts.push(full('stss', 0, 0, u32s([t.sync.length, ...t.sync.map(i => i + 1)])))
	// stsc: one entry where the samples per chunk change
	const stsc: number[] = []
	t.chunks.forEach(([, count], i) => {
		if (!stsc.length || stsc[stsc.length - 2] !== count) stsc.push(i + 1, count, 1)
	})
	parts.push(full('stsc', 0, 0, u32s([stsc.length / 3, ...stsc])))
	parts.push(full('stsz', 0, 0, u32s([0, t.sizes.length, ...t.sizes])))
	const co = Buffer.alloc(4 + t.chunks.length * 8)
	co.writeUInt32BE(t.chunks.length, 0)
	t.chunks.forEach(([, , offset], i) => co.writeBigUInt64BE(BigInt(offset), 4 + i * 8))
	parts.push(full('co64', 0, 0, co))
	return box('stbl', ...parts)
}

/** `src` (fragmented) rewritten to `dst`. Throws when it isn't a fragmented MP4 it understands. */
export function defragment(src: string, dst: string): void {
	const fd = openSync(src, 'r')
	try {
		const r = new Reader(fd, fstatSync(fd).size)
		const top = r.boxes(0, r.length)
		const ftyp = top.find(b => b.type === 'ftyp')
		const moov = top.find(b => b.type === 'moov')
		if (!ftyp || !moov) throw new Error('not an MP4')
		const inMoov = r.boxes(moov.start + moov.header, moov.start + moov.size)
		const mvhd = inMoov.find(b => b.type === 'mvhd')
		const mvex = inMoov.find(b => b.type === 'mvex')
		if (!mvhd || !mvex) throw new Error('not a fragmented MP4')
		const mvhdBody = r.body(mvhd)
		const movieScale = mvhdBody.readUInt32BE(mvhdBody[0] === 1 ? 20 : 12)

		const tracks = new Map<number, Track>()
		for (const trak of inMoov.filter(b => b.type === 'trak')) {
			const inTrak = r.boxes(trak.start + trak.header, trak.start + trak.size)
			const tkhd = inTrak.find(b => b.type === 'tkhd')!
			const mdia = inTrak.find(b => b.type === 'mdia')!
			const tkhdBody = r.body(tkhd)
			const id = tkhdBody.readUInt32BE(tkhdBody[0] === 1 ? 20 : 12)
			const inMdia = r.boxes(mdia.start + mdia.header, mdia.start + mdia.size)
			const mdhd = inMdia.find(b => b.type === 'mdhd')!
			const hdlr = inMdia.find(b => b.type === 'hdlr')!
			const minf = inMdia.find(b => b.type === 'minf')!
			const mdhdBody = r.body(mdhd)
			const inMinf = r.boxes(minf.start + minf.header, minf.start + minf.size)
			const stbl = inMinf.find(b => b.type === 'stbl')!
			const stsd = r.boxes(stbl.start + stbl.header, stbl.start + stbl.size).find(b => b.type === 'stsd')!
			tracks.set(id, {
				id,
				tkhd: r.whole(tkhd), mdhd: r.whole(mdhd), hdlr: r.whole(hdlr),
				minfOthers: inMinf.filter(b => b.type !== 'stbl').map(b => r.whole(b)),
				stsd: r.body(stsd),
				otherTrak: inTrak.filter(b => b.type !== 'tkhd' && b.type !== 'mdia' && b.type !== 'edts').map(b => r.whole(b)),
				otherMdia: inMdia.filter(b => !['mdhd', 'hdlr', 'minf'].includes(b.type)).map(b => r.whole(b)),
				timescale: mdhdBody.readUInt32BE(mdhdBody[0] === 1 ? 20 : 12),
				video: r.body(hdlr).toString('latin1', 8, 12) === 'vide',
				defaults: { duration: 0, size: 0, flags: 0 },
				durations: [], sizes: [], offsets: [], ctos: [], sync: [], chunks: [],
			})
		}
		for (const trex of r.boxes(mvex.start + mvex.header, mvex.start + mvex.size).filter(b => b.type === 'trex')) {
			const b = r.body(trex)
			const t = tracks.get(b.readUInt32BE(4))
			if (t) t.defaults = { duration: b.readUInt32BE(12), size: b.readUInt32BE(16), flags: b.readUInt32BE(20) }
		}

		// the fragments' sample tables
		for (const moof of top.filter(b => b.type === 'moof')) {
			for (const traf of r.boxes(moof.start + moof.header, moof.start + moof.size).filter(b => b.type === 'traf')) {
				const inTraf = r.boxes(traf.start + traf.header, traf.start + traf.size)
				const tfhd = r.body(inTraf.find(b => b.type === 'tfhd')!)
				const tf = tfhd.readUInt32BE(0) & 0xffffff
				const t = tracks.get(tfhd.readUInt32BE(4))
				if (!t) continue
				let p = 8
				let base = moof.start
				if (tf & 0x1) { base = Number(tfhd.readBigUInt64BE(p)); p += 8 }
				if (tf & 0x2) p += 4
				let defDuration = t.defaults.duration, defSize = t.defaults.size, defFlags = t.defaults.flags
				if (tf & 0x8) { defDuration = tfhd.readUInt32BE(p); p += 4 }
				if (tf & 0x10) { defSize = tfhd.readUInt32BE(p); p += 4 }
				if (tf & 0x20) { defFlags = tfhd.readUInt32BE(p); p += 4 }
				let next = base
				for (const trunBox of inTraf.filter(b => b.type === 'trun')) {
					const trun = r.body(trunBox)
					const version = trun[0]
					const f = trun.readUInt32BE(0) & 0xffffff
					const count = trun.readUInt32BE(4)
					let q = 8
					let offset = next
					if (f & 0x1) { offset = base + trun.readInt32BE(q); q += 4 }
					let firstFlags: number | null = null
					if (f & 0x4) { firstFlags = trun.readUInt32BE(q); q += 4 }
					const first = t.sizes.length
					let at = offset
					for (let i = 0; i < count; i++) {
						const duration = f & 0x100 ? trun.readUInt32BE((q += 4) - 4) : defDuration
						const size = f & 0x200 ? trun.readUInt32BE((q += 4) - 4) : defSize
						let flags = f & 0x400 ? trun.readUInt32BE((q += 4) - 4) : defFlags
						if (i === 0 && firstFlags !== null) flags = firstFlags
						const cto = f & 0x800 ? (version === 0 ? trun.readUInt32BE((q += 4) - 4) : trun.readInt32BE((q += 4) - 4)) : 0
						t.durations.push(duration)
						t.sizes.push(size)
						t.offsets.push(at)
						t.ctos.push(cto)
						if (!(flags & 0x10000)) t.sync.push(t.sizes.length - 1)
						at += size
					}
					if (count) t.chunks.push([first, count, offset])
					next = at
				}
			}
		}
		const all = [...tracks.values()].filter(t => t.sizes.length)
		if (!all.length) throw new Error('no samples')
		// a last sample without duration: as long as the one before
		for (const t of all) {
			const n = t.durations.length
			if (n > 1 && t.durations[n - 1] === 0) t.durations[n - 1] = t.durations[n - 2]
		}

		// the chunks, in file order, laid out in the new mdat
		const chunks = all.flatMap(t => t.chunks.map(c => ({ t, c, bytes: t.sizes.slice(c[0], c[0] + c[1]).reduce((a, b) => a + b, 0) })))
			.sort((a, b) => a.c[2] - b.c[2])
		const sources = chunks.map(({ c, bytes }) => ({ from: c[2], bytes }))

		const build = (mdatStart: number) => {
			let at = mdatStart + 16
			for (const ch of chunks) { ch.c[2] = at; at += ch.bytes }
			let movieDuration = 0
			const traks = all.map(t => {
				const mediaDuration = t.durations.reduce((a, b) => a + b, 0)
				const inMovie = Math.round(mediaDuration * movieScale / t.timescale)
				movieDuration = Math.max(movieDuration, inMovie)
				const minf = box('minf', ...t.minfOthers, sampleTable(t))
				const mdia = box('mdia', withDuration(t.mdhd, mediaDuration, 16, 24), t.hdlr, ...t.otherMdia, minf)
				return box('trak', withDuration(t.tkhd, inMovie, 20, 28), ...t.otherTrak, mdia)
			})
			const mvhdOut = withDuration(r.whole(mvhd), movieDuration, 16, 24)
			const others = inMoov.filter(b => !['mvhd', 'mvex', 'trak'].includes(b.type)).map(b => r.whole(b))
			return box('moov', mvhdOut, ...traks, ...others)
		}
		const ftypOut = r.whole(ftyp)
		// the index's size doesn't depend on the offsets (64-bit ones): built once to measure it
		const sizeOfMoov = build(0).length
		const moovOut = build(ftypOut.length + sizeOfMoov)
		const total = sources.reduce((a, s) => a + s.bytes, 0)
		const mdatHead = Buffer.alloc(16)
		mdatHead.writeUInt32BE(1, 0)
		mdatHead.write('mdat', 4, 'latin1')
		mdatHead.writeBigUInt64BE(BigInt(16 + total), 8)

		const out = openSync(dst, 'w', 0o600)
		try {
			writeSync(out, ftypOut)
			writeSync(out, moovOut)
			writeSync(out, mdatHead)
			const CHUNK = 4 * 1024 * 1024
			for (const s of sources) {
				for (let done = 0; done < s.bytes; done += CHUNK) writeSync(out, r.read(s.from + done, Math.min(CHUNK, s.bytes - done)))
			}
		}
		finally { closeSync(out) }
	}
	finally { closeSync(fd) }
}
