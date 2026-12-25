import { app, ipcMain, powerMonitor, type WebContents } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { userPath, which } from './agents'

/**
 * A private conversation with Claude Code (SDK `ai.conversation`, scope app:conversation; server
 * docs/plan-hubby-prive.md): its unmodified binary and the user's own login, one process kept open
 * while the hubby is, fed on stdin — no tool, no other hubby, nothing of it written on the disk:
 *  - `--no-session-persistence`: no transcript kept;
 *  - `--disable-slash-commands`: a typed `/heapdump` would write the conversation in the home folder;
 *  - DISABLE_AUTO_COMPACT: the conversation is never summed up behind the user's back;
 *  - bwrap: its session's record and its socket are its own (the computer's other Claude sessions
 *    would list it, and could put a message in the conversation);
 *  - no core dump.
 * The arguments (the general instructions) can be read by the computer's other processes: what the
 * conversation says goes through stdin only. It ends when asked, when the page goes, when the
 * computer sleeps or its session is locked, and with the app.
 */

/** A picture given to it: its bytes, held in memory only. */
export interface ConversationImage { type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif', data: Uint8Array }

/** What is said: a text, or texts and pictures in their order. */
export type ConversationContent = string | Array<string | ConversationImage>

export interface ConversationRequest {
	/** general instructions: nothing personal (they are the process's arguments) */
	instructions: string
	/** the conversation so far, given with the first message */
	opening?: ConversationContent | null
}

export interface ConversationAnswer {
	content: string
	/** stopped by the user midway */
	stopped: boolean
	/** the conversation's size, as the model reads it, and the most it can */
	contextTokens: number | null
	contextWindow: number | null
}

/** what a frame may give: the whole conversation, never an endless one (4 M characters: over the model's window) */
const MAX_TEXT = 4_000_000
/** pictures in one message, or in the opening (over 20 in a request, the API takes smaller ones only) */
const MAX_IMAGES = 20
/** one picture (the API's limit is 5 MB in base64), all of a message's */
const MAX_IMAGE = 3_500_000
const MAX_IMAGES_BYTES = 20_000_000
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

type Block = { type: 'text', text: string } | { type: 'image', source: { type: 'base64', media_type: string, data: string } }

/** What a frame gave, checked, as the API's blocks (null: nothing in it). */
function blocksOf(content: unknown): Block[] | null {
	const parts = Array.isArray(content) ? content as unknown[] : [content]
	let text = 0
	let images = 0
	let bytes = 0
	const blocks = parts.map((part): Block => {
		if (typeof part === 'string') {
			text += part.length
			return { type: 'text', text: part }
		}
		const image = part as ConversationImage | null
		if (!image || !IMAGE_TYPES.includes(image.type) || !(image.data instanceof Uint8Array)) throw new Error('invalid content: texts and pictures (JPEG, PNG, WebP, GIF)')
		if (image.data.byteLength > MAX_IMAGE) throw new Error(`a picture is at most ${MAX_IMAGE} bytes`)
		images++
		bytes += image.data.byteLength
		return { type: 'image', source: { type: 'base64', media_type: image.type, data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString('base64') } }
	}).filter(b => b.type === 'image' || b.text.trim())
	if (text > MAX_TEXT || images > MAX_IMAGES || bytes > MAX_IMAGES_BYTES) throw new Error('too much at once')
	return blocks.length ? blocks : null
}

interface Turn { text: string, stopped: boolean, context: number | null, resolve: (a: ConversationAnswer) => void, reject: (e: Error) => void }

interface Usage { input_tokens?: number, cache_creation_input_tokens?: number, cache_read_input_tokens?: number, output_tokens?: number }

interface Line {
	type?: string
	subtype?: string
	is_error?: boolean
	result?: string
	event?: { type?: string, delta?: { type?: string, text?: string } }
	message?: { usage?: Usage }
	modelUsage?: Record<string, { contextWindow?: number }>
}

const MODEL = 'opus'
const BWRAP = '/usr/bin/bwrap'

class Conversation {
	private child: ChildProcess
	private turn: Turn | null = null
	private opening: Block[] | null
	private buffer = ''
	private stderr = ''
	private window: number | null = null
	private request = 0
	closed = false

