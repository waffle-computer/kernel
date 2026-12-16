/**
 * A leader page's terminal shared with views. `shareTerminal` adopts the terminal's one output
 * reader: the leader's own UI reads `local`, and every view gets a mirror that never holds that
 * reader up. It is also the one place the terminal's size is decided. See
 * docs/guides/runtime-views.md.
 */
import type { BootedTerminal, BootedTerminalReady } from "../../core/terminal-handle.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SharedTerminal } from "../public/types.js"
import {
  LINE_FEED,
  MIRROR_INPUT_BYTES,
  MIRROR_WINDOW_BYTES,
  ViewMessageKind,
  type LeaderMessage,
  type TerminalInfo,
} from "./view-protocol.js"

/** The largest scrollback a shared terminal keeps. */
const MAX_SCROLLBACK_BYTES = 16 * 1024 * 1024

export interface ShareTerminalOptions {
  /**
   * Bytes of recent output kept for a view that attaches or falls behind, and the most output a
   * view may hold unread. Defaults to 64 KiB.
   */
  readonly scrollbackBytes?: number
  /** A name viewers can show for the terminal. */
  readonly title?: string
}

/** What a mirror needs from the view it belongs to. */
export interface MirrorViewer {
  send(message: LeaderMessage): void
  /** End the whole view: the viewer broke the protocol. */
  refuse(message: string): void
}

/** A party whose terminal size can win: the leader's UI or one mirror. */
type Participant = object

interface Size {
  readonly cols: number
  readonly rows: number
}

/**
 * The tmux size policy. The leader's UI starts as the active party. A view's size is recorded
 * but applies only once that view types; after that the party that typed last wins. When the
 * active party leaves, the one that typed before it wins again.
 */
export class SizePolicy {
  private readonly sizes = new Map<Participant, Size>()
  /** Parties that have typed, latest first. The leader's UI is always among them. */
  private readonly order: Participant[]
  private applied: Size | undefined

  constructor(
    private readonly local: Participant,
    private readonly apply: (size: Size) => void,
  ) {
    this.order = [local]
  }

  resize(party: Participant, size: Size): void {
    this.sizes.set(party, size)
    if (this.order[0] === party) this.applyActive()
  }

  typed(party: Participant): void {
    if (this.order[0] === party) return
    const at = this.order.indexOf(party)
    if (at >= 0) this.order.splice(at, 1)
    this.order.unshift(party)
    this.applyActive()
  }

  leave(party: Participant): void {
    if (party === this.local) return
    this.sizes.delete(party)
    const at = this.order.indexOf(party)
    if (at < 0) return
    this.order.splice(at, 1)
    if (at === 0) this.applyActive()
  }

  private applyActive(): void {
    const size = this.sizes.get(this.order[0] ?? this.local)
    if (!size) return
    const { applied } = this
    if (applied && applied.cols === size.cols && applied.rows === size.rows) return
    this.applied = size
    this.apply(size)
  }
}

/** The last `capacity` bytes of output, and whether older bytes were dropped. */
export class ScrollbackRing {
  private readonly bytes: Uint8Array
  private start = 0
  private length = 0
  private dropped = false

  constructor(readonly capacity: number) {
    this.bytes = new Uint8Array(capacity)
  }

  append(chunk: Uint8Array): void {
    const { capacity } = this
    const kept = chunk.length > capacity ? chunk.subarray(chunk.length - capacity) : chunk
    if (kept.length < chunk.length) this.dropped = true
    const overflow = this.length + kept.length - capacity
    if (overflow > 0) {
      this.start = (this.start + overflow) % capacity
      this.length -= overflow
      this.dropped = true
    }
    const end = (this.start + this.length) % capacity
    const first = Math.min(kept.length, capacity - end)
    this.bytes.set(kept.subarray(0, first), end)
    this.bytes.set(kept.subarray(first), 0)
    this.length += kept.length
  }

  /**
   * The output a view replays. Once older bytes were dropped, it starts after the first line feed
   * kept, so it never begins inside a character or an escape sequence.
   */
  snapshot(): Uint8Array {
    const linear = new Uint8Array(this.length)
    const first = Math.min(this.length, this.capacity - this.start)
    linear.set(this.bytes.subarray(this.start, this.start + first))
    linear.set(this.bytes.subarray(0, this.length - first), first)
    if (!this.dropped) return linear
    const feed = linear.indexOf(LINE_FEED)
    return feed < 0 ? new Uint8Array(0) : linear.subarray(feed + 1)
  }
}

