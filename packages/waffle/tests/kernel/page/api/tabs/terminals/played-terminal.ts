/** Terminals that do only what a test says, and tabs that show them. */
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import type {
  RemoteTerminal,
  TerminalFrame,
  SharedTerminal,
  ShareTerminalOptions,
} from "../../../../../../kernel/page/types/tabs.ts"
import { type PlayedSite, type PlayedTab, until } from "../played-site.ts"

import { PlayedTerminal } from "./synthetic.ts"
export { PlayedTerminal, bytesOf, KEYS } from "./synthetic.ts"
const dec = new TextDecoder()
/** Reads a terminal as fast as it can, unless a test says otherwise. */
export class Reader {
  resets = 0
  private startPiece = 0
  readonly pieces: string[] = []
  end: "over" | Error | undefined
  private pause: Promise<void> | undefined
  private goOn = (): void => {}

  constructor(readonly output: ReadableStream<Uint8Array> | ReadableStream<TerminalFrame>) {
    void this.readAll()
  }
  private async readAll(): Promise<void> {
    try {
      const reader = this.output.getReader()
      for (;;) {
        await this.pause
        const { value, done } = await reader.read()
        if (done) break
        const bytes = value instanceof Uint8Array ? value : value.bytes
        if (!(value instanceof Uint8Array) && value.isCut) {
          this.resets++
          this.startPiece = this.pieces.length
        }
        if (bytes.length) this.pieces.push(dec.decode(bytes))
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
  /** What is on its screen. */
  get screen(): string {
    return this.pieces.slice(this.startPiece).join("")
  }
  sees = (text: string): Promise<void> =>
    until(() => this.screen.endsWith(text), `the output ends with ${JSON.stringify(text)}`)
  /** The first thing that another tab gets. */
  isShown = (): Promise<void> => until(() => this.resets > 0, "a screen")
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
