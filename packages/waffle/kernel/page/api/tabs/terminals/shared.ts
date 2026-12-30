/**
 * A terminal of this page that other tabs may show as well. This page reads it through `local`, and what it reads is kept for the
 * others. The terminal never waits for them.
 */
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { tell } from "../../../own/callbacks.ts"
import type { Size } from "../../../own/terminals.ts"
import type {
  SharedTerminal,
  SharedTerminalLocal,
  ShareTerminalOptions,
  TerminalCheckpointProvider,
} from "../../../types/tabs.ts"
import type { BootedTerminal } from "../../../types/terminals.ts"
import { checked } from "../../terminals/size.ts"
import { KeptOutput } from "./kept-output.ts"
import { Positions } from "./positions.ts"
import { Sizes } from "./sizes.ts"

const DRAIN_MS = 10_000
type Schedule = (expire: () => void, ms: number) => () => void
const after: Schedule = (expire, ms) => {
  const timer = setTimeout(expire, ms)
  return () => clearTimeout(timer)
}

/** So much of the last output is kept. */
const Kept = {
  USUAL_BYTES: 64 * 1024,
  MOST_BYTES: 16 * 1024 * 1024,
  /** At least, once another tab has shown the terminal. A page gets up to 256 KiB in one turn, and that tab may miss some turns. */
  WATCHED_BYTES: 1024 * 1024,
} as const

/** Another tab that shows the terminal. */
export interface Watcher {
  /** There is more output. */
  more(): void
  /** So many of the bytes that were typed there need no room any more. */
  typed(count: number): void
  /** The terminal has ended. */
  over(): void
  /** The final answer was never acknowledged. */
  expire(): void
}
/** What was typed in another tab and is not in the terminal yet. */
interface Keys {
  readonly who: Watcher
  bytes: Uint8Array
}
type Output = ReadableStreamDefaultController<Uint8Array>

export class Shared {
  readonly kept: KeptOutput
  readonly positions: Positions
  isOver = false
  readonly settled = Promise.withResolvers<void>()
  private stopTimer: (() => void) | undefined
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly watchers = new Set<Watcher>()
  /** Whose size counts. This page is `here`. */
  private readonly here = {}
  private readonly sizes: Sizes<object>
  /** In the order in which they came. */
  private keys: Keys[] = []
  /** The terminal has no room for keys. */
  private isFull = false
  private isReading = false
  /** This page reads no more. The others go on. */
  private isLeft = false

  constructor(
    readonly id: string,
    readonly title: string,
    private readonly terminal: BootedTerminal,
    keptBytes: number,
    public checkpoint: TerminalCheckpointProvider | undefined,
    private readonly schedule: Schedule,
  ) {
    this.reader = terminal.output.getReader()
    this.kept = new KeptOutput(keptBytes)
    this.positions = new Positions(this.kept)
    this.sizes = new Sizes<object>(this.here, (size) => this.apply(size))
  }

  // Output

  /** What this page has in place of the terminal. */
  local(): SharedTerminalLocal {
    const { terminal, sizes, here, positions } = this
    return {
      get onSize() {
        return positions.onSize
      },
      set onSize(listener) {
        positions.onSize = listener
      },
      output: new ReadableStream<Uint8Array>(
        { pull: (output) => this.pull(output), cancel: () => this.leaveToOthers() },
        // Nothing is taken from the terminal before this page wants it.
        { highWaterMark: 0 },
      ),
      get ready() {
        return terminal.ready
      },
      write: (bytes) => {
        const count = terminal.write(bytes)
        if (count > 0) sizes.typed(here)
        return count
      },
      reply: (bytes) => terminal.write(bytes),
      writable: () => terminal.writable(),
      resize: (cols, rows) => sizes.resize(here, checked(cols, rows)),
      close: () => {
        terminal.close()
        this.end()
      },
      closeAndDrain: () => terminal.closeAndDrain(),
    }
  }
  private apply(size: Size): void {
    if (this.isOver) return
    this.terminal.resize(size.cols, size.rows)
    const position = this.positions.resize(size)
    for (const watcher of this.watchers) watcher.more()
    if (this.positions.onSize) tell(this.positions.onSize, { ...position })
  }
  private async pull(output: Output): Promise<void> {
    const bytes = await this.read()
    if (this.isLeft) return this.drain()
    if (bytes) output.enqueue(bytes)
    else output.close()
  }
  private leaveToOthers(): void {
    this.isLeft = true
    if (!this.isReading) void this.drain()
  }
  private async drain(): Promise<void> {
    try {
      while (!this.isOver) await this.read()
    } catch {
      // The terminal has failed. This page doesn't want to hear of it any more, and the others know that it is over.
    }
  }
  /** The next output, or nothing after the last. */
  private async read(): Promise<Uint8Array | undefined> {
    this.isReading = true
    try {
      const { value } = await this.reader.read()
      if (!value) this.end()
      else if (!this.isOver) this.print(value)
      return value
    } catch (error) {
      this.end()
      throw error
    } finally {
      this.isReading = false
    }
  }
  private print(bytes: Uint8Array): void {
    this.kept.add(bytes)
    for (const watcher of this.watchers) watcher.more()
  }
  private end(): void {
    if (this.isOver) return
    this.isOver = true
    this.keys = []
    if (!this.watchers.size) return this.settle()
    this.stopTimer = this.schedule(() => {
      for (const watcher of this.watchers) watcher.expire()
    }, DRAIN_MS)
    for (const watcher of this.watchers) watcher.over()
  }
  /** A grant list can still hold the handle. Release its history and emulator here. */
  private settle(): void {
    this.stopTimer?.()
    this.stopTimer = undefined
    this.checkpoint = undefined
    this.positions.release()
    this.kept.release()
    this.settled.resolve()
  }

