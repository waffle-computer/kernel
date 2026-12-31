/** The page of the prototype, with terminals. */
import { inTypeScript } from "../../packages/waffle/kernel/page/own/page-in-typescript.ts"
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { current, ops, type System } from "../combined/page.ts"
import type { ExitStatus, Result } from "../combined/driver.ts"
import { newStat, ROOT_INO } from "../../packages/waffle/kernel/tables/files.ts"
import { W, WORKER_BASE } from "../../packages/waffle/kernel/tables/layout.ts"
import { ownFacts } from "../../packages/waffle/tests/kernel/core/page-facts.ts"
import { fileChecks } from "./file-checks.ts"
import { type Place, runCases, type Verdict } from "./cases.ts"
import { AsRoot } from "../../packages/waffle/kernel/page/own/as-root.ts"
import { addNameFiles } from "../../packages/waffle/kernel/page/own/name-files.ts"
import { ENV } from "./env.ts"
import { gatewayThrough, type Held } from "./held.ts"
import { Outside } from "./outside.ts"
import { Screens } from "./screen.ts"
import type { SessionPlan } from "./session.ts"
import { PageWatches, WatchBatchKind } from "./page-watch.ts"
import { commands, frames, hold, type KeyPlan, keys, release } from "./measures.ts"
import { PROMPT, Talk } from "./talk.ts"
import { auditSystem } from "../../packages/waffle/tests/kernel/audit/kernel.ts"

const screensOf = new WeakMap<System, Screens>()
/** Settled when the files about names are there. */
const named = new WeakMap<Screens, Promise<void>>()
let pageWatches: PageWatches | undefined
export function screens(): Screens {
  const system = current()
  let known = screensOf.get(system)
  if (known) return known
  pageWatches = new PageWatches(
    system.kernel,
    system.files,
    system.watches,
    system.core?.watches,
  )
  known = new Screens(system.core?.terminals ?? addedTo(inTypeScript(system.kernel)).terminals)
  named.set(known, addNameFiles(new AsRoot(system.files)))
  screensOf.set(system, known)
  return known
}
async function told(files: System["files"], path: string, follow: boolean): Promise<string> {
  const into = newStat()
  const errno = await files.patient(() => {
    if (files.inRust) return files.inRust.sure(files.inRust.stat(path, follow, into))
    files.actFor(0, 0)
    return files.stat(ROOT_INO, path, follow, into)
  })
  return errno < 0 ? `errno ${-errno}` : ownFacts(into)
}
export const place: Place = {
  async open(argv, env = ENV, gateway = 0) {
    const all = screens()
    await named.get(all)
    const plan: SessionPlan = { argv, env, rows: 24, columns: 80, gateway }
    const { terminal, pid } = await current().call<{ terminal: number; pid: number }>(
      "openSession",
      [plan],
    )
    const talk = new Talk()
    talk.screen = all.attach(terminal, talk.onOutput)
    return {
      talk,
      ended: current().call<ExitStatus>("endOf", [pid]),
      close: () => talk.screen.close(),
    }
  },
  async sh(script) {
    await named.get(screens())
    const { out, err, status } = await current().call<Result>("sh", [script])
    if (status !== 0) throw new Error(`${script} exited with ${status}: ${err}`)
    return out
  },
  watch: (path, options) => (screens(), pageWatches!).watch(path, options),
  outside: () => Outside.start(current().kernel, { core: current().core }),
  async prepareLookups() {
    await place.sh("mkdir -p /tmp/asked/busy && echo data >/tmp/asked/file")
    const system = current()
    await system.call("makeLinks", [])
    return fileChecks(system.files, system.files.inRust !== undefined)
  },
  async facts(path, follow) {
    const system = current()
    const page = await told(system.files, path, follow)
    const expected = await system.call<string>("programFacts", [path, follow])
    return { page, expected }
  },
}
const idle: Talk[] = []
const heard = { events: 0, overflows: 0 }
const GUEST = "/usr/bin/outside"
const LONG_MS = 60_000
/** Runs the program for connections to other computers. */
async function through(
  held: Held,
  words: readonly string[],
): Promise<Awaited<ReturnType<Place["open"]>>> {
  const { worker } = held
  const gateway = await (worker === undefined
    ? gatewayThrough(current().kernel, held, current().core)
    : current().call<number>("holdOutside", [held], undefined, worker))
  return place.open([GUEST, ...words], ENV, gateway)
}
async function untilOver({
  talk,
  ended,
  close,
}: Awaited<ReturnType<typeof through>>): Promise<string> {
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, LONG_MS))])
  // What it printed last may still be on its way.
  await new Promise((resolve) => setTimeout(resolve, 300))
  close()
  return talk.text
}
let opened: Promise<unknown> = Promise.resolve()
Object.assign(ops, {
  /** Opens shells and leaves them at their prompts. Answers how many there are, and how many Wasm memories and Workers. */
  async shells(
    argv: readonly string[],
    count: number,
  ): Promise<{ shells: number; memories: number; workers: number }> {
    for (let i = 0; i < count; i++) {
      const { talk } = await place.open(argv)
      await talk.see(PROMPT)
      idle.push(talk)
    }
    const { kernel, remotes } = current()
    let memories = 0
    for (const number of remotes.keys())
      memories += kernel.words[WORKER_BASE + number * W.WORDS + W.Memories]!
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
  commands: (argv: readonly string[], line: string, count: number) =>
    commands(place, argv, line, count),
  script: (script: string) => place.sh(script),
  hold: (count: number, bytes: number) => hold(place, count, bytes),
  release,
  /** The page hears of all changes below `path` from here on. */
  async watch(path: string): Promise<void> {
    await place.watch(path, {
      recursive: true,
      onBatch: ({ kind, events }) =>
        void (kind === WatchBatchKind.events ? (heard.events += events.length) : heard.overflows++),
    })
  },
  heard: () => heard,
  through: async (held: Held, words: readonly string[]) => untilOver(await through(held, words)),
  /** What the program says after it is connected. */
  async until(held: Held, words: readonly string[]): Promise<string> {
    const program = through(held, words)
    opened = program.then(({ talk }) => talk.see("open\r\n"))
    await opened
    return (await untilOver(await program))
      .replace("open\r\n", "")
      .replace("outside: right\r\n", "")
  },
  sharedBytes: async () => current().memory.byteLength,
  isOpen: async () => void (await opened),
  /** The same, and then the Worker ends that holds the connection. */
  async lose(held: Held, words: readonly string[]): Promise<string> {
    const program = await through(held, words)
    await program.talk.see("open\r\n")
    await current().kill(held.worker!, false)
    return (await untilOver(program)).replace("open\r\n", "").replace("outside: right\r\n", "")
  },
  audits: async (): Promise<string[]> =>
    (await auditSystem(current())).concat(await current().call<string[]>("terminalAudit", [])),
})
