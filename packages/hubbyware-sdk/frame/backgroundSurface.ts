import type { SurfaceSnapshot, SurfaceSnapshotOptions } from './WebSurface'
import { call, onHostMessage } from './sdk'

/**
 * A web page the hubby's background frame drives unseen (client docs/plan-discover-pipeline.md):
 * an offscreen window of the desktop, drawn whatever the app's window does, in the hubby's session
 * (its sites' integrations, the blocklist, the VPN for a hubby going out through it: its pages wait
 * for the tunnel). Scope app:background, a desktop; closed with the frame.
 */
export interface BackgroundSurface {
	readonly id: number
	/** loads a page (http(s)), its site's integration applied first */
	load(url: string, referrer?: string): Promise<void>
	executeJavaScript(code: string): Promise<unknown>
	/** a picture of it (and its vector by one of the hubby's image models), as a WebSurface's */
	snapshot(options?: SurfaceSnapshotOptions): Promise<SurfaceSnapshot>
	/** dom-ready, did-navigate { url }, did-fail-load { errorCode, errorDescription }, gone { reason } */
	addEventListener(event: string, listener: (detail: Record<string, unknown>) => void): () => void
	close(): Promise<void>
}

export interface BackgroundSurfaceOptions {
	/** its page's size (CSS px): 320–1920 × 180–1080, 1280 × 720 by default */
	width?: number
	height?: number
	userAgent?: string
}

const listeners = new Map<number, Map<string, Set<(detail: Record<string, unknown>) => void>>>()

onHostMessage(m => {
	if (m.type === 'bgsurface') listeners.get(m.surface)?.get(m.event)?.forEach(l => l(m.detail))
})

export const backgroundSurface = {
	/** Opens one (at most 2 at a time). */
	async open(options: BackgroundSurfaceOptions = {}): Promise<BackgroundSurface> {
		const id = await call<number>('bgsurface.open', options)
		const mine = new Map<string, Set<(detail: Record<string, unknown>) => void>>()
		listeners.set(id, mine)
		return {
			id,
			load: (url, referrer) => call<void>('bgsurface.load', id, url, referrer),
			executeJavaScript: code => call('bgsurface.exec', id, code),
			snapshot: snap => call<SurfaceSnapshot>('bgsurface.snapshot', id, snap ?? {}),
			addEventListener(event, listener) {
				let set = mine.get(event)
				if (!set) mine.set(event, set = new Set())
				set.add(listener)
				return () => { set!.delete(listener) }
			},
			close: async () => {
				listeners.delete(id)
				await call('bgsurface.close', id)
			}
		}
	}
}
