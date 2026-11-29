import { BrowserWindow, ipcMain, type WebContents } from 'electron'

import { hubbyPartition, webSession } from '../session/sessions'

/**
 * A hubby's background web surfaces (client docs/plan-discover-pipeline.md): a web page its
 * background frame drives unseen (Discover's scanner plays a video's page and captures it), as an
 * offscreen window of its own — drawn whatever the app's window does (shown, in the tray,
 * minimized: a webview of a hidden or minimized window stops drawing, measured in phase 0).
 * Like its webviews: the hubby's session (`persist:hubby:<id>`: its integrations' cookies, the
 * blocklist, its way out through the VPN), no Node, no new window, http(s) pages only. Its events go
 * to the window that opened it; it closes with it.
 */

interface Surface { hubby: string, owner: WebContents, window: BrowserWindow }

const surfaces = new Map<number, Surface>()
const MAX_PER_HUBBY = 2

function ofOwner(owner: WebContents, id: unknown): Surface {
	const s = typeof id === 'number' ? surfaces.get(id) : undefined
	if (!s || s.owner !== owner || s.window.isDestroyed()) throw new Error('no such background surface')
	return s
}

const httpUrl = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//i.test(url)

/** Whether these WebContents are a background surface's (the app windows' own rules don't apply). */
export function isBackgroundSurface(contents: WebContents): boolean {
	return surfaces.has(contents.id)
}

/** The background surface's WebContents a window opened for a hubby (a snapshot takes it), null: none. */
export function backgroundSurfaceContents(owner: WebContents, hubby: string, wcId: number): WebContents | null {
	for (const s of surfaces.values()) {
		if (s.owner === owner && s.hubby === hubby && !s.window.isDestroyed() && s.window.webContents.id === wcId) return s.window.webContents
	}
	return null
}

function close(id: number): void {
	const s = surfaces.get(id)
	surfaces.delete(id)
	if (s && !s.window.isDestroyed()) s.window.destroy()
}

export function setupBackgroundSurfaces(): void {
	/**
	 * Opens one (the app has checked the hubby's scope app:background): { id, wcId } — its id for
	 * the calls, its WebContents id for a snapshot.
	 */
	ipcMain.handle('bg-surface:open', (e, hubby: unknown, options: unknown) => {
		if (typeof hubby !== 'string' || !/^[a-z0-9-]{1,80}$/.test(hubby)) throw new Error('invalid hubby')
		const o = (options ?? {}) as { width?: unknown, height?: unknown, userAgent?: unknown }
		const owned = [...surfaces.values()].filter(s => s.owner === e.sender && s.hubby === hubby)
		if (owned.length >= MAX_PER_HUBBY) throw new Error(`at most ${MAX_PER_HUBBY} background surfaces`)
		const width = Math.min(1920, Math.max(320, Number(o.width) || 1280))
		const height = Math.min(1080, Math.max(180, Number(o.height) || 720))
		const partition = hubbyPartition(hubby)
		webSession(partition)
		const window = new BrowserWindow({
			show: false,
			width,
			height,
			webPreferences: {
				offscreen: true,
				partition,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				backgroundThrottling: false,
				autoplayPolicy: 'no-user-gesture-required',
				// muted: a background page never makes a sound
			}
		})
		window.webContents.setAudioMuted(true)
		window.webContents.setFrameRate(30)
		if (typeof o.userAgent === 'string' && o.userAgent) window.webContents.setUserAgent(o.userAgent)
		window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
		const id = window.webContents.id
		const owner = e.sender
		surfaces.set(id, { hubby, owner, window })
		const emit = (event: string, detail: Record<string, unknown>) => {
			if (!owner.isDestroyed()) owner.send('bg-surface:event', { id, event, detail })
		}
		const wc = window.webContents
		wc.on('dom-ready', () => emit('dom-ready', {}))
		wc.on('did-navigate', (_e, url) => emit('did-navigate', { url, isMainFrame: true }))
		wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
			if (isMainFrame) emit('did-fail-load', { errorCode, errorDescription, validatedURL, isMainFrame })
		})
		wc.on('render-process-gone', (_e, details) => emit('gone', { reason: details.reason }))
		// its pages stay on the web (a page leading elsewhere, intent: or file:, goes nowhere)
		wc.on('will-navigate', (ev, url) => { if (!httpUrl(url)) ev.preventDefault() })
		// it goes with the window that opened it: closed, or its page loaded again (its routes are
		// in-page navigations: not those)
		const drop = () => close(id)
		owner.once('destroyed', drop)
		const onNavigate = () => { owner.off('did-navigate', onNavigate); drop() }
		owner.on('did-navigate', onNavigate)
		return { id, wcId: id }
	})

	ipcMain.handle('bg-surface:load', async (e, id: unknown, url: unknown, referrer: unknown) => {
		const s = ofOwner(e.sender, id)
		if (!httpUrl(url)) throw new Error('a background surface loads an http(s) page')
		await s.window.loadURL(url, httpUrl(referrer) ? { httpReferrer: referrer } : undefined).catch(err => {
			// a failed load is told as did-fail-load (an aborted one, by a redirect, isn't one)
			if (!String(err?.message ?? err).includes('ERR_ABORTED')) throw err
		})
		return null
	})

	ipcMain.handle('bg-surface:exec', (e, id: unknown, code: unknown) => ofOwner(e.sender, id).window.webContents.executeJavaScript(String(code)))

	ipcMain.handle('bg-surface:close', (e, id: unknown) => {
		ofOwner(e.sender, id)
		close(id as number)
		return null
	})
}
