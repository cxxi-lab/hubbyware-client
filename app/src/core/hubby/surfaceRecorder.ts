import type { RecordingApi } from '@platform/types'
import type { WebviewElement } from './HubbySurfaces'

/**
 * A hubby's web surface recorded (server docs/plan-enregistrement.md, desktop): its webview
 * captured as a tab (image and sound; the capture takes the page's sound away from the speakers,
 * so it is played back here meanwhile: the app's mute applies to it too, the window being muted),
 * recorded as MP4 (H.264 + Opus: Chromium has no AAC on Linux) at the size the webview draws (its
 * `resolution`, else its place's, in pixels). Paused while its media is, with `followMedia`. The
 * pieces go to the main process as they come; stopped, the main process offers to save the file.
 */

const TYPES = ['video/mp4;codecs=avc1,opus', 'video/mp4']

export interface RecorderEvents {
	/** its state changed (told to the frame as the surface's `recording` event) */
	changed(state: 'recording' | 'paused' | 'stopped', elapsed: number): void
}

interface Running {
	recorder: MediaRecorder
	stream: MediaStream
	/** the captured sound played back (the capture silences the page) */
	monitor: AudioContext
	token: string
	writing: Promise<unknown>
	failed: Error | null
	/** ms recorded before the current stretch, and when it started (null: paused) */
	before: number
	since: number | null
	offs: Array<() => void>
}

type Webview = WebviewElement & { getWebContentsId(): number }

/** The surfaces' recordings of one hubby, one per surface at most. */
export class SurfaceRecorder {
	private running = new Map<number, Running>()

	constructor(private readonly hubby: string, private readonly api: RecordingApi, private readonly events: (surface: number) => RecorderEvents) {}

	private elapsed(r: Running): number {
		return r.before + (r.since === null ? 0 : performance.now() - r.since)
	}

	private pause(id: number, r: Running): void {
		if (r.recorder.state !== 'recording') return
		r.recorder.pause()
		r.before = this.elapsed(r)
		r.since = null
		this.events(id).changed('paused', r.before)
	}

	private resume(id: number, r: Running): void {
		if (r.recorder.state !== 'paused') return
		r.recorder.resume()
		r.since = performance.now()
		this.events(id).changed('recording', r.before)
	}

	async start(id: number, el: WebviewElement, options: { followMedia?: boolean }): Promise<void> {
		if (this.running.has(id)) throw new Error('This surface is already being recorded')
		if (typeof el.getWebContentsId !== 'function') throw new Error('unavailable: a surface is recorded on a desktop only')
		const view = el as Webview
		const type = TYPES.find(t => MediaRecorder.isTypeSupported(t))
		if (!type) throw new Error('unavailable: this device records no MP4')
		// the size it draws at, in pixels (its layout's, before the scale that fits it in its place)
		const dpr = window.devicePixelRatio || 1
		const even = (n: number) => Math.max(2, Math.round(n * dpr / 2) * 2)
		const width = even(view.offsetWidth)
		const height = even(view.offsetHeight)
		const source = await this.api.source(this.hubby, view.getWebContentsId())
		const tab = { chromeMediaSource: 'tab', chromeMediaSourceId: source }
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: { mandatory: tab },
			video: { mandatory: { ...tab, minWidth: width, maxWidth: width, minHeight: height, maxHeight: height, maxFrameRate: 30 } }
		} as unknown as MediaStreamConstraints)
		let token: string
		try { token = await this.api.open(this.hubby) }
		catch (err) { stream.getTracks().forEach(t => t.stop()); throw err }
		const monitor = new AudioContext()
		monitor.createMediaStreamSource(stream).connect(monitor.destination)
		// about 0.13 bit a pixel at 30 images a second: 8 Mbit/s in 1080p
		const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: Math.round(width * height * 30 * 0.13), audioBitsPerSecond: 192_000 })
		const r: Running = { recorder, stream, monitor, token, writing: Promise.resolve(), failed: null, before: 0, since: performance.now(), offs: [] }
		recorder.ondataavailable = e => {
			if (!e.data.size) return
			r.writing = r.writing.then(async () => this.api.chunk(token, await e.data.arrayBuffer())).catch(err => { r.failed ??= err instanceof Error ? err : new Error(String(err)) })
		}
		this.running.set(id, r)
		recorder.start(1000)
		this.events(id).changed('recording', 0)
		if (options.followMedia) {
			const on = (event: string, fn: () => void) => {
				el.addEventListener(event, fn)
				r.offs.push(() => el.removeEventListener(event, fn))
			}
			on('media-paused', () => this.pause(id, r))
			on('media-started-playing', () => this.resume(id, r))
			// started on a paused video: paused until it plays
			const playing = await el.executeJavaScript(`[...document.querySelectorAll('video, audio')].some(m => !m.paused)`).catch(() => true)
			if (playing === false) this.pause(id, r)
		}
	}

	private async end(id: number): Promise<Running> {
		const r = this.running.get(id)
		if (!r) throw new Error('This surface is not being recorded')
		this.running.delete(id)
		r.offs.forEach(off => off())
		const elapsed = this.elapsed(r)
		if (r.recorder.state !== 'inactive') {
			const stopped = new Promise(resolve => r.recorder.addEventListener('stop', resolve, { once: true }))
			r.recorder.stop()
			await stopped
		}
		r.stream.getTracks().forEach(t => t.stop())
		void r.monitor.close().catch(() => {})
		await r.writing
		this.events(id).changed('stopped', elapsed)
		return r
	}

	/** Stopped and offered to the user: the file name saved, null: not saved. */
	async stop(id: number, name: string): Promise<string | null> {
		const r = await this.end(id)
		if (r.failed) {
			await this.api.discard(r.token).catch(() => {})
			throw new Error(`The recording failed: ${r.failed.message}`)
		}
		const saved = await this.api.finish(r.token, name)
		return saved === null ? null : saved.split(/[\\/]/).pop() ?? saved
	}

	async cancel(id: number): Promise<void> {
		if (!this.running.has(id)) return
		const r = await this.end(id)
		await this.api.discard(r.token).catch(() => {})
	}

	/** Its surface gone: its recording dropped. */
	drop(id: number): void {
		void this.cancel(id).catch(err => console.warn('[recording] not dropped', err))
	}

	dropAll(): void {
		for (const id of [...this.running.keys()]) this.drop(id)
	}
}
