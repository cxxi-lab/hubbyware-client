import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { platform } from '@platform'
import { useVpnStatus } from '@shared/hooks/useVpnStatus'
import { Button } from '@cxxi-lab/hubbyware-ui'

/**
 * The VPN tunnel of a hubby going out through it (`supports: ['vpn']`; server
 * docs/plan-reseau-vpn.md): it runs only while the hubby is open, with the hubby's config. Entering
 * starts it, leaving stops it.
 *  - Desktop (the tunnel carries only the hubby's webviews, `vpnPerWebview`): the hubby opens at
 *    once; its webviews wait (useTunnelReady, the SDK), blocked meanwhile by the shell. A notice
 *    says when the tunnel isn't up.
 *  - Android (the tunnel carries the whole app while it runs): the hubby's pages wait for it.
 * Down later (lost, reconnecting), the pages stay, under the notice.
 */
/** the open pages and background work needing the tunnel; it stops when none is left */
let openGates = 0

function startFor(hubby: string): void {
	void platform.getVpnStatus().then(info => {
		if (info.hubby !== hubby || (info.status !== 'connected' && info.status !== 'starting')) void platform.startVpn(hubby)
	})
}

function release(): void {
	openGates--
	setTimeout(() => { if (openGates === 0) void platform.stopVpn() }, 0)
}

/**
 * The tunnel for a hubby's background work (its background web surfaces: client
 * docs/plan-discover-pipeline.md), held as an open page holds it: up once connected (rejects after
 * a minute); returns its release.
 */
export async function holdTunnel(hubby: string): Promise<() => void> {
	openGates++
	startFor(hubby)
	let released = false
	const done = () => { if (!released) { released = true; release() } }
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => { off(); reject(new Error('the VPN tunnel did not come up')) }, 60_000)
			const check = (info: { hubby?: string | null, status: string }) => {
				if (info.hubby === hubby && info.status === 'connected') { clearTimeout(timer); off(); resolve() }
			}
			const off = platform.onVpnStatusChange(check)
			void platform.getVpnStatus().then(check)
		})
	}
	catch (err) { done(); throw err }
	return done
}

export function TunnelGate({ hubby, active, children }: { hubby: string, active: boolean, children: ReactNode }) {
	const vpn = useVpnStatus()
	const navigate = useNavigate()
	const perWebview = platform.capabilities.vpnPerWebview === true
	const [ready, setReady] = useState(perWebview)

	// Open: the tunnel runs. Left, or the hubby gone while open (hidden again: Ctrl+Alt+Q, /hide;
	// uninstalled): it stops, once no page needs it any more (a moment later: a page remounting, as
	// React does in development, keeps it).
	useEffect(() => {
		if (!active) return
		openGates++
		startFor(hubby)
		return release
	}, [active, hubby])

	useEffect(() => {
		if (active && vpn.status === 'connected') setReady(true)
	}, [active, vpn.status])

	const down = active && vpn.status !== 'connected'
	const message = vpn.status === 'starting'
		? <span>Connecting to the VPN…</span>
		: (
			<>
				<span className="text-white">The VPN isn't connected</span>
				{vpn.error && <span className="max-w-md text-center text-xs text-red-300 break-words">{vpn.error}</span>}
				<div className="flex gap-2">
					<Button label="Retry" onClick={() => void platform.startVpn(hubby)} />
					<Button label="VPN settings" color="secondary" onClick={() => navigate(`/hubbies/${hubby}`)} />
				</div>
			</>
		)

	// desktop: a notice in a corner, the pages usable (only the webviews wait)
	const notice = down && (perWebview
		? (
			<div className="absolute bottom-3 right-3 z-20 max-w-sm flex flex-col items-center gap-2 p-3 rounded-md border border-steel-700 bg-steel-900/95 text-sm text-steel-300 shadow-lg">
				{message}
			</div>
		)
		: (
			<div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-steel-950/95 text-sm text-steel-300">
				{vpn.status === 'starting' && <div className="size-8 border-[3px] border-steel-800 border-t-primary-500 rounded-full animate-spin" />}
				{message}
			</div>
		))

	return (
		<>
			{ready && children}
			{notice}
		</>
	)
}
