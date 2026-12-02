import { registerPlugin } from '@capacitor/core'
import type { NetCacheEntry, NetHostApi, NetHostOutcome, NetHostRequest } from './types'

/** The hubbies' calls to external APIs on Android (NetPlugin.java, NetStore.java). */
interface NetPlugin {
	request(options: NetHostRequest): Promise<NetHostOutcome>
	cacheGet(options: { key: string }): Promise<{ entry?: NetCacheEntry }>
	cachePut(options: { key: string, entry: NetCacheEntry, ttlMs: number }): Promise<{ stored: boolean }>
	mediaPath(options: { hubby: string, url: string }): Promise<{ path: string | null }>
}

const Native = registerPlugin<NetPlugin>('Net')

export function createNet(): NetHostApi {
	return {
		request: request => Native.request(request),
		cacheGet: key => Native.cacheGet({ key }).then(r => r.entry ?? null),
		cachePut: (key, entry, ttlMs) => Native.cachePut({ key, entry, ttlMs }).then(r => r.stored),
		mediaPath: (hubby, url) => Native.mediaPath({ hubby, url }).then(r => r.path)
	}
}
