/** The page of the prototype, where a test can take helpers and Workers away. */
import { current, ops } from "../combined/page.ts"
import type { Result } from "../combined/driver.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import "../terminals/page.ts"
import { type Case, chosen, Helper, LATER, type LatePlace, type Page, PROGRAM_MODE, type Verdict } from "./cases.ts"
import { Later } from "./later.ts"
import { outsider } from "./outsider.ts"
import { Word } from "./silence-words.ts"

const LOOK_MS = 5
const at = (path: string): string => new URL(path, location.href).href
const WORKER_OF = { [Helper.Disk]: at("/disk-worker.js"), [Helper.Lanes]: at("/lane-worker.js") }
const Real = globalThis.Worker
const { fetch: download } = globalThis
const terminate = Real.prototype.terminate
/** The word that silences each Worker, by its script. */
const muzzles = new Map<string, Int32Array>()
let kept: Worker[] | undefined

/** Every Worker can be silenced from its start. */
globalThis.Worker = new Proxy(Real, {
  construct(target, [url, options]: [string, WorkerOptions]) {
    const worker = new target(url, options)
    const muzzle = new SharedArrayBuffer(Word.COUNT * Int32Array.BYTES_PER_ELEMENT)
    if (Object.values(WORKER_OF).includes(url)) {
      muzzles.set(url, new Int32Array(muzzle))
      worker.postMessage({ muzzle })
    }
    return worker
  },
})
const Watched = globalThis.Worker

async function plain(): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch("/plain.wasm")).arrayBuffer())
}
/** A server that says nothing, until nobody waits for it any more. */
const unanswered = (_: RequestInfo | URL, { signal }: RequestInit = {}): Promise<Response> =>
  new Promise((_, giveUp) => signal?.addEventListener("abort", () => giveUp(signal.reason)))
/** The page loads the module of some programs. A Worker has that of the others in the program, or makes it with a tool from the page. */
function cutOff(): Promise<void> {
  globalThis.fetch = unanswered as typeof download
  return inAllWorkers("cutOff")
}
async function inAllWorkers(op: string, ...args: readonly unknown[]): Promise<void> {
  await Promise.all(Array.from(current().remotes.keys(), (number) => current().call(op, args, undefined, number)))
}
const later = new Later((path, bytes) => current().call("put", [path, bytes]))
const page: Page & LatePlace = {
  async start({ workers, volume, lanes } = {}) {
    await ops.boot!({ guests: GUEST_NAMES.concat("faults"), workers, volume, host: { lanes }, supplier: later } as never)
    await current().call("giveDir", [LATER])
    await current().call("awaitNames", [LATER])
  },
  sh: (script) => current().call<Result>("sh", [script]),
  bring: async (path, about) => current().call("put", [path, outsider(await plain(), about), about?.mode ?? PROGRAM_MODE]),
  write: (path, script) => current().call("put", [path, new TextEncoder().encode(script), PROGRAM_MODE]),
  async silence(helper) {
    if (helper === Helper.ForkModule) return cutOff()
    const word = muzzles.get(WORKER_OF[helper])!
    Atomics.store(word, Word.SILENT, 1)
    // What it has begun it still finishes.
    while (Atomics.load(word, Word.ASLEEP) === 0) await new Promise((again) => setTimeout(again, LOOK_MS))
  },
  refuseWorkers() {
    globalThis.Worker = class {
      constructor() {
        throw new Error("no more Workers, says the test")
      }
    } as never
  },
  refuseCopies: (but) => inAllWorkers("refuseCopies", but),
  refuseWorkersInside: (isRefused) => current().call("refuseWorkers", [isRefused]),
  keepWorkers() {
    kept = []
    Real.prototype.terminate = function (this: Worker) {
      kept!.push(this)
    }
  },
  stop: () => current().stop() as unknown as Promise<boolean>,
  load: (names) => void (later.names = names),
}
async function start(each: Case): Promise<void> {
  if ("run" in each) return each.run(page)
  if ("inPage" in each) return each.inPage(page)
  return each.late(page)
}
function putBack(): void {
  globalThis.fetch = download
  globalThis.Worker = Watched
  Real.prototype.terminate = terminate
  for (const worker of kept?.splice(0) ?? []) terminate.call(worker)
}
Object.assign(ops, {
  faults: async (): Promise<readonly string[]> => chosen([]).map(({ name }) => name),
  async fault(name: string): Promise<Verdict> {
    const each = chosen([]).find((other) => other.name === name)!
    const { fault } = each
    const error = await start(each).then(() => undefined, (reason: unknown) => String(reason))
    putBack()
    return { fault, name, ...(error !== undefined && { error }) }
  },
})
