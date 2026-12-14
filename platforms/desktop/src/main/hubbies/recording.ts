import { app, BrowserWindow, dialog, ipcMain, webContents, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { defragment } from './mp4'

/**
 * Recording a hubby's web surface (server docs/plan-enregistrement.md): what its webview shows and
 * plays, image and sound. The app's window captures the webview as a tab (its media source, given
 * here) and records it (MediaRecorder); the file grows here, in the temporary folder, and is saved
 * where the user says ("Save as", on the hubby's default folder). The bytes never reach the hubby:
 * it starts, stops and names, the user saves.
 *
 * The tab capture asks for the "media" permission in the captured webview's name (no device: no
 * microphone, no camera): granted only to a webview a source was just given for (`allowsCapture`).
 */

const PREFIX = 'hubbyware-rec-'
/** how long a source given may be opened (the capture follows at once) */
const ARMED_MS = 10_000
const ID = /^[a-z][a-z0-9-]{0,80}$/

const armed = new Map<number, number>()

interface Recording { owner: WebContents, hubby: string, file: string, writing: Promise<void> }
const recordings = new Map<string, Recording>()

const foldersFile = () => path.join(app.getPath('userData'), 'recordings.json')

function readFolders(): Record<string, string> {
	try {
		const out = JSON.parse(readFileSync(foldersFile(), 'utf8')) as unknown
		return out && typeof out === 'object' ? out as Record<string, string> : {}
	}
	catch {
		return {}
	}
}

/** A hubby's default folder: the one chosen in its settings, else the user's Videos folder. */
function folderOf(hubby: string): string {
	const chosen = readFolders()[hubby]
	if (chosen && existsSync(chosen)) return chosen
	try { return app.getPath('videos') }
	catch { return app.getPath('home') }
}

/** Whether a capture's permission request is one this side armed (a webview's tab capture, no device). */
export function allowsCapture(contents: WebContents, permission: string, details: { mediaTypes?: string[] } | undefined): boolean {
	if (permission !== 'media' || contents.getType() !== 'webview') return false
	if ((details?.mediaTypes ?? []).length > 0) return false
	const until = armed.get(contents.id)
	if (until === undefined || until < Date.now()) return false
	armed.delete(contents.id)
	return true
}

/** A file name the user's system takes (no folder in it, no control character), ending in .mp4. */
function safeName(name: unknown): string {
	const base = (typeof name === 'string' ? name : '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 150)
	const stem = base.replace(/\.mp4$/i, '') || `recording-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}`
	return `${stem}.mp4`
}

function owned(sender: WebContents, token: unknown): Recording {
	const r = typeof token === 'string' ? recordings.get(token) : undefined
	if (!r || r.owner !== sender) throw new Error('no such recording')
	return r
}

async function discard(token: string): Promise<void> {
	const r = recordings.get(token)
	if (!r) return
	recordings.delete(token)
	await r.writing.catch(() => {})
	await unlink(r.file).catch(() => {})
}

/** Left over by a previous run (the app quit while recording): removed. */
function sweep(): void {
	const dir = app.getPath('temp')
	try {
		for (const name of readdirSync(dir)) {
			if (!name.startsWith(PREFIX)) continue
			const file = path.join(dir, name)
			try { if (Date.now() - statSync(file).mtimeMs > 60_000) unlinkSync(file) }
			catch { /* in use or gone */ }
		}
	}
	catch { /* no temporary folder */ }
}

export function setupRecording(): void {
	sweep()

	// the media source of a webview the asking window shows: armed for its capture
	ipcMain.handle('rec:source', (e, hubby: unknown, surfaceId: unknown) => {
		if (typeof hubby !== 'string' || !ID.test(hubby)) throw new Error('invalid recording')
		const wc = typeof surfaceId === 'number' ? webContents.fromId(surfaceId) : undefined
		if (!wc || wc.isDestroyed() || wc.getType() !== 'webview' || wc.hostWebContents !== e.sender) throw new Error('no such surface')
		armed.set(wc.id, Date.now() + ARMED_MS)
		return wc.getMediaSourceId(e.sender)
	})

	ipcMain.handle('rec:open', (e, hubby: unknown) => {
		if (typeof hubby !== 'string' || !ID.test(hubby)) throw new Error('invalid recording')
		const token = randomUUID()
		const file = path.join(app.getPath('temp'), `${PREFIX}${token}.mp4`)
		writeFileSync(file, Buffer.alloc(0), { mode: 0o600 })
		recordings.set(token, { owner: e.sender, hubby, file, writing: Promise.resolve() })
		e.sender.once('destroyed', () => { void discard(token) })
		return token
	})

	// its pieces, in order (each written after the one before)
	ipcMain.handle('rec:chunk', (e, token: unknown, data: unknown) => {
		const r = owned(e.sender, token)
		if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) throw new Error('invalid recording')
		const bytes = data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
		r.writing = r.writing.then(() => appendFile(r.file, bytes))
		return r.writing.then(() => null)
	})

	// "Save as" on the hubby's folder, the name proposed: the path saved, or null (cancelled)
	ipcMain.handle('rec:finish', async (e, token: unknown, name: unknown) => {
		const r = owned(e.sender, token)
		await r.writing
		const window = BrowserWindow.fromWebContents(e.sender)
		const options = { defaultPath: path.join(folderOf(r.hubby), safeName(name)), filters: [{ name: 'MP4 video', extensions: ['mp4'] }] }
		// development: saved in HUB_REC_SAVE_TO without asking (tests drive the app, not its dialogs)
		const testDir = !app.isPackaged ? process.env['HUB_REC_SAVE_TO'] : undefined
		const chosen = testDir ? { canceled: false, filePath: path.join(testDir, safeName(name)) }
			: window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
		if (chosen.canceled || !chosen.filePath) {
			await discard(token as string)
			return null
		}
		const target = /\.mp4$/i.test(chosen.filePath) ? chosen.filePath : `${chosen.filePath}.mp4`
		recordings.delete(token as string)
		// recorded in fragments (no duration, no index up front: many players won't seek): one index
		// written up front, the samples copied as they are; the file as recorded when that fails
		let file = r.file
		try {
			defragment(r.file, `${r.file}.mp4`)
			await unlink(r.file).catch(() => {})
			file = `${r.file}.mp4`
		}
		catch (err) {
			console.warn('[recording] kept fragmented', err)
			await unlink(`${r.file}.mp4`).catch(() => {})
		}
		try { await rename(file, target) }
		catch {
			// another disk: copied, then removed
			copyFileSync(file, target)
			await unlink(file).catch(() => {})
		}
		return target
	})

	ipcMain.handle('rec:discard', (e, token: unknown) => {
		owned(e.sender, token)
		return discard(token as string).then(() => null)
	})

	ipcMain.handle('rec:folder', (_e, hubby: unknown) => {
		if (typeof hubby !== 'string' || !ID.test(hubby)) throw new Error('invalid hubby')
		return folderOf(hubby)
	})

	ipcMain.handle('rec:choose-folder', async (e, hubby: unknown) => {
		if (typeof hubby !== 'string' || !ID.test(hubby)) throw new Error('invalid hubby')
		const window = BrowserWindow.fromWebContents(e.sender)
		const options = { defaultPath: folderOf(hubby), properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'> }
		const chosen = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
		const folder = chosen.canceled ? null : chosen.filePaths[0] ?? null
		if (!folder) return null
		writeFileSync(foldersFile(), JSON.stringify({ ...readFolders(), [hubby]: folder }))
		return folder
	})
}
