import { app, ipcMain } from 'electron'
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { join } from 'node:path'

/**
 * The hubbies' calls to external APIs, made by this device (server docs/plan-net.md N1): the app
 * checks a hubby's call against its hubby.json `net` (its APIs, rate, cache) and asks here. This
 * side only knows how to go out safely:
 *  - https only, to a public address: the name is resolved here and refused if any address is
 *    private, loopback, link-local… (a hubby never reaches the user's network) — N8;
 *  - no cookies, no redirects followed (the app follows those within the hubby's APIs), bounded
 *    request and response, a timeout;
 *  - a disk cache the app fills and reads (N6), pictures included (N7): `net-cache/` in the
 *    profile, the least recently used dropped past CACHE_MAX;
 *  - pictures served to a hubby's frame at hubby://<id>/_net/media/<token> (its own origin: its
 *    CSP's img-src 'self'), each token signed for that hubby by the app's request (mediaPath).
 */

const TIMEOUT_MS = 15_000
const MAX_REQUEST = 1024 * 1024
const MAX_RESPONSE = 10 * 1024 * 1024
const CACHE_MAX = 256 * 1024 * 1024
const MEDIA_TTL_MS = 30 * 24 * 3600 * 1000
const FORBIDDEN_HEADERS = /^(host|cookie|cookie2|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*|sec-.*)$/i

const cacheDir = (): string => join(app.getPath('userData'), 'net-cache')

export interface NetRequest {
	url: string
	method?: string
	headers?: Record<string, string>
	body?: string | null
	/** the body as base64 rather than text (pictures) */
	binary?: boolean
}

export interface NetResponse {
	status: number
	headers: Record<string, string>
	body: string
	base64: boolean
}

export class NetError extends Error {
	constructor(readonly code: string, message: string) {
		super(message)
	}
}

// --- addresses ---

function v4Public(ip: string): boolean {
	const [a, b, c] = ip.split('.').map(Number)
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false
	if (a === 100 && b >= 64 && b <= 127) return false // CGNAT
	if (a === 169 && b === 254) return false
	if (a === 172 && b >= 16 && b <= 31) return false
	if (a === 192 && b === 168) return false
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
	if (a === 198 && (b === 18 || b === 19)) return false
	if (a === 198 && b === 51 && c === 100) return false
	if (a === 203 && b === 0 && c === 113) return false
	return true
}

/** Whether an address is one of the internet's (not this machine's, its network's, a reserved one). */
export function isPublicAddress(ip: string): boolean {
	const family = isIP(ip)
	if (family === 4) return v4Public(ip)
	if (family !== 6) return false
	const lower = ip.toLowerCase()
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
	if (mapped) return v4Public(mapped[1])
	if (lower === '::' || lower === '::1') return false
	const first = parseInt(lower.split(':')[0] || '0', 16)
	if ((first & 0xfe00) === 0xfc00) return false // unique local
	if ((first & 0xffc0) === 0xfe80) return false // link-local
	if ((first & 0xff00) === 0xff00) return false // multicast
	if (lower.startsWith('2001:db8') || lower.startsWith('64:ff9b') || lower.startsWith('2002:')) return false
	return true
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

/** dns.lookup, refusing a name that resolves to any address that isn't public. */
function guardedLookup(hostname: string, options: { all?: boolean }, callback: LookupCallback): void {
	dnsLookup(hostname, { all: true }, (err, addresses) => {
		if (err) return callback(err, '')
		if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) {
			return callback(Object.assign(new Error(`${hostname} is not a public address`), { code: 'net_private' }), '')
		}
		if (options.all) callback(null, addresses)
		else callback(null, addresses[0].address, addresses[0].family)
	})
}

// --- requests ---

