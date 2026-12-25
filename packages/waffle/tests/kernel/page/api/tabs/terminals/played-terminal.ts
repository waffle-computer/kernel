/** Terminals that do only what a test says, and tabs that show them. */
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type {
  RemoteTerminal,
  SharedTerminal,
  ShareTerminalOptions,
} from "../../../../../../kernel/page/types/tabs.ts"
import type { BootedTerminal } from "../../../../../../kernel/page/types/terminals.ts"
import { type PlayedSite, type PlayedTab, until } from "../played-site.ts"

const [enc, dec] = [new TextEncoder(), new TextDecoder()]
export const bytesOf = (text: string): Uint8Array => enc.encode(text)
/** `ESC c` */
export const RESET = "\x1bc"
/** So many keys of another tab may be on their way. */
export const KEYS = 16 * 1024
const CLOSED = "Terminal is closed"

export class PlayedTerminal implements BootedTerminal {
  readonly ready
  readonly output: ReadableStream<Uint8Array>
  readonly sizes: string[] = []
  typed = ""
  /** So many keys have room. */
  room = Number.POSITIVE_INFINITY
  /** How often somebody has waited for room, and still waits. */
  waiting = 0
  /** How often somebody has asked for output. */
  reads = 0
  private readonly pieces: Uint8Array[] = []
  private failure: Error | undefined
  private isClosed = false
  private isDrained = false
  private wake = (): void => {}
  private hasRoom = Promise.withResolvers<void>()
  private readonly drained = Promise.withResolvers<void>()

  constructor(load: Promise<unknown> = Promise.resolve()) {
    this.ready = load.then(() => ({ slavePath: "/dev/pts/0", generation: 1 }))
    this.ready.catch(() => {})
    this.output = new ReadableStream<Uint8Array>(
      {
        pull: async (output) => {
          this.reads++
          await load
          const bytes = await this.next()
          if (bytes) output.enqueue(bytes)
          else output.close()
        },
      },
      { highWaterMark: 0 },
    )
  }
  private async next(): Promise<Uint8Array | undefined> {
    while (this.pieces.length === 0 && !this.isDrained && !this.failure)
      await new Promise<void>((resolve) => (this.wake = resolve))
    if (this.failure) throw this.failure
    return this.pieces.shift()
  }
  print(text: string): void {
    this.pieces.push(bytesOf(text))
    this.wake()
  }
  fail(error: Error): void {
    this.failure = error
    this.wake()
  }
  /** Its programs have printed all that they had. */
  drain(): void {
    this.drained.resolve()
  }
  open(room = Number.POSITIVE_INFINITY): void {
    this.room = room
    if (room === 0) return
    this.waiting = 0
    this.hasRoom.resolve()
    this.hasRoom = Promise.withResolvers()
  }

  write(bytes: Uint8Array): number {
    if (this.isClosed) throw new Error(CLOSED)
    const taken = bytes.subarray(0, Math.min(bytes.length, this.room))
    this.room -= taken.length
    this.typed += dec.decode(taken)
    return taken.length
  }
  async writable(): Promise<void> {
    if (this.isClosed) throw new Error(CLOSED)
    if (this.room > 0) return
    this.waiting++
    await this.hasRoom.promise
  }
  resize(cols: number, rows: number): void {
    this.sizes.push(`${cols}x${rows}`)
  }
  private takeNoKeys(): void {
    this.isClosed = true
    this.hasRoom.promise.catch(() => {})
    this.hasRoom.reject(new Error(CLOSED))
  }
  close(): void {
    this.takeNoKeys()
    this.isDrained = true
    this.wake()
  }
  async closeAndDrain(): Promise<void> {
    this.takeNoKeys()
    await this.drained.promise
    this.isDrained = true
    this.wake()
  }
}

/** Reads a terminal as fast as it can, unless a test says otherwise. */
export class Reader {
  readonly pieces: string[] = []
  end: "over" | Error | undefined
  private pause: Promise<void> | undefined
  private goOn = (): void => {}

  constructor(readonly output: ReadableStream<Uint8Array>) {
    void this.readAll()
  }
  private async readAll(): Promise<void> {
    try {
      const reader = this.output.getReader()
      for (;;) {
        await this.pause
        const { value, done } = await reader.read()
        if (done) break
        this.pieces.push(dec.decode(value))
      }
      this.end = "over"
    } catch (error) {
      this.end = error as Error
    }
  }
  /** After the piece that it waits for already. */
  stop(): void {
    this.pause = new Promise((resolve) => (this.goOn = resolve))
  }
  start(): void {
    this.pause = undefined
    this.goOn()
  }
  get text(): string {
    return this.pieces.join("")
  }
  /** How often its screen started anew. */
  get resets(): number {
    return this.pieces.filter((piece) => piece.startsWith(RESET)).length
  }
  /** What is on its screen. */
  get screen(): string {
    return this.text.split(RESET).at(-1)!
  }
  sees = (text: string): Promise<void> =>
    until(() => this.screen.endsWith(text), `the output ends with ${JSON.stringify(text)}`)
  /** The first thing that another tab gets. */
  isShown = (): Promise<void> => until(() => this.text.startsWith(RESET), "a screen")
  isOver = (): Promise<void> => until(() => this.end !== undefined, "the output ends")
}

export interface Bench {
  readonly a: PlayedTab
  readonly b: PlayedTab
  readonly terminal: PlayedTerminal
  readonly shared: SharedTerminal
}
export const only = (tab: PlayedTab): RemoteTerminal => {
  const { terminals = [] } = tab.presence.view ?? {}
  if (terminals.length !== 1) throw new Error(`${tab.name} has ${terminals.length} terminals`)
  return terminals[0]!
}
export const has = (tab: PlayedTab, count: number): Promise<void> =>
  until(
    () => (tab.presence.view?.terminals ?? []).length === count,
    `${tab.name} has ${count} terminals`,
  )
export const grant = (tab: PlayedTab, writable: boolean, ...terminals: readonly SharedTerminal[]) =>
  tab.presence.lease!.serve(() => ({
    terminals: terminals.map((terminal) => ({ terminal, writable })),
  }))
/** As an app does it: what was not taken comes again once there is room. */
export async function paste(remote: RemoteTerminal, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.length;) {
    at += remote.write(bytes.subarray(at))
    if (at < bytes.length) await remote.writable()
  }
}
/** A tab that follows a leader. */
export async function follower(site: PlayedSite, name: string, leader: PlayedTab) {
  const tab = site.open(name)
  await tab.follows(leader)
  return tab
}
/** Tab `a` leads, and `b` has its terminal. */
export async function twoTabs(
  site: PlayedSite,
  terminal = new PlayedTerminal(),
  options: ShareTerminalOptions = {},
): Promise<Bench> {
  const a = site.open("a")
  await a.leads()
  const shared = shareTerminal(terminal, options)
  grant(a, true, shared)
  const b = await follower(site, "b", a)
  await has(b, 1)
  return { a, b, terminal, shared }
}
