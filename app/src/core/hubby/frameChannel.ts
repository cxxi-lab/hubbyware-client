/**
 * A hubby's frames on this device, for their messages to each other (SDK hubbyChannel): its page,
 * its background frame, its headless API frames. Each HubbyHost joins with its frame's sender; a
 * message goes to every other frame of the same hubby (a frame's own BroadcastChannel doesn't
 * reach them: each frame is its own opaque origin).
 */
type Deliver = (data: unknown) => void

const frames = new Map<string, Set<Deliver>>()

/** A frame of `hubby` joins: it gets the others' messages; returns its leave. */
export function joinFrameChannel(hubby: string, deliver: Deliver): () => void {
	let set = frames.get(hubby)
	if (!set) frames.set(hubby, set = new Set())
	set.add(deliver)
	return () => {
		set.delete(deliver)
		if (set.size === 0) frames.delete(hubby)
	}
}

/** A frame's message, to its hubby's other frames. */
export function postFrameChannel(hubby: string, from: Deliver, data: unknown): void {
	frames.get(hubby)?.forEach(deliver => { if (deliver !== from) deliver(data) })
}
