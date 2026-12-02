import type { NetHostApi, NetHostResponse } from '@platform'
import { netOf, type NetApi, type NetRate } from './declaration'

/**
 * A hubby's call to an external API (SDK `net.fetch`, server docs/plan-net.md), made by this
 * device: checked here against the hubby's hubby.json `net` (the API is declared, the address stays
 * under its base, its rate, its cache), then made by the host (platform.net), which only goes out
 * safely. Its errors are `<code>: <message>`, as every frame call's.
 */

export interface NetFetchInit {
	method?: string
	query?: Record<string, string | number | boolean>
	headers?: Record<string, string>
	/** text as is; anything else as JSON */
	body?: unknown
}

export interface NetFetchResult {
	status: number
	headers: Record<string, string>
	body: string
	/** from this device's cache */
	cached: boolean
}

const MAX_REDIRECTS = 3
const MAX_WAIT_MS = 10_000
const CREDENTIAL = /\{(secret|connection):[a-z0-9_-]+\}/i

const fail = (code: string, message: string): Error => new Error(`${code}: ${message}`)

// --- rate: per hubby and API, on this device (N5) ---

const windows = new Map<string, number[]>()
const queues = new Map<string, Promise<void>>()

/** Waits for a place within the API's rate (refused past MAX_WAIT_MS). */
function acquire(key: string, rate: NetRate): Promise<void> {
	const run = async () => {
		const now = Date.now()
		const recent = (windows.get(key) ?? []).filter(t => t > now - rate.perMs)
		if (recent.length >= rate.count) {
			const wait = recent[0] + rate.perMs - now
			if (wait > MAX_WAIT_MS) throw fail('rate_limited', `over its rate: retry in ${Math.ceil(wait / 1000)} s`)
			await new Promise(resolve => setTimeout(resolve, wait))
		}
		const later = Date.now()
		windows.set(key, [...recent.filter(t => t > later - rate.perMs), later])
	}
	const next = (queues.get(key) ?? Promise.resolve()).then(run, run)
	queues.set(key, next.catch(() => {}))
	return next
}

// --- address ---

