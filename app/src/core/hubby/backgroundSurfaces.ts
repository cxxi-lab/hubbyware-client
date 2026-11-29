import { platform } from '@platform'
import { ensureIntegrationForUrl } from '@shared/web/integrations'
import type { ApiCall } from '@core/api/client'
import type { HostMessage } from '@cxxi-lab/hubbyware-sdk/protocol'
import { holdTunnel } from '@core/vpn/TunnelGate'

/**
 * A hubby's background web surfaces, the host's side (client docs/plan-discover-pipeline.md): pages
 * its background frame drives unseen (an offscreen window of the desktop: main
 * hubbies/backgroundSurfaces.ts). Its scope app:background; its site's integration applied before
 * each page; the VPN tunnel held while one is open, for a hubby going out through it; their
 * events told to the frame; all closed with the frame.
 */
export function backgroundSurfaceMethods({ hubby, vpn, call, send, snapshot, granted }: {
	hubby: string
	/** it goes out through the VPN: its pages wait for the tunnel */
	vpn: boolean
	call: ApiCall
	send: (message: HostMessage) => void
	/** a picture of a surface (its WebContents id), with its vector if asked (the host's snapshot) */
	snapshot: (wcId: number, request: unknown) => Promise<unknown>
	granted: (scope: string) => boolean
}): { methods: Record<string, (...args: unknown[]) => unknown>, dispose: () => void } {
	const api = platform.backgroundSurfaces
	const open = new Set<number>()
	let tunnel: (() => void) | null = null
	const off = api?.onEvent(e => { if (open.has(e.id)) send({ type: 'bgsurface', surface: e.id, event: e.event, detail: e.detail }) }) ?? (() => {})
	const check = () => {
		if (!granted('app:background')) throw new Error('scope_denied: app:background')
		if (!api) throw new Error('unavailable: background surfaces run on a desktop only')
		return api
	}
	const owned = (id: unknown): number => {
		if (typeof id !== 'number' || !open.has(id)) throw new Error('no such background surface')
		return id
	}
	const closed = (id: number) => {
		open.delete(id)
		if (open.size === 0 && tunnel) { tunnel(); tunnel = null }
	}
	return {
		methods: {
			'bgsurface.open': async (options: unknown) => {
				const surfaces = check()
				if (vpn && !tunnel) tunnel = await holdTunnel(hubby)
				const { id } = await surfaces.open(hubby, options ?? {})
				open.add(id)
				return id
			},
			'bgsurface.load': async (id: unknown, url: unknown, referrer: unknown) => {
				const surfaces = check()
				if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('a background surface loads an http(s) page')
				await ensureIntegrationForUrl(call, url)
				await surfaces.load(owned(id), url, typeof referrer === 'string' ? referrer : undefined)
				return null
			},
			'bgsurface.exec': (id: unknown, code: unknown) => check().exec(owned(id), String(code)),
			'bgsurface.snapshot': (id: unknown, request: unknown) => { check(); return snapshot(owned(id), request) },
			'bgsurface.close': async (id: unknown) => {
				const surfaces = check()
				const n = owned(id)
				closed(n)
				await surfaces.close(n).catch(() => {})
				return null
			}
		},
		dispose: () => {
			off()
			for (const id of [...open]) { closed(id); void api?.close(id).catch(() => {}) }
			if (tunnel) { tunnel(); tunnel = null }
		}
	}
}