  // Other tabs

  watch(who: Watcher): void {
    this.kept.grow(Kept.WATCHED_BYTES)
    this.watchers.add(who)
  }
  /** It has closed the terminal, may not type any more, or is gone. What the terminal has not taken from it yet is dropped. */
  leave(who: Watcher): void {
    if (!this.watchers.delete(who)) return
    this.keys = this.keys.filter((keys) => keys.who !== who)
    this.sizes.leave(who)
    if (this.isOver && !this.watchers.size) this.settle()
  }
  resize(who: Watcher, size: Size): void {
    this.sizes.resize(who, size)
  }
  type(who: Watcher, bytes: Uint8Array): void {
    if (bytes.length === 0) return
    this.keys.push({ who, bytes })
    this.pour()
  }
  private pour(): void {
    for (let [keys] = this.keys; keys && !this.isFull; [keys] = this.keys) this.press(keys)
  }
  private press(keys: Keys): void {
    const count = this.taken(keys.bytes)
    if (count === undefined) return this.dropKeys()
    if (count === 0) return void this.waitForRoom()
    keys.bytes = keys.bytes.subarray(count)
    if (keys.bytes.length === 0) this.keys.shift()
    this.sizes.typed(keys.who)
    keys.who.typed(count)
  }
  /** Nothing when the terminal takes no keys any more. It may still have output. */
  private taken(bytes: Uint8Array): number | undefined {
    try {
      return this.terminal.write(bytes)
    } catch {
      return undefined
    }
  }
  private async waitForRoom(): Promise<void> {
    this.isFull = true
    const isOpen = await this.terminal.writable().then(
      () => true,
      () => false,
    )
    this.isFull = false
    if (isOpen) this.pour()
    else this.dropKeys()
  }
  /** Whoever waits for room must not wait for ever. */
  private dropKeys(): void {
    for (const { who, bytes } of this.keys.splice(0)) who.typed(bytes.length)
  }
}

/** What stands behind the objects that apps have. */
const all = new WeakMap<object, Shared>()
export const sharedBehind = (terminal: unknown): Shared | undefined =>
  typeof terminal === "object" && terminal !== null ? all.get(terminal) : undefined

let count = 0
export function shareTerminal(
  terminal: BootedTerminal,
  options: ShareTerminalOptions = {},
  { schedule = after }: { readonly schedule?: Schedule } = {},
): SharedTerminal {
  const { title = "", scrollbackBytes = Kept.USUAL_BYTES } = options
  if (
    !Number.isInteger(scrollbackBytes) ||
    scrollbackBytes < 1 ||
    scrollbackBytes > Kept.MOST_BYTES
  )
    throw new VfsErrnoError(
      Errno.EINVAL,
      `scrollbackBytes must be an integer between 1 and ${Kept.MOST_BYTES}`,
    )
  const shared = new Shared(
    `terminal-${++count}`,
    title,
    terminal,
    scrollbackBytes,
    options.checkpoint,
    schedule,
  )
  const handle = Object.freeze<SharedTerminal>({
    id: shared.id,
    title,
    local: shared.local(),
    settled: shared.settled.promise,
  })
  all.set(handle, shared)
  return handle
}
