import { useState, useSyncExternalStore } from 'react'
import { Button, Modal } from '@cxxi-lab/hubbyware-ui'
import { HUBBY_MANIFESTS } from '@core/hubby/registry'

/**
 * The key a hubby's own provider is connected with (`flow: "key"`, server docs/plan-net.md § 3 bis):
 * asked here, by the app, never by the hubby's frame (it never sees the key), then sent to the
 * server, which tries it and keeps it sealed. `submit` answers an error to show, or null once kept.
 */

interface Ask {
	hubby: string
	label: string
	help: string | null
	submit: (key: string) => Promise<string | null>
	resolve: (kept: boolean) => void
}

const queue: Ask[] = []
const listeners = new Set<() => void>()
const changed = () => listeners.forEach(l => l())
const current = () => queue[0] ?? null

/** Asks the user for their key (true: kept by the server). */
export function askConnectKey(hubby: string, label: string, help: string | null, submit: Ask['submit']): Promise<boolean> {
	return new Promise(resolve => {
		queue.push({ hubby, label, help, submit, resolve })
		changed()
	})
}

export function ConnectKey() {
	const ask = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, current)
	return ask ? <KeyDialog key={`${ask.hubby}/${ask.label}/${queue.length}`} ask={ask} /> : null
}

function KeyDialog({ ask }: { ask: Ask }) {
	const [key, setKey] = useState('')
	const [error, setError] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const hubbyLabel = HUBBY_MANIFESTS.find(m => m.id === ask.hubby)?.label ?? ask.hubby
	const finish = (kept: boolean) => {
		queue.shift()?.resolve(kept)
		changed()
	}
	const save = async () => {
		setBusy(true)
		setError(null)
		try {
			const refused = await ask.submit(key.trim())
			if (refused) setError(refused)
			else finish(true)
		}
		finally {
			setBusy(false)
		}
	}
	return (
		<Modal title={`Connect ${ask.label}`} size="sm" onClose={() => finish(false)}>
			<form className="flex flex-col gap-3 text-sm text-steel-200" onSubmit={e => { e.preventDefault(); if (key.trim()) void save() }}>
				<p className="m-0"><b className="text-white">{hubbyLabel}</b> uses your own {ask.label} key.</p>
				{ask.help && <a href={ask.help} target="_blank" rel="noreferrer" className="text-xs text-primary-300 break-all">Get one: {ask.help}</a>}
				<input
					autoFocus
					type="password"
					autoComplete="off"
					value={key}
					onChange={e => setKey(e.target.value)}
					placeholder="Your key"
					className="rounded-md border border-steel-600 bg-steel-900 px-3 py-2 text-white outline-none focus:border-primary-500"
				/>
				{error && <p className="m-0 text-xs text-red-300">{error}</p>}
				<p className="m-0 text-xs text-steel-400">Kept sealed on the server, for {hubbyLabel} only; {hubbyLabel} itself never sees it. Settings › Connections removes it.</p>
				<div className="flex justify-end gap-2">
					<Button label="Cancel" color="secondary" onClick={() => finish(false)} />
					<Button label="Connect" type="submit" isLoading={busy} isDisabled={!key.trim()} />
				</div>
			</form>
		</Modal>
	)
}