/**
 * One view's copy of one shared terminal. Output spends the view's window and the view returns
 * it as it reads. Output that does not fit marks the view behind, and it gets none until it has
 * read everything it was sent; then it gets one `reset` with the scrollback. Nothing here waits,
 * so the terminal's reader never waits on a view.
 */
export class TerminalMirror {
  /** Bytes sent and not yet returned. */
  private outstanding = 0
  private behind = false
  /** Input received and not yet acknowledged. */
  private unacknowledged = 0
  private closed = false

  constructor(
    private readonly share: TerminalShare,
    private readonly viewer: MirrorViewer,
    readonly writable: boolean,
  ) {}

  get id(): string {
    return this.share.id
  }

  get info(): TerminalInfo {
    return { id: this.share.id, title: this.share.title, writable: this.writable }
  }

  /** Replace the view's screen with the scrollback. */
  reset(): void {
    if (this.closed) return
    const snapshot = this.share.snapshot()
    this.outstanding += snapshot.length
    this.viewer.send({ kind: ViewMessageKind.Reset, term: this.id, snapshot })
  }

  output(chunk: Uint8Array): void {
    if (this.closed || this.behind) return
    if (this.outstanding + chunk.length > this.share.window) {
      this.behind = true
      return
    }
    this.outstanding += chunk.length
    this.viewer.send({ kind: ViewMessageKind.Output, term: this.id, bytes: chunk })
  }

  credit(bytes: number): void {
    if (bytes > this.outstanding) {
      this.viewer.refuse("A view returned more output credit than it was sent")
      return
    }
    this.outstanding -= bytes
    if (!this.behind || this.outstanding > 0) return
    this.behind = false
    this.reset()
  }

  input(bytes: Uint8Array): void {
    if (!this.writable) {
      this.viewer.refuse("A view typed into a terminal it may only watch")
      return
    }
    if (this.unacknowledged + bytes.length > MIRROR_INPUT_BYTES) {
      this.viewer.refuse("A view sent more input than its window")
      return
    }
    this.unacknowledged += bytes.length
    this.share.typed(this)
    void this.share.write(bytes).then((written) => this.acknowledge(written))
  }

  resize(size: Size): void {
    if (!this.closed) this.share.resize(this, size)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.share.leave(this)
  }

  private acknowledge(bytes: number): void {
    this.unacknowledged -= bytes
    if (!this.closed) this.viewer.send({ kind: ViewMessageKind.InputAck, term: this.id, bytes })
  }
}

/** Ends of a shared terminal: an attached view hears when the terminal ends. */
export interface ShareListener {
  ended(share: TerminalShare): void
}

const shares = new WeakMap<SharedTerminal, TerminalShare>()

/** The share behind a `SharedTerminal` this module created. */
export function terminalShareOf(terminal: unknown): TerminalShare | undefined {
  return typeof terminal === "object" && terminal !== null
    ? shares.get(terminal as SharedTerminal)
    : undefined
}

/**
 * One shared terminal: its output reader, scrollback, size policy and input queue. The leader's
 * `local` stream pulls each chunk; every mirror gets it at once without waiting. If the leader
 * cancels `local.output`, the reader keeps going for the views.
 */
export class TerminalShare {
  readonly local: BootedTerminal
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly ring: ScrollbackRing
  private readonly policy: SizePolicy
  private readonly mirrors = new Set<TerminalMirror>()
  private readonly listeners = new Set<ShareListener>()
  /** The leader's own UI as a party of the size policy. */
  private readonly leader: Participant = {}
  private input: Promise<unknown> = Promise.resolve()
  private reading: Promise<Uint8Array | undefined> | undefined
  private ended = false

  constructor(
    readonly id: string,
    readonly title: string,
    private readonly terminal: BootedTerminal,
    scrollbackBytes: number,
  ) {
    this.reader = terminal.output.getReader()
    this.ring = new ScrollbackRing(scrollbackBytes)
    this.policy = new SizePolicy(this.leader, ({ cols, rows }) => terminal.resize(cols, rows))
    this.local = this.createLocal()
  }

  /** The most output a view may hold unread: one scrollback. */
  get window(): number {
    return this.ring.capacity
  }

  get done(): boolean {
    return this.ended
  }

