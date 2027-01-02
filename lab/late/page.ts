/** A page that brings files late, for the checks in browsers. */
import { auditStore } from "../../packages/waffle/tests/kernel/page-locks.ts"
import type { Result } from "../combined/driver.ts"
import { ownLedger, pageCore } from "../../packages/waffle/tests/kernel/hosts/page-core.ts"
import { whereabouts } from "../../packages/waffle/tests/kernel/who-waits.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { System, type SystemOptions } from "../combined/page.ts"
import { SystemImage } from "../../packages/waffle/kernel/late/system-image.ts"
import type { Pending } from "./pending.ts"
import { CASES, type Machine, runCase, Shelf } from "./cases.ts"
import { sourceOf } from "./source.ts"
import { ending } from "../../packages/waffle/tests/kernel/apps/one-file/programs.ts"
import { lateStorm } from "./storm.ts"
import { runVolumeCase, VOLUME_CASES } from "./volume-cases.ts"
import { auditSystem } from "../../packages/waffle/tests/kernel/audit/kernel.ts"

const LIMIT_MS = 15_000
const LATE = "/later"
let system: System | undefined
const shelf = new Shelf()

function machineOf(running: System): Machine {
  return {
    sh: (script) => running.call<Result>("sh", [script]),
    pend: (path, source, size, mode) => running.call("pend", [path, source, size, mode]),
    put: (path, bytes) => running.call("put", [path, bytes]),
    program: async (name) => new Uint8Array(await (await fetch(`/programs/${name}.wasm`)).arrayBuffer()),
    look: () => running.pending.look(),
    running: () => running.pending.running,
    mount: (path, options) => running.call("mount", [path, options]),
    unmount: (path) => running.call("unmount", [path]),
    audit: async () => (await auditSystem(running)).concat(await auditStore(running.files)),
  }
}
/** The shelf is asked once for each file. This tells it also of the others that wait for the same. */
function observeDownloads(pending: Pending): void {
  const look = pending.look.bind(pending)
  pending.look = () => {
    if (!shelf.lookAfterWrite) look()
  }
  const ask = pending.ask.bind(pending)
  pending.ask = (question) => {
    ask(question)
    if (question.source) shelf.noteWaiting()
  }
}
async function whereItHangs(running: System): Promise<string[]> {
  const told = await Promise.race([running.call<string>("describe", []), new Promise<string>((resolve) => setTimeout(() => resolve("the Worker does not answer"), 1000))])
  return [`hangs: ${told}`, whereabouts(running)]
}

/** The names of the cases that went wrong, and how. */
async function each(cases: readonly (readonly [name: string, run: () => Promise<string[]>])[]): Promise<object> {
  const bad: (readonly [string, readonly string[]])[] = []
  for (const [name, run] of cases) {
    const limit = new Promise<undefined>((resolve) => setTimeout(resolve, LIMIT_MS))
    const wrong = (await Promise.race([run(), limit])) ?? (await whereItHangs(system!))
    if (wrong.length > 0) bad.push([name, wrong])
    if (wrong.some((line) => line.startsWith("hangs"))) break
  }
  return { total: cases.length, bad }
}

const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot(options: SystemOptions = {}) {
    await system?.stop()
    system = await System.boot({ guests: GUEST_NAMES.concat("late"), supplier: shelf, counted: ownLedger().counted, ...pageCore, ...options })
    shelf.machine = machineOf(system)
    observeDownloads(system.pending)
    // A volume from before may have it already.
    for (const directory of [LATE, "/work"]) await system.call("giveDir", [directory])
    await system.call("awaitNames", [LATE])
  },
  async cases(word = "") {
    const chosen = CASES.filter(([name]) => name.includes(word))
    return each(chosen.map((one) => [one[0], () => runCase(shelf.machine, shelf, one)]))
  },
  volumes: async (word = "") => each(VOLUME_CASES.filter(([name]) => name.includes(word)).map((one) => [one[0], () => runVolumeCase(shelf.machine, one)])),
  numbers: async () => system!.diskNumbers(),
  audit: async () => (await auditSystem(system!)).concat(await auditStore(system!.files)),
  /** Writes a program that ends with `status`. The page vouches for one with a `receipt`. The test doesn't send the bytes, because for 4 MiB that can take longer than the whole case may. */
  ending: async (path: string, status: number, { size, receipt }: { size?: number; receipt?: boolean } = {}) => {
    const bytes = ending(status, size)
    if (receipt) new SystemImage(system!.image).vouched.add(await sourceOf(bytes), bytes.length)
    return system!.call("put", [path, bytes, 0o755])
  },
  storm: async (seconds: number) => lateStorm(system!, shelf, seconds),
}
Object.assign(globalThis, {
  lab: (op: string, ...args: unknown[]): Promise<unknown> => (ops[op] ? ops[op](...(args as never[])) : system!.call(op, args)),
})
