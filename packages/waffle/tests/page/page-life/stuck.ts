/**
 * For the suite `page-life`: a runtime ends while a Worker computes for ever with the kernel's lock, in the middle of a change, or with a
 * mapped file.
 */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../runtime.ts"
import { codeOf, sh } from "../../kernel/page/api/life/in-page.ts"
import { encoder, inVolume, until } from "../../kernel/page/api/life/tools.ts"
import { HELD_TEXT, HoldWord, STUCK, type Stuck, type TakeFile } from "./stuck-word.ts"

const VOLUME = "life"
const TEXT = "changed just before"
const MAPPED = "/work/mapped"
/** What `maps.c` stores there. */
const STORED = "stored in a mapping"

/** Hears it before the kernel does, which doesn't know the words. */
function getsStuck(worker: Worker): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  worker.addEventListener("message", (event: MessageEvent<Stuck>) => {
    if (!Object.values(STUCK).includes(event.data)) return
    event.stopImmediatePropagation()
    resolve()
  })
  return promise
}
/** Workers for programs, of which one gets stuck when it is told to. */
class StuckWorkers {
  private readonly made: { readonly worker: Worker; readonly stuck: Promise<void> }[] = []
  readonly program = (): Worker => {
    const worker = new Worker("/stuck-worker.js", { type: "module" })
    this.made.push({ worker, stuck: getsStuck(worker) })
    return worker
  }
  /** While no program runs, so it hears of it. */
  async getStuckWithLock(): Promise<void> {
    const [first] = this.made
    first!.worker.postMessage(STUCK.Lock)
    await first!.stuck
  }
  /** One of them has a program that sleeps, and doesn't hear it. */
  async getStuckWithFile(): Promise<void> {
    const takeFile = new SharedArrayBuffer(HoldWord.Count * Int32Array.BYTES_PER_ELEMENT)
    const asked: TakeFile = { takeFile, isForEver: true }
    for (const { worker } of this.made) worker.postMessage(asked)
    await Promise.race(this.made.map(({ stuck }) => stuck))
  }
}
/** Tells what the end said and how long it took, and what the next runtime finds in this file. */
async function endAndLook(runtime: Runtime, path: string) {
  const begin = performance.now()
  const said = await codeOf(runtime.dispose())
  const tookMs = Math.round(performance.now() - begin)
  const next = createRuntime(inVolume(VOLUME))
  const found = await sh(next, `cat ${path}`)
  await next.dispose()
  return { said, tookMs, found }
}
/** With something that was written just before. */
async function endBesideStuck() {
  const workers = new StuckWorkers()
  const runtime = createRuntime(inVolume(VOLUME, { workers: { program: workers.program } }))
  await sh(runtime, "echo before >/work/file; sync")
  await runtime.filesystem.writeFile("/work/file", encoder.encode(TEXT))
  await workers.getStuckWithLock()
  const seen = await endAndLook(runtime, "/work/file")
  return { ...seen, isFound: seen.found === TEXT }
}
/** A program has mapped a file and sleeps, and another Worker has the file for itself and has written there. */
async function endBesideMapped() {
  const workers = new StuckWorkers()
  const runtime = createRuntime(inVolume(VOLUME, { workers: { program: workers.program } }))
  const mapping = runtime.run("/usr/bin/maps", [MAPPED, "stay"]).catch(() => undefined)
  const isStored = async (): Promise<boolean> =>
    (await sh(runtime, `cat ${MAPPED}`)).startsWith(STORED)
  if (!(await until(isStored))) throw new Error("nobody has mapped a file")
  await workers.getStuckWithFile()
  const seen = await endAndLook(runtime, MAPPED)
  await mapping
  return { ...seen, isFound: seen.found.startsWith(HELD_TEXT) }
}
export type EndBesideStuck = typeof endBesideStuck
Object.assign(globalThis, { endBesideStuck, endBesideMapped })
