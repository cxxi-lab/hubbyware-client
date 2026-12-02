/**
 * A hubby's `net` in its hubby.json (server docs/plan-net.md N2): the external APIs it calls and
 * the hosts of the pictures it shows. Read here, checked strictly: a malformed API is left out (and
 * said in the console), never half applied.
 *
 * ```json
 * "net": {
 *   "apis": {
 *     "tmdb": {
 *       "base": "https://api.themoviedb.org/3",
 *       "headers": { "Authorization": "Bearer {connection:tmdb}" },
 *       "query": { "language": "fr-FR" },
 *       "rate": "30/s",
 *       "idempotent": ["POST /"],
 *       "cache": { "default": "1d", "max": "180d", "rules": { "/configuration": "30d" } }
 *     }
 *   },
 *   "media": ["image.tmdb.org"]
 * }
 * ```
 */

export interface NetRate {
	count: number
	perMs: number
}

export interface NetCachePolicy {
	defaultMs: number
	maxMs: number
	/** path prefixes and their duration, longest first */
	rules: Array<[string, number]>
}

export interface NetApi {
	name: string
	base: URL
	headers: Record<string, string>
	query: Record<string, string>
	rate: NetRate | null
	/** `METHOD /path` that only read (cached like a GET: GraphQL queries) */
	idempotent: Set<string>
	cache: NetCachePolicy | null
}

export interface NetDeclaration {
	apis: Map<string, NetApi>
	media: Set<string>
}

const NAME = /^[a-z][a-z0-9_-]{0,31}$/
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const HEADER = /^[A-Za-z0-9-]{1,64}$/
const UNITS: Record<string, number> = { s: 1000, m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 }

/** "30s", "10m", "6h", "180d" (0: never) */
export function parseDuration(value: unknown): number | null {
	if (value === 0 || value === '0') return 0
	const m = typeof value === 'string' ? /^(\d{1,6})(s|m|h|d)$/.exec(value) : null
	return m ? Number(m[1]) * UNITS[m[2]] : null
}

/** "30/s", "80/min", "1000/h" */
export function parseRate(value: unknown): NetRate | null {
	const m = typeof value === 'string' ? /^(\d{1,6})\/(s|min|h)$/.exec(value) : null
	return m && Number(m[1]) > 0 ? { count: Number(m[1]), perMs: UNITS[m[2]] } : null
}

function strings(value: unknown, what: string, check: (k: string, v: string) => boolean): Record<string, string> {
	if (value === undefined) return {}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} is an object`)
	const out: Record<string, string> = {}
	for (const [k, v] of Object.entries(value)) {
		if (typeof v !== 'string' || !check(k, v)) throw new Error(`${what}.${k} is invalid`)
		out[k] = v
	}
	return out
}

function api(name: string, raw: unknown): NetApi {
	if (!NAME.test(name)) throw new Error('its name is invalid')
	const r = raw as Record<string, unknown>
	if (!r || typeof r !== 'object') throw new Error('it is an object')
	let base: URL
	try {
		base = new URL(String(r.base))
	}
	catch {
		throw new Error('base is not an address')
	}
	if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !HOST.test(base.hostname)) {
		throw new Error('base is an https address by name, without query or credentials')
	}
	const headers = strings(r.headers, 'headers', (k, v) => HEADER.test(k) && !/[\r\n]/.test(v))
	const query = strings(r.query, 'query', k => k !== '')
	const rate = r.rate === undefined ? null : parseRate(r.rate)
	if (r.rate !== undefined && !rate) throw new Error('rate is like "80/min"')
	const idempotent = new Set<string>()
	if (r.idempotent !== undefined) {
		if (!Array.isArray(r.idempotent) || r.idempotent.some(e => typeof e !== 'string' || !/^(POST|PUT|PATCH) \/\S*$/.test(e))) throw new Error('idempotent is like ["POST /graphql"]')
		for (const e of r.idempotent as string[]) idempotent.add(e)
	}
	let cache: NetCachePolicy | null = null
	if (r.cache !== undefined) {
		const c = r.cache as Record<string, unknown>
		const defaultMs = parseDuration(c?.default ?? 0)
		const maxMs = parseDuration(c?.max ?? c?.default ?? 0)
		if (defaultMs === null || maxMs === null) throw new Error('cache durations are like "6h", "180d"')
		const rules: Array<[string, number]> = []
		for (const [prefix, d] of Object.entries(strings(c.rules, 'cache.rules', k => k.startsWith('/')))) {
			const ms = parseDuration(d)
			if (ms === null) throw new Error(`cache.rules.${prefix} is like "30d"`)
			rules.push([prefix, ms])
		}
		cache = { defaultMs, maxMs, rules: rules.sort((a, b) => b[0].length - a[0].length) }
	}
	return { name, base, headers, query, rate, idempotent, cache }
}

/** The declaration in a hubby.json's `net` (null: it declares none). */
export function parseNet(hubby: string, raw: unknown): NetDeclaration | null {
	if (raw === undefined || raw === null) return null
	const r = raw as { apis?: unknown, media?: unknown }
	const apis = new Map<string, NetApi>()
	if (r.apis && typeof r.apis === 'object') {
		for (const [name, entry] of Object.entries(r.apis)) {
			try {
				apis.set(name, api(name, entry))
			}
			catch (err) {
				console.warn(`[net] ${hubby}: its API ${name} is left out:`, err instanceof Error ? err.message : err)
			}
		}
	}
	const media = new Set<string>()
	for (const host of Array.isArray(r.media) ? r.media : []) {
		if (typeof host === 'string' && HOST.test(host)) media.add(host)
		else console.warn(`[net] ${hubby}: its image host ${String(host)} is left out`)
	}
	return { apis, media }
}

const declared = new Map<string, NetDeclaration>()

/** Takes a loaded (or installed) hubby's `net` into account. */
export function declareNet(hubby: string, raw: unknown): void {
	const net = parseNet(hubby, raw)
	if (net) declared.set(hubby, net)
	else declared.delete(hubby)
}

export const netOf = (hubby: string): NetDeclaration | null => declared.get(hubby) ?? null
