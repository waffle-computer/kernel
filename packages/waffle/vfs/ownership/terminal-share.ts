/**
 * A leader page's terminal shared with views. `shareTerminal` adopts the terminal's one output
 * reader: the leader's own UI reads `local`, and every view gets a mirror (terminal-mirror.ts)
 * that never holds that reader up. It is also the one place the terminal's size is decided. See
 * docs/guides/runtime-views.md.
 */
import {
  validateTerminalDimension,
  type BootedTerminal,
  type BootedTerminalReady,
} from "../../core/terminal-handle.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SharedTerminal, SharedTerminalLocal } from "../public/types.js"

/** A shared terminal's default scrollback, which is also each view's output window. */
const DEFAULT_SCROLLBACK_BYTES = 64 * 1024
/** The largest scrollback a shared terminal keeps. */
const MAX_SCROLLBACK_BYTES = 16 * 1024 * 1024
/** Where a snapshot starts, once the scrollback has dropped bytes: just after a line feed. */
const LINE_FEED = 0x0a

export interface ShareTerminalOptions {
  /**
   * Bytes of recent output kept for a view that attaches or falls behind, and the most output a
   * view may hold unread. Defaults to 64 KiB.
   */
  readonly scrollbackBytes?: number
  /** A name viewers can show for the terminal. */
  readonly title?: string
}

/** A party whose terminal size can win: the leader's UI or one mirror. */
type Participant = object

export interface Size {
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

/** A view's copy of a shared terminal, as the share feeds it. It must never wait. */
export interface ShareMirror {
  output(chunk: Uint8Array): void
  acknowledge(bytes: number): void
}

interface PendingInput {
  readonly mirror: ShareMirror
  readonly bytes: Uint8Array
  offset: number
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
  readonly local: SharedTerminalLocal
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly ring: ScrollbackRing
  private readonly policy: SizePolicy
  private readonly mirrors = new Set<ShareMirror>()
  private readonly listeners = new Set<ShareListener>()
  /** The leader's own UI as a party of the size policy. */
  private readonly leader: Participant = {}
  /** Insertion order is the write order. A departing mirror takes its pending chunks with it. */
  private readonly input = new Set<PendingInput>()
  private waiting = false
  private reading = false
  private cancelled = false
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

  /** Feed `mirror` every chunk read from now on, until it leaves. */
  attach(mirror: ShareMirror): void {
    this.mirrors.add(mirror)
  }

  listen(listener: ShareListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  resize(party: Participant, size: Size): void {
    this.policy.resize(party, size)
  }

  leave(mirror: ShareMirror): void {
    this.mirrors.delete(mirror)
    const blocked = this.input.values().next().value?.mirror === mirror
    for (const pending of this.input) {
      if (pending.mirror === mirror) this.input.delete(pending)
    }
    this.policy.leave(mirror)
    if (blocked && this.input.size > 0) queueMicrotask(() => this.flushInput())
  }

  write(mirror: ShareMirror, bytes: Uint8Array): void {
    this.input.add({ mirror, bytes, offset: 0 })
    if (this.input.size === 1) this.flushInput()
  }

  private flushInput(): void {
    for (const pending of this.input) {
      if (!this.writeChunk(pending)) return
      this.input.delete(pending)
      pending.mirror.acknowledge(pending.bytes.length)
    }
  }

  /** Keep a partial chunk at the head until the PTY takes it or the mirror leaves. */
  private writeChunk(pending: PendingInput): boolean {
    const { mirror, bytes } = pending
    while (pending.offset < bytes.length && this.mirrors.has(mirror)) {
      const count = this.writeSome(bytes.subarray(pending.offset))
      if (count === undefined) break
      if (count === 0) {
        void this.waitForRoom()
        return false
      }
      if (pending.offset === 0 && this.mirrors.has(mirror)) this.policy.typed(mirror)
      pending.offset += count
    }
    return true
  }

  /** One PTY wait across all grants. On wake, consult only the current queue. */
  private async waitForRoom(): Promise<void> {
    if (this.waiting) return
    this.waiting = true
    try {
      await this.terminal.writable()
    } catch {
      // A closing terminal refuses input but can still have output to drain.
      for (const { mirror, bytes } of this.input) mirror.acknowledge(bytes.length)
      this.input.clear()
    }
    this.waiting = false
    this.flushInput()
  }

  /** Bytes the terminal took, or `undefined` once it refuses input: it is closing. */
  private writeSome(bytes: Uint8Array): number | undefined {
    try {
      return this.terminal.write(bytes)
    } catch {
      return undefined
    }
  }

  private async read(): Promise<Uint8Array | undefined> {
    const chunk = await this.reader.read()
    if (chunk.done) {
      this.end()
      return undefined
    }
    this.ring.append(chunk.value)
    for (const mirror of Array.from(this.mirrors)) mirror.output(chunk.value)
    return chunk.value
  }

  /** After cancellation the outstanding pull becomes the drain, still feeding the views. */
  private async pull(controller?: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    this.reading = true
    try {
      let chunk = await this.read()
      while (this.cancelled && chunk) chunk = await this.read()
      if (this.cancelled || !controller) return
      if (chunk) controller.enqueue(chunk)
      else controller.close()
    } catch (error) {
      this.end()
      if (!this.cancelled) throw error
    } finally {
      this.reading = false
    }
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    this.input.clear()
    for (const listener of Array.from(this.listeners)) listener.ended(this)
    this.listeners.clear()
  }

  private createLocal(): SharedTerminalLocal {
    const { terminal, leader } = this
    const output = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => this.pull(controller),
        cancel: () => {
          this.cancelled = true
          if (!this.reading) void this.pull()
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
        const count = terminal.write(bytes)
        if (count > 0) this.policy.typed(leader)
        return count
      },
      reply: (bytes) => terminal.write(bytes),
      writable: () => terminal.writable(),
      resize: (cols, rows) =>
        this.policy.resize(leader, {
          cols: validateTerminalDimension(cols, "cols"),
          rows: validateTerminalDimension(rows, "rows"),
        }),
      close: () => terminal.close(),
      closeAndDrain: () => terminal.closeAndDrain(),
    }
  }
}

function validScrollback(bytes: number | undefined): number {
  if (bytes === undefined) return DEFAULT_SCROLLBACK_BYTES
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