export function netRequest(req: NetRequest): Promise<NetResponse> {
	let url: URL
	try {
		url = new URL(req.url)
	}
	catch {
		return Promise.reject(new NetError('invalid', 'invalid url'))
	}
	if (url.protocol !== 'https:' || url.username || url.password) return Promise.reject(new NetError('invalid', 'https only, without credentials in the url'))
	const host = url.hostname.replace(/^\[|\]$/g, '')
	if (isIP(host) && !isPublicAddress(host)) return Promise.reject(new NetError('net_private', `${host} is not a public address`))
	const method = (req.method ?? 'GET').toUpperCase()
	if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) return Promise.reject(new NetError('invalid', `method ${method} refused`))
	const body = req.body == null ? null : Buffer.from(req.body, 'utf8')
	if (body && body.length > MAX_REQUEST) return Promise.reject(new NetError('too_large', 'request body over 1 MB'))
	const headers: Record<string, string> = { 'user-agent': 'Hubbyware', 'accept-encoding': 'identity' }
	for (const [name, value] of Object.entries(req.headers ?? {})) {
		if (typeof value !== 'string' || FORBIDDEN_HEADERS.test(name) || /[\r\n]/.test(name + value)) continue
		headers[name.toLowerCase()] = value
	}
	if (body) headers['content-length'] = String(body.length)

	return new Promise((resolve, reject) => {
		const outgoing = httpsRequest(url, { method, headers, lookup: guardedLookup as never, timeout: TIMEOUT_MS }, res => {
			const chunks: Buffer[] = []
			let size = 0
			res.on('data', (chunk: Buffer) => {
				size += chunk.length
				if (size > MAX_RESPONSE) {
					res.destroy()
					reject(new NetError('too_large', 'response over 10 MB'))
					return
				}
				chunks.push(chunk)
			})
			res.on('end', () => {
				const out: Record<string, string> = {}
				for (const [name, value] of Object.entries(res.headers)) {
					if (value === undefined || /^set-cookie2?$/i.test(name)) continue
					out[name] = Array.isArray(value) ? value.join(', ') : value
				}
				const all = Buffer.concat(chunks)
				resolve({ status: res.statusCode ?? 0, headers: out, body: req.binary ? all.toString('base64') : all.toString('utf8'), base64: req.binary === true })
			})
			res.on('error', err => reject(new NetError('network', err.message)))
		})
		outgoing.on('timeout', () => outgoing.destroy(new NetError('timeout', 'no answer within 15 s')))
		outgoing.on('error', (err: NodeJS.ErrnoException) => {
			if (err instanceof NetError) reject(err)
			else reject(new NetError(err.code === 'net_private' ? 'net_private' : 'network', err.message))
		})
		if (body) outgoing.write(body)
		outgoing.end()
	})
}

// --- cache ---

interface CacheMeta {
	expires: number
	status: number
	headers: Record<string, string>
}

const file = (key: string, ext: 'meta' | 'body'): string => join(cacheDir(), `${createHash('sha256').update(key).digest('hex')}.${ext}`)

function cacheRead(key: string): { meta: CacheMeta, body: Buffer } | null {
	const metaFile = file(key, 'meta')
	if (!existsSync(metaFile)) return null
	try {
		const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as CacheMeta
		if (meta.expires < Date.now()) {
			drop(key)
			return null
		}
		const body = readFileSync(file(key, 'body'))
		const now = new Date()
		utimesSync(metaFile, now, now)
		return { meta, body }
	}
	catch {
		return null
	}
}

function drop(key: string): void {
	for (const ext of ['meta', 'body'] as const) {
		try {
			unlinkSync(file(key, ext))
		}
		catch { /* already gone */ }
	}
}

let writesSincePrune = 0

function cacheWrite(key: string, meta: CacheMeta, body: Buffer): void {
	mkdirSync(cacheDir(), { recursive: true })
	const bodyFile = file(key, 'body')
	writeFileSync(`${bodyFile}.tmp`, body)
	renameSync(`${bodyFile}.tmp`, bodyFile)
	const metaFile = file(key, 'meta')
	writeFileSync(`${metaFile}.tmp`, JSON.stringify(meta))
	renameSync(`${metaFile}.tmp`, metaFile)
	if (++writesSincePrune >= 50) prune()
}

/** Drops the least recently used entries past CACHE_MAX (and every expired one). */
function prune(): void {
	writesSincePrune = 0
	const dir = cacheDir()
	if (!existsSync(dir)) return
	const entries: Array<{ base: string, used: number, size: number, expired: boolean }> = []
	for (const name of readdirSync(dir)) {
		if (!name.endsWith('.meta')) continue
		const base = name.slice(0, -5)
		try {
			const metaStat = statSync(join(dir, name))
			const size = metaStat.size + (existsSync(join(dir, `${base}.body`)) ? statSync(join(dir, `${base}.body`)).size : 0)
			const meta = JSON.parse(readFileSync(join(dir, name), 'utf8')) as CacheMeta
			entries.push({ base, used: metaStat.mtimeMs, size, expired: meta.expires < Date.now() })
		}
		catch { /* half written: next time */ }
	}
	let total = entries.reduce((sum, e) => sum + e.size, 0)
	for (const e of entries.sort((a, b) => Number(b.expired) - Number(a.expired) || a.used - b.used)) {
		if (!e.expired && total <= CACHE_MAX) break
		for (const ext of ['meta', 'body']) {
			try {
				unlinkSync(join(dir, `${e.base}.${ext}`))
			}
			catch { /* gone */ }
		}
		total -= e.size
	}
}

// --- pictures for the frames ---

let mediaKey: Buffer | null = null

