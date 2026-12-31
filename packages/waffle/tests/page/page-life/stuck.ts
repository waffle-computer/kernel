/** For the suite `page-life`: a runtime ends while a Worker computes for ever with the kernel's lock, in the middle of a change. */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { codeOf, sh } from "../../kernel/page/api/life/in-page.ts"
import { encoder, inVolume } from "../../kernel/page/api/life/tools.ts"
import { STUCK } from "./stuck-word.ts"

const VOLUME = "life"
const TEXT = "changed just before"

/** Hears it before the kernel does, which doesn't know the word. */
function getsStuck(worker: Worker): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  worker.addEventListener("message", (event) => {
    if (event.data !== STUCK) return
    event.stopImmediatePropagation()
    resolve()
  })
  return promise
}
/** Tells what the end said and how long it took, and whether the next runtime finds what was written just before. */
async function endBesideStuck() {
  const made: { readonly worker: Worker; readonly stuck: Promise<void> }[] = []
  const program = (): Worker => {
    const worker = new Worker("/stuck-worker.js", { type: "module" })
    made.push({ worker, stuck: getsStuck(worker) })
    return worker
  }
  const runtime = createRuntime(inVolume(VOLUME, { workers: { program } }))
  await sh(runtime, "echo before >/work/file; sync")
  await runtime.filesystem.writeFile("/work/file", encoder.encode(TEXT))
  const [first] = made
  first!.worker.postMessage(STUCK)
  await first!.stuck
  const begin = performance.now()
  const said = await codeOf(runtime.dispose())
  const tookMs = Math.round(performance.now() - begin)
  const next = createRuntime(inVolume(VOLUME))
  const found = await sh(next, "cat /work/file")
  await next.dispose()
  return { said, tookMs, isFound: found === TEXT, found }
}
export type EndBesideStuck = typeof endBesideStuck
Object.assign(globalThis, { endBesideStuck })