  snapshot(): Uint8Array {
    return this.ring.snapshot()
  }

  /** A new view of this terminal. It gets nothing until `reset()`. */
  mirror(viewer: MirrorViewer, writable: boolean): TerminalMirror {
    const mirror = new TerminalMirror(this, viewer, writable)
    this.mirrors.add(mirror)
    return mirror
  }

  listen(listener: ShareListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  typed(party: Participant): void {
    this.policy.typed(party)
  }

  resize(party: Participant, size: Size): void {
    this.policy.resize(party, size)
  }

  leave(mirror: TerminalMirror): void {
    this.mirrors.delete(mirror)
    this.policy.leave(mirror)
  }

  /**
   * Write a view's input, in arrival order with other views' input, waiting while the terminal
   * is full. Answers the bytes it handled: all of them, unless the terminal closed first.
   */
  write(bytes: Uint8Array): Promise<number> {
    const written = this.input.then(() => this.writeAll(bytes))
    this.input = written
    return written
  }

  private async writeAll(bytes: Uint8Array): Promise<number> {
    let offset = 0
    while (offset < bytes.length && !this.ended) {
      const count = this.terminal.write(bytes.subarray(offset))
      offset += count
      if (count > 0) continue
      const open = await this.terminal.writable().then(
        () => true,
        () => false,
      )
      if (!open) break
    }
    return bytes.length
  }

  /** Read the next chunk, record it and hand it to every view, or settle once output ends. */
  private next(): Promise<Uint8Array | undefined> {
    this.reading ??= this.read().finally(() => {
      this.reading = undefined
    })
    return this.reading
  }

  private async read(): Promise<Uint8Array | undefined> {
    if (this.ended) return undefined
    let chunk: Awaited<ReturnType<typeof this.reader.read>>
    try {
      chunk = await this.reader.read()
    } catch {
      chunk = { done: true, value: undefined }
    }
    if (chunk.done) {
      this.end()
      return undefined
    }
    this.ring.append(chunk.value)
    for (const mirror of Array.from(this.mirrors)) mirror.output(chunk.value)
    return chunk.value
  }

  /** The leader no longer reads `local.output`: keep reading for the views. */
  private async readFreely(): Promise<void> {
    let chunk = await this.next()
    while (chunk) chunk = await this.next()
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    this.reader.releaseLock()
    for (const listener of Array.from(this.listeners)) listener.ended(this)
    this.listeners.clear()
  }

  private createLocal(): BootedTerminal {
    const { terminal, leader } = this
    const output = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          const chunk = await this.next()
          if (chunk) controller.enqueue(chunk)
          else controller.close()
        },
        cancel: () => {
          void this.readFreely()
        },
      },
      { highWaterMark: 0 },
    )
    return {
      output,
      get ready(): Promise<BootedTerminalReady> {
        return terminal.ready
      },
      write: (bytes) => {
        this.policy.typed(leader)
        return terminal.write(bytes)
      },
      writable: () => terminal.writable(),
      resize: (cols, rows) => this.policy.resize(leader, { cols, rows }),
      close: () => terminal.close(),
      closeAndDrain: () => terminal.closeAndDrain(),
    }
  }
}

function validScrollback(bytes: number | undefined): number {
  if (bytes === undefined) return MIRROR_WINDOW_BYTES
  if (Number.isInteger(bytes) && bytes >= 1 && bytes <= MAX_SCROLLBACK_BYTES) return bytes
  throw new VfsErrnoError(
    Errno.EINVAL,
    `scrollbackBytes must be an integer between 1 and ${MAX_SCROLLBACK_BYTES}`,
  )
}

let nextTerminal = 0

/**
 * Share `terminal` with views of this page's runtime. The share takes the terminal's output
 * reader, so attach the leader's UI to the returned `local` from then on. It is the only place
 * the terminal is resized: attaching a view never resizes it, and the party that typed last
 * decides its size.
 */
export function shareTerminal(
  terminal: BootedTerminal,
  options: ShareTerminalOptions = {},
): SharedTerminal {
  const scrollback = validScrollback(options.scrollbackBytes)
  const id = `terminal-${++nextTerminal}`
  const title = options.title ?? ""
  const share = new TerminalShare(id, title, terminal, scrollback)
  const shared: SharedTerminal = Object.freeze({ id, title, local: share.local })
  shares.set(shared, share)
  return shared
}