/** This profile's key for the pictures' tokens (made once, kept in the profile). */
function key(): Buffer {
	if (mediaKey) return mediaKey
	const path = join(app.getPath('userData'), 'net-media.key')
	try {
		if (existsSync(path)) mediaKey = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
	}
	catch { /* made again */ }
	if (!mediaKey || mediaKey.length !== 32) {
		mediaKey = randomBytes(32)
		writeFileSync(path, mediaKey.toString('base64'), { mode: 0o600 })
	}
	return mediaKey
}

const sign = (hubby: string, url: string): string => createHmac('sha256', key()).update(`${hubby}\n${url}`).digest('base64url').slice(0, 32)

/** The path, in a hubby's frame, of a picture the app allowed it (an image host it declares). */
export function mediaPath(hubby: string, url: string): string {
	return `/_net/media/${Buffer.from(url, 'utf8').toString('base64url')}.${sign(hubby, url)}`
}

const MEDIA_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, max-age=86400' }

/** Answers hubby://<hubby>/_net/media/<token>: the picture, from the cache or fetched now. */
export async function serveMedia(hubby: string, token: string): Promise<Response> {
	const dot = token.lastIndexOf('.')
	const url = dot > 0 ? Buffer.from(token.slice(0, dot), 'base64url').toString('utf8') : ''
	const given = Buffer.from(token.slice(dot + 1))
	const expected = Buffer.from(url ? sign(hubby, url) : '')
	if (!url || given.length !== expected.length || !timingSafeEqual(given, expected)) {
		return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } })
	}
	const cacheKey = `media\n${url}`
	const cached = cacheRead(cacheKey)
	if (cached) return new Response(new Uint8Array(cached.body), { headers: { ...MEDIA_HEADERS, 'Content-Type': cached.meta.headers['content-type'] ?? 'application/octet-stream' } })
	try {
		const res = await netRequest({ url, binary: true, headers: { accept: 'image/*' } })
		const type = res.headers['content-type'] ?? ''
		if (res.status < 200 || res.status >= 300 || !/^image\//i.test(type)) {
			return new Response('Not found', { status: res.status >= 400 ? res.status : 502, headers: { 'Access-Control-Allow-Origin': '*' } })
		}
		const body = Buffer.from(res.body, 'base64')
		cacheWrite(cacheKey, { expires: Date.now() + MEDIA_TTL_MS, status: 200, headers: { 'content-type': type } }, body)
		return new Response(new Uint8Array(body), { headers: { ...MEDIA_HEADERS, 'Content-Type': type } })
	}
	catch (err) {
		console.warn('[net] picture not fetched:', url, err instanceof Error ? err.message : err)
		return new Response('Bad gateway', { status: 502, headers: { 'Access-Control-Allow-Origin': '*' } })
	}
}

// --- the app's calls ---

const fail = (err: unknown): { ok: false, code: string, message: string } => err instanceof NetError
	? { ok: false, code: err.code, message: err.message }
	: { ok: false, code: 'network', message: err instanceof Error ? err.message : String(err) }

export function setupNet(): void {
	ipcMain.handle('net:request', async (_e, req: unknown) => {
		if (!req || typeof req !== 'object' || typeof (req as NetRequest).url !== 'string') return fail(new NetError('invalid', 'invalid request'))
		try {
			return { ok: true, response: await netRequest(req as NetRequest) }
		}
		catch (err) {
			return fail(err)
		}
	})
	ipcMain.handle('net:cache-get', (_e, cacheKey: unknown) => {
		if (typeof cacheKey !== 'string') return null
		const hit = cacheRead(`api\n${cacheKey}`)
		return hit ? { status: hit.meta.status, headers: hit.meta.headers, body: hit.body.toString('utf8'), expires: hit.meta.expires } : null
	})
	ipcMain.handle('net:cache-put', (_e, cacheKey: unknown, entry: unknown, ttlMs: unknown) => {
		const e = entry as { status?: unknown, headers?: unknown, body?: unknown } | null
		if (typeof cacheKey !== 'string' || !e || typeof e.status !== 'number' || typeof e.body !== 'string' || typeof ttlMs !== 'number' || ttlMs <= 0) return false
		cacheWrite(`api\n${cacheKey}`, { expires: Date.now() + ttlMs, status: e.status, headers: (e.headers ?? {}) as Record<string, string> }, Buffer.from(e.body, 'utf8'))
		return true
	})
	ipcMain.handle('net:media-path', (_e, hubby: unknown, url: unknown) => {
		if (typeof hubby !== 'string' || typeof url !== 'string' || !/^https:\/\//.test(url)) return null
		return mediaPath(hubby, url)
	})
}
