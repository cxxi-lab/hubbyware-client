import { app, ipcMain } from 'electron'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * A hubby's files on this device (SDK `localFiles`, server docs/plan-tagger-collection.md § 4.5): its
 * own folder in the app's data (`<userData>/hubby-files/<hubby>`), never synced, never shared with
 * another hubby. Paths are relative, made of plain names (letters, digits, `.`, `_`, `-`); a quota
 * per hubby. The app's window asks for its hubbies (HubbyHost: the hubby is the frame's own).
 */

const ID = /^[a-z][a-z0-9-]{0,80}$/
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/
const MAX_DEPTH = 8
/** a hubby's whole folder */
export const QUOTA = 4 * 1024 ** 3
/** one file */
export const MAX_FILE = 256 * 1024 ** 2

const root = () => path.join(app.getPath('userData'), 'hubby-files')
const folderOf = (hubby: string) => path.join(root(), hubby)

function hubbyId(hubby: unknown): string {
	if (typeof hubby !== 'string' || !ID.test(hubby)) throw new Error('invalid hubby')
	return hubby
}

/** A path of the hubby's folder (`a/b.bin`), checked: plain names only, no `..`, no absolute path. */
function resolve(hubby: string, rel: unknown, allowRoot = false): string {
	if (allowRoot && (rel === undefined || rel === null || rel === '')) return folderOf(hubby)
	if (typeof rel !== 'string' || rel.length > 400) throw new Error('invalid path')
	const segments = rel.split('/')
	if (segments.length > MAX_DEPTH || segments.some(s => !SEGMENT.test(s) || s === '.' || s === '..')) throw new Error(`invalid path: ${rel}`)
	return path.join(folderOf(hubby), ...segments)
}

async function sizeOf(dir: string): Promise<number> {
	let total = 0
	for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const p = path.join(dir, entry.name)
		if (entry.isDirectory()) total += await sizeOf(p)
		else if (entry.isFile()) total += (await stat(p).catch(() => null))?.size ?? 0
	}
	return total
}

/** the folder's size, kept (measured once, then followed as files are written and removed) */
const used = new Map<string, number>()
async function usedBy(hubby: string): Promise<number> {
	let n = used.get(hubby)
	if (n === undefined) used.set(hubby, n = await sizeOf(folderOf(hubby)))
	return n
}

export interface LocalFileEntry { path: string, size: number, modifiedAt: number }

async function list(dir: string, prefix: string, out: LocalFileEntry[]): Promise<void> {
	for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		if (entry.name.endsWith('.part')) continue
		const p = path.join(dir, entry.name)
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name
		if (entry.isDirectory()) await list(p, rel, out)
		else if (entry.isFile()) {
			const s = await stat(p).catch(() => null)
			if (s) out.push({ path: rel, size: s.size, modifiedAt: s.mtimeMs })
		}
	}
}

/** one write at a time per hubby (the quota followed as they go) */
const queues = new Map<string, Promise<unknown>>()
function serial<T>(hubby: string, work: () => Promise<T>): Promise<T> {
	const next = (queues.get(hubby) ?? Promise.resolve()).catch(() => {}).then(work)
	queues.set(hubby, next)
	return next
}

export function setupLocalFiles(): void {
	ipcMain.handle('lf:write', (_e, hubby: unknown, rel: unknown, data: unknown) => {
		const id = hubbyId(hubby)
		const file = resolve(id, rel)
		if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) throw new Error('invalid data')
		const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data
		if (bytes.byteLength > MAX_FILE) throw new Error(`too large: a file is at most ${MAX_FILE} bytes`)
		return serial(id, async () => {
			const before = (await stat(file).catch(() => null))?.size ?? 0
			const total = await usedBy(id)
			if (total - before + bytes.byteLength > QUOTA) throw new Error(`quota exceeded: ${QUOTA} bytes per hubby`)
			await mkdir(path.dirname(file), { recursive: true })
			// written aside, then put in place: a crash leaves the old file or the new one, never half of it
			const part = `${file}.part`
			await writeFile(part, bytes, { mode: 0o600 })
			await rename(part, file)
			used.set(id, total - before + bytes.byteLength)
			return null
		})
	})

	ipcMain.handle('lf:read', async (_e, hubby: unknown, rel: unknown) => {
		const file = resolve(hubbyId(hubby), rel)
		try { return new Uint8Array(await readFile(file)) }
		catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'EISDIR') return null; throw err }
	})

	ipcMain.handle('lf:remove', (_e, hubby: unknown, rel: unknown) => {
		const id = hubbyId(hubby)
		const target = resolve(id, rel)
		return serial(id, async () => {
			const gone = await sizeOf(target).then(n => n || (stat(target).then(s => s.isFile() ? s.size : 0, () => 0)))
			await rm(target, { recursive: true, force: true })
			used.set(id, Math.max(0, (await usedBy(id)) - gone))
			return null
		})
	})

	ipcMain.handle('lf:list', async (_e, hubby: unknown, rel: unknown) => {
		const id = hubbyId(hubby)
		const dir = resolve(id, rel, true)
		const out: LocalFileEntry[] = []
		await list(dir, typeof rel === 'string' ? rel : '', out)
		return out.sort((a, b) => a.path.localeCompare(b.path))
	})

	ipcMain.handle('lf:usage', async (_e, hubby: unknown) => ({ used: await usedBy(hubbyId(hubby)), quota: QUOTA }))
}
