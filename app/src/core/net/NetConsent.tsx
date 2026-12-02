import { useSyncExternalStore } from 'react'
import { Button, Modal } from '@cxxi-lab/hubbyware-ui'
import { HUBBY_MANIFESTS } from '@core/hubby/registry'
import { grantScopes, loadScopes, type HubbyScopes } from '@core/hubbies/scopes'

/**
 * A hubby's `net:<host>` scopes (server docs/plan-net.md N3): the account allows each external
 * host it calls. Asked when it is added, with its other scopes (Hubbies); a host it asks later (a
 * version that calls one more, a scope never allowed) is asked here, the first time it calls it,
 * outside its frame. Declined: not asked again until the app starts again (its settings ›
 * Permissions allow it meanwhile). One question at a time.
 */

interface Ask { hubby: string, host: string, resolve: (ok: boolean) => void }

const queue: Ask[] = []
const listeners = new Set<() => void>()
const changed = () => listeners.forEach(l => l())
const current = () => queue[0] ?? null
const asking = new Map<string, Promise<boolean>>()
const declined = new Set<string>()

/**
 * Whether the hubby may call this host: allowed, or allowed now by the user (a host its hubby.json
 * names, never allowed). `scopes`: the account's, as the host reads them.
 */
export async function allowNetHost(hubby: string, host: string, scopes: () => Record<string, HubbyScopes> | null): Promise<boolean> {
	const scope = `net:${host}`
	if (!scopes()) await loadScopes()
	const entry = scopes()?.[hubby]
	if (entry?.granted.includes(scope)) return true
	// only a host it asks for (its hubby.json "net"), once per run
	if (!entry?.requested.some(r => r.scope === scope)) return false
	const key = `${hubby}\n${host}`
	if (declined.has(key)) return false
	let pending = asking.get(key)
	if (!pending) {
		pending = new Promise<boolean>(resolve => {
			queue.push({ hubby, host, resolve })
			changed()
		}).then(async ok => {
			if (!ok) {
				declined.add(key)
				return false
			}
			try {
				await grantScopes(hubby, [scope])
				return true
			}
			catch (err) {
				console.warn('[net] scope not saved', scope, err)
				return false
			}
		}).finally(() => asking.delete(key))
		asking.set(key, pending)
	}
	return pending
}

export function NetConsent() {
	const ask = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, current)
	if (!ask) return null
	const label = HUBBY_MANIFESTS.find(m => m.id === ask.hubby)?.label ?? ask.hubby
	const finish = (ok: boolean) => {
		queue.shift()?.resolve(ok)
		changed()
	}
	return (
		<Modal title="Allow an external service?" size="sm" onClose={() => finish(false)}>
			<div className="flex flex-col gap-3 text-sm text-steel-200">
				<p className="m-0"><b className="text-white">{label}</b> wants to talk to <b className="text-white break-all">{ask.host}</b> from this device.</p>
				<p className="m-0 text-xs text-steel-400">The calls go from your devices, with your address, to that host only. You can turn it off in its settings › Permissions.</p>
				<div className="flex justify-end gap-2">
					<Button label="Not now" color="secondary" onClick={() => finish(false)} />
					<Button label="Allow" onClick={() => finish(true)} />
				</div>
			</div>
		</Modal>
	)
}