function address(api: NetApi, path: unknown, query: NetFetchInit['query']): URL {
	if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('#') || /(^|\/)\.\.?(\/|$|\?)/.test(path) || /[\s\\]/.test(path)) {
		throw fail('invalid', 'a path under the API, like "/search/movie"')
	}
	const basePath = api.base.pathname.replace(/\/$/, '')
	const url = new URL(basePath + path, api.base.origin)
	if (url.origin !== api.base.origin || !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`) || basePath === '')) {
		throw fail('invalid', `${path} is not under ${api.base.href}`)
	}
	for (const [k, v] of Object.entries(query ?? {})) {
		if (['string', 'number', 'boolean'].includes(typeof v)) url.searchParams.set(k, String(v))
	}
	// the declared parameters win
	for (const [k, v] of Object.entries(api.query)) url.searchParams.set(k, v)
	return url
}

/** The credentials an API's declaration names, by kind. */
function credentialKinds(api: NetApi): Set<string> {
	const kinds = new Set<string>()
	for (const v of [...Object.values(api.headers), ...Object.values(api.query)]) {
		for (const m of v.matchAll(/\{(secret|connection):[a-z0-9_-]+\}/gi)) kinds.add(m[1].toLowerCase())
	}
	return kinds
}

/** A hubby's own header or parameter may not ask for a credential: only the declared ones are filled. */
function withoutCredentials(values: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(values).filter(([, v]) => !CREDENTIAL.test(v)))
}

// --- cache (N6) ---

function cacheable(api: NetApi, method: string, path: string): boolean {
	if (!api.cache) return false
	return method === 'GET' || api.idempotent.has(`${method} ${path.split('?')[0]}`)
}

function lifetime(api: NetApi, path: string, headers: Record<string, string>): number {
	const policy = api.cache!
	const rule = policy.rules.find(([prefix]) => path.startsWith(prefix))
	let ms = rule ? rule[1] : null
	if (ms === null) {
		const control = (headers['cache-control'] ?? '').toLowerCase()
		if (/no-store|private/.test(control)) ms = 0
		else {
			const age = /max-age=(\d+)/.exec(control)
			ms = age ? Number(age[1]) * 1000 : policy.defaultMs
		}
	}
	return Math.min(ms, policy.maxMs)
}

// --- the call ---

/** Whether the account allows the hubby this host (its `net:<host>` scope, asked if need be). */
export type NetAllow = (host: string) => Promise<boolean>

/** What the server's relay is sent (server /api/cap/net/{api}): the hubby's own part of the call. */
export interface NetRelayRequest {
	method: string
	path: string
	query: Record<string, string>
	headers: Record<string, string>
	body: string | null
}

/** The server's relay, as the hubby (its token): for an API carrying its publisher's secret (N4). */
export type NetRelay = (api: string, request: NetRelayRequest) => Promise<NetFetchResult>

/** The token of the hubby's connection at one of its own providers (C3): null when it has none. */
export type NetConnectionToken = (provider: string) => Promise<string | null>

/** The connections an API's declaration names (`{connection:<provider>}`). */
function connectionNames(api: NetApi): string[] {
	const names = new Set<string>()
	for (const v of [...Object.values(api.headers), ...Object.values(api.query)]) {
		for (const m of v.matchAll(/\{connection:([a-z0-9_-]+)\}/gi)) names.add(m[1])
	}
	return [...names]
}

const fillConnections = (value: string, tokens: Map<string, string>) =>
	value.replace(/\{connection:([a-z0-9_-]+)\}/gi, (_, name: string) => tokens.get(name) ?? '')

async function digest(text: string): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
	return Array.from(bytes.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('')
}

export async function netFetch(host: NetHostApi | null, hubby: string, apiName: unknown, path: unknown, init: unknown, allow: NetAllow, relay: NetRelay | null = null, connectionToken: NetConnectionToken | null = null): Promise<NetFetchResult> {
	const api = typeof apiName === 'string' ? netOf(hubby)?.apis.get(apiName) : undefined
	if (!api) throw fail('undeclared', `${String(apiName)} is not an API of the hubby's hubby.json "net"`)
	const kinds = credentialKinds(api)
	if (kinds.has('connection') && kinds.has('secret')) throw fail('invalid', `${api.name} takes its publisher's secret or the user's connection, not both`)
	// its publisher's key: only the server has it, the call goes through it (N4)
	const keyed = kinds.has('secret')
	if (keyed ? !relay : !host) throw fail('unavailable', 'external APIs are not reachable from this device')
	if (!await allow(api.base.hostname)) throw fail('scope_denied', `net:${api.base.hostname}`)
	const options = (init ?? {}) as NetFetchInit
	const method = (typeof options.method === 'string' ? options.method : 'GET').toUpperCase()
	const url = address(api, path, options.query)
	let headers: Record<string, string> = {}
	for (const [k, v] of Object.entries(options.headers ?? {})) {
		if (typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(k)) headers[k.toLowerCase()] = v
	}
	let body: string | null = null
	if (options.body !== undefined && options.body !== null) {
		if (typeof options.body === 'string') body = options.body
		else {
			body = JSON.stringify(options.body)
			headers['content-type'] ??= 'application/json'
		}
	}
	headers = withoutCredentials(headers)
	for (const [k, v] of [...url.searchParams]) if (CREDENTIAL.test(v) && !(k in api.query)) url.searchParams.delete(k)
	// the hubby's own part (what the server's relay is sent: it applies the declaration itself)
	const own = { ...headers }
	const ownQuery = Object.fromEntries([...url.searchParams].filter(([k]) => !(k in api.query)))
	// the declared headers win (the server puts a secret in, never this device)
	for (const [k, v] of Object.entries(api.headers)) headers[k.toLowerCase()] = v

	// the user's connection at its own provider: its token, put in by this device (C3)
	const tokens = new Map<string, string>()
	for (const name of connectionNames(api)) {
		const token = connectionToken ? await connectionToken(name) : null
		if (!token) throw fail('not_connected', `no ${name} account connected: connect one first (oauth.connect('${name}'))`)
		tokens.set(name, token)
	}

	const relative = url.pathname.slice(api.base.pathname.replace(/\/$/, '').length) || '/'
	const useCache = cacheable(api, method, relative) && host !== null
	// the placeholders in the key, never a token (a short hash of them keeps two accounts' answers apart)
	const who = tokens.size ? await digest([...tokens.values()].join('\n')) : ''
	const cacheKey = `${hubby}\n${api.name}\n${method}\n${url.href}\n${JSON.stringify(Object.entries(headers).sort())}\n${body ?? ''}\n${who}`
	if (tokens.size) {
		for (const k of Object.keys(headers)) headers[k] = fillConnections(headers[k], tokens)
		for (const [k, v] of [...url.searchParams]) if (v.includes('{connection:')) url.searchParams.set(k, fillConnections(v, tokens))
	}
	if (useCache) {
		const hit = await host!.cacheGet(cacheKey)
		if (hit) return { status: hit.status, headers: hit.headers, body: hit.body, cached: true }
	}

	if (keyed) {
		// the server applies the declaration again, and the API's rate (shared by every account)
		const result = await relay!(api.name, { method, path: relative, query: ownQuery, headers: own, body })
		if (useCache && result.status >= 200 && result.status < 300) {
			const ttl = lifetime(api, relative, result.headers)
			if (ttl > 0) await host!.cachePut(cacheKey, { status: result.status, headers: result.headers, body: result.body }, ttl)
		}
		return result
	}

	let current = url
	let verb = method
	let payload = body
	let response: NetHostResponse | null = null
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		if (api.rate) await acquire(`${hubby}\n${api.name}`, api.rate)
		const out = await host!.request({ url: current.href, method: verb, headers, body: payload })
		if (!out.ok) throw fail(out.code, out.message)
		response = out.response
		const location = response.headers.location
		if (![301, 302, 303, 307, 308].includes(response.status) || !location) break
		// followed within the API only
		const next = new URL(location, current)
		if (next.origin !== api.base.origin) break
		current = next
		if (response.status === 303 || ((response.status === 301 || response.status === 302) && verb === 'POST')) {
			verb = 'GET'
			payload = null
		}
	}
	const result = response!
	if (useCache && result.status >= 200 && result.status < 300) {
		const ttl = lifetime(api, relative, result.headers)
		if (ttl > 0) await host!.cachePut(cacheKey, { status: result.status, headers: result.headers, body: result.body }, ttl)
	}
	return { status: result.status, headers: result.headers, body: result.body, cached: false }
}

/** The path, in the hubby's frame, of a picture on an image host it declares (SDK `net.mediaUrl`). */
export async function netMediaUrl(host: NetHostApi | null, hubby: string, url: unknown, allow: NetAllow): Promise<string> {
	if (!host) throw fail('unavailable', 'external pictures are not reachable from this device')
	let parsed: URL
	try {
		parsed = new URL(String(url))
	}
	catch {
		throw fail('invalid', 'a picture\'s https address')
	}
	if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw fail('invalid', 'a picture\'s https address')
	if (!netOf(hubby)?.media.has(parsed.hostname)) throw fail('undeclared', `${parsed.hostname} is not an image host of the hubby's hubby.json "net"`)
	if (!await allow(parsed.hostname)) throw fail('scope_denied', `net:${parsed.hostname}`)
	const path = await host.mediaPath(hubby, parsed.href)
	if (!path) throw fail('invalid', 'a picture\'s https address')
	return path
}
