import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { NetCacheEntry, NetHostApi, NetHostRequest, NetHostResponse } from '../../platform/types'
import { declareNet, parseDuration, parseNet, parseRate } from './declaration'
import { netFetch, netMediaUrl, type NetRelayRequest } from './fetch'

function fakeHost(answer: (req: NetHostRequest) => Partial<NetHostResponse> = () => ({})) {
	const cache = new Map<string, NetCacheEntry>()
	const requests: NetHostRequest[] = []
	const host: NetHostApi = {
		request: async req => {
			requests.push(req)
			return { ok: true, response: { status: 200, headers: {}, body: '{}', base64: false, ...answer(req) } }
		},
		cacheGet: async key => cache.get(key) ?? null,
		cachePut: async (key, entry) => { cache.set(key, entry); return true },
		mediaPath: async (hubby, url) => `/_net/media/${hubby}:${url}`
	}
	return { host, requests }
}

const yes = async () => true
const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: Error) => err.message.startsWith(`${code}:`))

declareNet('watch', {
	apis: {
		tmdb: { base: 'https://api.themoviedb.org/3', headers: { 'X-Api': 'declared' }, query: { language: 'fr-FR' }, cache: { default: '1d', max: '180d', rules: { '/configuration': '30d' } } },
		anilist: { base: 'https://graphql.anilist.co', idempotent: ['POST /'], cache: { default: '6h' } },
		broken: { base: 'http://insecure.example.com' }
	},
	media: ['image.tmdb.org', 'not a host']
})

test('declaration: durations and rates', () => {
	assert.equal(parseDuration('6h'), 6 * 3_600_000)
	assert.equal(parseDuration('180d'), 180 * 86_400_000)
	assert.equal(parseDuration('soon'), null)
	assert.deepEqual(parseRate('80/min'), { count: 80, perMs: 60_000 })
	assert.equal(parseRate('0/s'), null)
})

test('declaration: a malformed API or image host is left out, the rest kept', () => {
	const net = parseNet('x', { apis: { ok: { base: 'https://a.example.com' }, bad: { base: 'https://10.0.0.1' }, worse: { base: 'https://a.example.com/?k=1' } }, media: ['img.example.com', 'localhost'] })
	assert.deepEqual([...net!.apis.keys()], ['ok'])
	assert.deepEqual([...net!.media], ['img.example.com'])
})

test('fetch: under the base, the declared query and headers winning', async () => {
	const { host, requests } = fakeHost()
	await netFetch(host, 'watch', 'tmdb', '/search/movie', { query: { query: 'Dune', language: 'en' }, headers: { 'x-api': 'mine', Accept: 'application/json' } }, yes)
	const url = new URL(requests[0].url)
	assert.equal(url.origin + url.pathname, 'https://api.themoviedb.org/3/search/movie')
	assert.equal(url.searchParams.get('query'), 'Dune')
	assert.equal(url.searchParams.get('language'), 'fr-FR')
	assert.equal(requests[0].headers?.['x-api'], 'declared')
	assert.equal(requests[0].headers?.accept, 'application/json')
})

test('fetch: refuses what is not under its API', async () => {
	const { host } = fakeHost()
	await rejects(netFetch(host, 'watch', 'tmdb', '/../4/list', {}, yes), 'invalid')
	await rejects(netFetch(host, 'watch', 'anilist', '//evil.example.com/x', {}, yes), 'invalid')
	await rejects(netFetch(host, 'watch', 'broken', '/x', {}, yes), 'undeclared')
	await rejects(netFetch(host, 'other', 'tmdb', '/x', {}, yes), 'undeclared')
	await rejects(netFetch(null, 'watch', 'tmdb', '/x', {}, yes), 'unavailable')
})

test('fetch: a GET kept in the cache and answered from there', async () => {
	const { host, requests } = fakeHost(() => ({ body: '{"n":1}' }))
	const first = await netFetch(host, 'watch', 'tmdb', '/movie/1', {}, yes)
	const second = await netFetch(host, 'watch', 'tmdb', '/movie/1', {}, yes)
	assert.equal(first.cached, false)
	assert.equal(second.cached, true)
	assert.equal(second.body, '{"n":1}')
	assert.equal(requests.length, 1)
})

test('fetch: a declared idempotent POST cached by its body, an error never', async () => {
	const { host, requests } = fakeHost(req => ({ status: req.body?.includes('fail') ? 500 : 200 }))
	for (const query of ['a', 'a', 'b', 'fail', 'fail']) await netFetch(host, 'watch', 'anilist', '/', { method: 'POST', body: { query } }, yes)
	assert.deepEqual(requests.map(r => r.body), ['{"query":"a"}', '{"query":"b"}', '{"query":"fail"}', '{"query":"fail"}'])
	assert.equal(requests[0].headers?.['content-type'], 'application/json')
})

