import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/**
 * No core dump of the app (Linux): a crash would write its memory on the disk, what a hubby keeps
 * encrypted in clear (server docs/plan-hubby-prive.md § 5 bis). The app's running processes: the
 * windows' ones are forked from those (Chromium's zygotes), the others started by the main one.
 */
export function noCoreDumps(): void {
	if (process.platform !== 'linux') return
	const parents = new Map<number, number>()
	for (const name of readdirSync('/proc')) {
		if (!/^\d+$/.test(name)) continue
		// pid (command) state ppid …: the command may hold anything, read from its closing bracket
		try { parents.set(Number(name), Number(readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1])) }
		catch { /* gone since */ }
	}
	const ours = [process.pid]
	for (let i = 0; i < ours.length; i++) for (const [pid, parent] of parents) if (parent === ours[i]) ours.push(pid)
	for (const pid of ours) {
		try { execFileSync('prlimit', [`--pid=${pid}`, '--core=0:0'], { stdio: 'ignore', timeout: 2000 }) }
		catch { if (pid === process.pid) console.warn('[app] core dumps left on: prlimit failed') }
	}
}
