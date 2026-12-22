/** The page of the prototype, with terminals. */
import { terminalsOf, watchesFor } from "./install.ts"
import { current, ops, type System } from "../combined/page.ts"
import type { ExitStatus } from "../combined/driver.ts"
import { W, WORKER_BASE } from "../combined/kernel/layout.ts"
import { ENV, type Place, runCases, type Verdict } from "./cases.ts"
import { addDevices } from "./devices.ts"
import { Screens } from "./screen.ts"
import type { SessionPlan } from "./session.ts"
import { PageWatches, WatchBatchKind } from "./page-watch.ts"
import { commands, frames, type KeyPlan, keys } from "./measures.ts"
import { PROMPT, Talk } from "./talk.ts"

const screensOf = new WeakMap<System, Screens>()
/** Settled when the names of the terminals are there. */
const named = new WeakMap<Screens, Promise<void>>()
let pageWatches: PageWatches | undefined
export function screens(): Screens {
  const system = current()
  let known = screensOf.get(system)
  if (known) return known
  system.files.lock.onDropped = system.kernel.mutex.onDropped
  pageWatches = new PageWatches(system.kernel, system.files, watchesFor(system.kernel, system.files))
  known = new Screens(terminalsOf(system.kernel))
  named.set(known, addDevices(system.files))
  screensOf.set(system, known)
  return known
}
export const place: Place = {
  async open(argv, env = ENV) {
    const all = screens()
    await named.get(all)
    const plan: SessionPlan = { argv, env, rows: 24, columns: 80 }
    const { terminal, pid } = await current().call<{ terminal: number; pid: number }>("openSession", [plan])
    const talk = new Talk()
    talk.screen = all.attach(terminal, talk.onOutput)
    return { talk, ended: current().call<ExitStatus>("endOf", [pid]), close: () => talk.screen.close() }
  },
  sh: async (script) => (await current().call<{ out: string }>("sh", [script])).out,
  watch: (path, options) => (screens(), pageWatches!).watch(path, options),
}
const idle: Talk[] = []
const heard = { events: 0, overflows: 0 }
Object.assign(ops, {
  /** Opens shells and leaves them at their prompts. Answers how many there are, and how many Wasm memories and Workers. */
  async shells(argv: readonly string[], count: number): Promise<{ shells: number; memories: number; workers: number }> {
    for (let i = 0; i < count; i++) {
      const { talk } = await place.open(argv)
      await talk.see(PROMPT)
      idle.push(talk)
    }
    const { kernel, remotes } = current()
    let memories = 0
    for (const number of remotes.keys()) memories += kernel.words[WORKER_BASE + number * W.WORDS + W.Memories]!
    return { shells: idle.length, memories, workers: remotes.size }
  },
  /** Milliseconds from a key to its echo, for one key at each of the shells that have waited. */
  async wake(): Promise<number[]> {
    const times: number[] = []
    for (const talk of idle) {
      const typed = performance.now()
      talk.type("x")
      await talk.see("x")
      times.push(performance.now() - typed)
    }
    return times
  },
  cases: (wanted: readonly string[] = []): Promise<Verdict[]> => runCases(place, wanted),
  keys: (plan: KeyPlan) => keys(place, plan),
  frames,
  commands: (argv: readonly string[], line: string, count: number) => commands(place, argv, line, count),
  script: (script: string) => place.sh(script),
  /** The page hears of all changes below `path` from here on. */
  async watch(path: string): Promise<void> {
    await place.watch(path, { recursive: true, onBatch: ({ kind, events }) => void (kind === WatchBatchKind.events ? (heard.events += events.length) : heard.overflows++) })
  },
  heard: () => heard,
  audits: async (): Promise<string[]> => (await current().audit()).concat(await current().call<string[]>("terminalAudit", [])),
})