test('fetch: a redirect followed within its API only', async () => {
	const { host, requests } = fakeHost(req => req.url.includes('/old') ? { status: 301, headers: { location: '/3/new' } } : req.url.includes('/away') ? { status: 302, headers: { location: 'https://elsewhere.example.com/' } } : {})
	await netFetch(host, 'watch', 'tmdb', '/old', { method: 'DELETE' }, yes)
	assert.deepEqual(requests.map(r => new URL(r.url).pathname), ['/3/old', '/3/new'])
	const away = await netFetch(host, 'watch', 'tmdb', '/away', { method: 'DELETE' }, yes)
	assert.equal(away.status, 302)
	assert.equal(requests.length, 3)
})

test('fetch: waits within its rate', async () => {
	declareNet('rated', { apis: { api: { base: 'https://api.example.com', rate: '2/s' } } })
	const { host, requests } = fakeHost()
	const start = Date.now()
	const calls = [1, 2, 3].map(n => netFetch(host, 'rated', 'api', `/${n}`, {}, yes))
	await new Promise(resolve => setTimeout(resolve, 50))
	assert.equal(requests.length, 2)
	await Promise.all(calls)
	assert.equal(requests.length, 3)
	assert.ok(Date.now() - start >= 950)
})

test('fetch: an API with the user\'s connection: its token put in by the device, never cached by it', async () => {
	declareNet('cred', { apis: { x: { base: 'https://api.example.com', headers: { Authorization: 'Bearer {connection:x}' }, cache: { default: '1h' } } } })
	const { host, requests } = fakeHost()
	// none connected: never sent
	await rejects(netFetch(host, 'cred', 'x', '/a', {}, yes), 'not_connected')
	await rejects(netFetch(host, 'cred', 'x', '/a', {}, yes, null, async () => null), 'not_connected')
	assert.equal(requests.length, 0)

	assert.equal((await netFetch(host, 'cred', 'x', '/a', {}, yes, null, async () => 'tok-A')).cached, false)
	assert.equal(requests[0].headers?.authorization, 'Bearer tok-A')
	assert.equal((await netFetch(host, 'cred', 'x', '/a', {}, yes, null, async () => 'tok-A')).cached, true)
	// another account's token: not its answer
	assert.equal((await netFetch(host, 'cred', 'x', '/a', {}, yes, null, async () => 'tok-B')).cached, false)
	assert.equal(requests[1].headers?.authorization, 'Bearer tok-B')
	// both kinds on one API: refused
	declareNet('both', { apis: { y: { base: 'https://api.example.com', headers: { A: '{secret:s}', B: '{connection:c}' } } } })
	await rejects(netFetch(host, 'both', 'y', '/a', {}, yes, async () => ({ status: 200, headers: {}, body: '', cached: false }), async () => 't'), 'invalid')
})

test('fetch: an API with its publisher\'s secret goes through the server, its own part only', async () => {
	declareNet('keyed', { apis: { k: { base: 'https://api.example.com/3', headers: { Authorization: 'Bearer {secret:k}' }, query: { lang: 'fr' }, cache: { default: '1h' } } } })
	const { host, requests } = fakeHost()
	const relayed: Array<[string, NetRelayRequest]> = []
	const relay = async (api: string, req: NetRelayRequest) => {
		relayed.push([api, req])
		return { status: 200, headers: {}, body: 'ok', cached: false }
	}
	const init = { query: { q: 'Dune', lang: 'en', steal: '{secret:k}' }, headers: { Accept: 'x', 'X-Ask': '{secret:k}' } }
	assert.equal((await netFetch(host, 'keyed', 'k', '/search', init, yes, relay)).body, 'ok')
	assert.equal(requests.length, 0)
	assert.deepEqual(relayed, [['k', { method: 'GET', path: '/search', query: { q: 'Dune' }, headers: { accept: 'x' }, body: null }]])
	// kept on the device too
	assert.equal((await netFetch(host, 'keyed', 'k', '/search', init, yes, relay)).cached, true)
	assert.equal(relayed.length, 1)
	// no relay (no account): unreachable
	await rejects(netFetch(host, 'keyed', 'k', '/search', {}, yes, null), 'unavailable')
})

test('mediaUrl: a frame path for a declared image host only', async () => {
	const { host } = fakeHost()
	assert.equal(await netMediaUrl(host, 'watch', 'https://image.tmdb.org/t/p/w342/a.jpg', yes), '/_net/media/watch:https://image.tmdb.org/t/p/w342/a.jpg')
	await rejects(netMediaUrl(host, 'watch', 'https://evil.example.com/a.jpg', yes), 'undeclared')
	await rejects(netMediaUrl(host, 'watch', 'http://image.tmdb.org/a.jpg', yes), 'invalid')
})

test('scopes: a host the account did not allow is never called', async () => {
	const { host, requests } = fakeHost()
	const asked: string[] = []
	const no = async (h: string) => { asked.push(h); return false }
	await rejects(netFetch(host, 'watch', 'tmdb', '/movie/1', {}, no), 'scope_denied')
	await rejects(netMediaUrl(host, 'watch', 'https://image.tmdb.org/t/p/w342/a.jpg', no), 'scope_denied')
	assert.deepEqual(asked, ['api.themoviedb.org', 'image.tmdb.org'])
	assert.equal(requests.length, 0)
})