	constructor(bin: string, PATH: string, instructions: string, opening: Block[] | null, private readonly emit: (event: string, data: string) => void, private readonly onEnd: () => void) {
		this.opening = opening
		const uid = process.getuid!()
		const cwd = join(app.getPath('userData'), 'agents', 'chat')
		mkdirSync(cwd, { recursive: true })
		// neither the app's own variables for a parent Claude session (a development run), nor its traffic besides the answers
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|MCP_)/.test(k)))
		this.child = spawn('/bin/sh', ['-c', 'ulimit -c 0; exec "$@"', 'sh',
			BWRAP, '--dev-bind', '/', '/', '--tmpfs', `/run/user/${uid}`, '--tmpfs', join(homedir(), '.claude', 'sessions'), '--die-with-parent', '--',
			bin, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
			'--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config', '--tools', '', '--setting-sources', '', '--permission-prompts', 'none',
			'--model', MODEL, '--system-prompt', instructions
		], { cwd, env: { ...env, PATH, DISABLE_AUTO_COMPACT: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
		this.child.stdout!.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk))
		this.child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-1000) })
		this.child.stdin!.on('error', () => { /* it ended: told by close */ })
		this.child.on('error', err => this.ended(err.message))
		// its own words kept out of the log: only told to the hubby
		this.child.on('close', code => this.ended(this.stderr.trim().split('\n').at(-1) || `Claude Code stopped (${code})`))
	}

	private write(message: unknown): void {
		this.child.stdin!.write(`${JSON.stringify(message)}\n`)
	}

	private read(chunk: string): void {
		this.buffer += chunk
		let nl
		while ((nl = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, nl)
			this.buffer = this.buffer.slice(nl + 1)
			let e: Line
			try { e = JSON.parse(line) as Line }
			catch { continue }
			this.line(e)
		}
	}

	private line(e: Line): void {
		const turn = this.turn
		if (!turn) return
		if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') {
			turn.text += e.event.delta.text ?? ''
			this.emit('delta', e.event.delta.text ?? '')
		}
		else if (e.type === 'assistant' && e.message?.usage) {
			const u = e.message.usage
			turn.context = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
		}
		else if (e.type === 'result') {
			this.turn = null
			this.window = Object.values(e.modelUsage ?? {})[0]?.contextWindow ?? this.window
			if (e.is_error && !turn.stopped) turn.reject(new Error(String(e.result || e.subtype || 'Claude Code failed').slice(0, 500)))
			else turn.resolve({ content: turn.text.trim() || (turn.stopped ? '' : String(e.result ?? '').trim()), stopped: turn.stopped, contextTokens: turn.context, contextWindow: this.window })
		}
	}

	send(blocks: Block[]): Promise<ConversationAnswer> {
		if (this.closed) return Promise.reject(new Error('this conversation is closed'))
		if (this.turn) return Promise.reject(new Error('an answer is still coming'))
		return new Promise((resolve, reject) => {
			this.turn = { text: '', stopped: false, context: null, resolve, reject }
			const content = [...this.opening ?? [], ...blocks]
			this.opening = null
			this.write({ type: 'user', message: { role: 'user', content } })
		})
	}

	stop(): void {
		if (!this.turn || this.closed) return
		this.turn.stopped = true
		this.write({ type: 'control_request', request_id: `stop-${++this.request}`, request: { subtype: 'interrupt' } })
	}

	private ended(reason: string): void {
		if (this.closed) return
		this.closed = true
		this.turn?.reject(new Error(reason))
		this.turn = null
		this.buffer = ''
		this.opening = null
		this.emit('closed', reason)
		this.onEnd()
	}

	close(reason: string): void {
		if (this.closed) return
		this.child.kill('SIGTERM')
		// bwrap gone, --die-with-parent ends Claude Code too; in case it lingers
		const child = this.child
		setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }, 2000).unref()
		this.ended(reason)
	}
}

const open = new Map<string, Conversation>()
const keyOf = (contents: WebContents, id: number) => `${contents.id}:${id}`
const watched = new WeakSet<WebContents>()

function closeAll(reason: string, contents?: WebContents): void {
	for (const [key, c] of [...open]) if (!contents || key.startsWith(`${contents.id}:`)) c.close(reason)
}

/** Whether this device can hold one: what is missing, null: nothing. */
async function missing(): Promise<string | null> {
	if (process.platform !== 'linux') return 'a private conversation runs on Linux only for now'
	if (!existsSync(BWRAP)) return 'bubblewrap is not installed (apt install bubblewrap)'
	if (!await which('claude')) return 'Claude Code is not installed (claude.com/claude-code)'
	return null
}

export function setupConversations(): void {
	ipcMain.handle('conversation:missing', () => missing())
	ipcMain.handle('conversation:open', async (e, id: unknown, request: unknown) => {
		const req = request as ConversationRequest | null
		if (typeof id !== 'number' || typeof req?.instructions !== 'string' || !req.instructions.trim() || req.instructions.length > 20_000) throw new Error('conversation.open({ instructions, opening })')
		const opening = req.opening == null ? null : blocksOf(req.opening)
		const lacks = await missing()
		if (lacks) throw new Error(lacks)
		const contents = e.sender
		const [bin, PATH] = [await which('claude'), await userPath()]
		if (contents.isDestroyed()) throw new Error('the page is gone')
		const key = keyOf(contents, id)
		if (open.has(key)) throw new Error('this conversation is already open')
		if (!watched.has(contents)) {
			watched.add(contents)
			{ const wid = contents.id; contents.once('destroyed', () => { for (const [k, c] of [...open]) if (k.startsWith(`${wid}:`)) c.close('the page is gone') }) }
			contents.on('render-process-gone', () => closeAll('the page is gone', contents))
			contents.on('did-start-navigation', d => { if (d.isMainFrame && !d.isSameDocument) closeAll('the page is gone', contents) })
		}
		open.set(key, new Conversation(bin!, PATH, req.instructions, opening, (event, data) => {
			if (!contents.isDestroyed()) contents.send('conversation:event', { id, event, data })
		}, () => open.delete(key)))
		return null
	})
	ipcMain.handle('conversation:send', (e, id: unknown, content: unknown) => {
		const blocks = blocksOf(content)
		if (typeof id !== 'number' || !blocks) throw new Error('conversation.send(content)')
		const conversation = open.get(keyOf(e.sender, id))
		if (!conversation) throw new Error('this conversation is closed')
		return conversation.send(blocks)
	})
	ipcMain.on('conversation:stop', (e, id: unknown) => { if (typeof id === 'number') open.get(keyOf(e.sender, id))?.stop() })
	ipcMain.on('conversation:close', (e, id: unknown) => { if (typeof id === 'number') open.get(keyOf(e.sender, id))?.close('closed') })
	powerMonitor.on('suspend', () => closeAll('the computer sleeps'))
	powerMonitor.on('lock-screen', () => closeAll('the session is locked'))
	app.on('will-quit', () => closeAll('the app quits'))
}
