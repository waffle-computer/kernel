/**
 * For the suite `page-life`: a runtime ends while a Worker computes for ever with the kernel's lock, in the middle of a change, or with a
 * mapped file. Or it ends after such a Worker has given the file back, which a hidden page has noted as unsaved.
 */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../runtime.ts"
import { sleep } from "../../kernel/page/api/case.ts"
import { codeOf, openBeside, sh } from "../../kernel/page/api/life/in-page.ts"
import { Sight } from "../../../kernel/page/api/life/parking.ts"
import {
  MEMORY_OBJECT_BASE,
  MemoryObjectKind,
  MemoryPart,
  MAX_MEMORY_OBJECTS,
} from "../../../kernel/tables/regions.ts"
import { describeLastDisk } from "../../kernel/page/api/last-disk.ts"
import { notesOf } from "../../kernel/page/api/life/losing.ts"
import {
  changedDisk,
  encoder,
  Eyes,
  HANGS,
  inVolume,
  MARK,
  SETTLE_MS,
  until,
  whenDiskHangs,
} from "../../kernel/page/api/life/tools.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { HELD_TEXT, HoldWord, STUCK, type Stuck, type TakeFile } from "./stuck-word.ts"

const LIFE = lifeLock("")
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
  /** One of them has a program that sleeps, and doesn't hear it. Answers how to have the file given back. */
  async getStuckWithFile(isForEver: boolean): Promise<() => void> {
    const takeFile = new SharedArrayBuffer(HoldWord.Count * Int32Array.BYTES_PER_ELEMENT)
    const asked: TakeFile = { takeFile, isForEver }
    for (const { worker } of this.made) worker.postMessage(asked)
    await Promise.race(this.made.map(({ stuck }) => stuck))
    const hold = new Int32Array(takeFile)
    return () => {
      Atomics.store(hold, HoldWord.Over, 1)
      Atomics.notify(hold, HoldWord.Over)
    }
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
/** A program maps a file, and sleeps then. Answers its end, in a list, or this would wait for it. */
async function mapFile(runtime: Runtime): Promise<readonly [Promise<unknown>]> {
  const mapping = runtime.run("/usr/bin/maps", [MAPPED, "stay"]).catch(() => undefined)
  const isStored = async (): Promise<boolean> =>
    (await sh(runtime, `cat ${MAPPED}`)).startsWith(STORED)
  if (!(await until(isStored))) throw new Error("nobody has mapped a file")
  return [mapping]
}
/** A program has mapped a file and sleeps, and another Worker has the file for itself and has written there. */
async function endBesideMapped() {
  const workers = new StuckWorkers()
  const runtime = createRuntime(inVolume(VOLUME, { workers: { program: workers.program } }))
  const mapping = await mapFile(runtime)
  await workers.getStuckWithFile(true)
  const seen = await endAndLook(runtime, MAPPED)
  await Promise.all(mapping)
  return { ...seen, isFound: seen.found.startsWith(HELD_TEXT) }
}

/** Once it has the lock of the other page it tells of a loss long before this is over. */
const TOLD_MS = 1500
/** Says `HANGS` when it has to write the marked text while somebody has the mapped file, and goes on once nobody has it. */
const waitingDisk = (): Worker =>
  changedDisk(`
    let words
    addEventListener("message", ({ data: { memory } }) => {
      if (memory) words = new Int32Array(memory)
    })
    const rows = Array.from({ length: ${MAX_MEMORY_OBJECTS} }, (_, i) => ${MEMORY_OBJECT_BASE} + i * ${MemoryPart.WORDS})
    const isHeld = () => rows.some((row) =>
      words[row + ${MemoryPart.Kind}] === ${MemoryObjectKind.Part} && Atomics.load(words, row + ${MemoryPart.Busy}) !== 0)
    prototype.write = function (from, options) {
      if (isMarked(from) && isHeld()) {
        postMessage(${JSON.stringify(HANGS)})
        for (const end = performance.now() + ${SETTLE_MS}; isHeld() && performance.now() < end; )
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
      }
      return write.call(this, from, options)
    }`)
/** The page is hidden. What it waits for then comes only when the answer is called, as in a browser that gives it no time. */
function hideWithoutTime(eyes: Eyes): () => void {
  const { waitAsync } = Atomics
  const { setTimeout } = globalThis
  const { promise, resolve } = Promise.withResolvers<"ok">()
  const later = (work: () => void): number => (void promise.then(work), 0)
  try {
    Object.assign(Atomics, { waitAsync: () => ({ async: true, value: promise }) })
    Object.assign(globalThis, { setTimeout: later })
    eyes.see(Sight.Hidden)
  } finally {
    Object.assign(Atomics, { waitAsync })
    Object.assign(globalThis, { setTimeout })
  }
  return () => resolve("ok")
}
/** Who only wants to know when a disk Worker is gone asks for a shared lock. */
async function isAsking(): Promise<boolean> {
  const { pending = [] } = await navigator.locks.query()
  return pending.some(({ mode, name }) => mode === "exclusive" && name?.startsWith(LIFE))
}
/** Another page that has opened the volume. It waits for the disk Worker of the page before it, because it has found a note. */
class Reader {
  private readonly heard: string[] = []
  private readonly runtime = createRuntime(
    inVolume(VOLUME, { onError: (error) => void this.heard.push(String(error)) }),
  )
  async waits(): Promise<boolean> {
    await this.runtime.filesystem.ready()
    return until(isAsking)
  }
  async end() {
    // It has the other page's lock now, and has told what it had to tell.
    await until(async () => !(await isAsking()))
    await sleep(TOLD_MS)
    const isFound = (await sh(this.runtime, `cat ${MAPPED}`)).startsWith(HELD_TEXT)
    await this.runtime.dispose()
    return { isFound, heard: this.heard }
  }
}
const readBeside = (): Reader => new Reader()
/**
 * A hidden page notes the bytes of a mapped file that are saved right after that, and ends before it looks at the file again. Another
 * page has read the note by then. It finds the bytes, and hears of no loss.
 */
async function endAfterNote() {
  const workers = new StuckWorkers()
  const eyes = new Eyes()
  const options = { workers: { program: workers.program, disk: waitingDisk } }
  const runtime = createRuntime(inVolume(VOLUME, options), undefined, eyes)
  const mapping = await mapFile(runtime)
  await sh(runtime, "sync")
  const giveBack = await workers.getStuckWithFile(false)
  const waits = whenDiskHangs()
  await runtime.filesystem.writeFile("/work/other", encoder.encode(MARK))
  const syncing = runtime.filesystem.sync().catch(() => {})
  await waits
  const goOn = hideWithoutTime(eyes)
  const noted = notesOf(VOLUME).length
  giveBack()
  const isClosed = await until(() => describeLastDisk()[0]!.includes("file CLOSED"))
  const beside = await openBeside()
  const reader = (beside.window as unknown as { readBeside(): Reader }).readBeside()
  const isWaiting = await reader.waits()
  const said = await codeOf(runtime.dispose())
  const left = notesOf(VOLUME).length
  goOn()
  await Promise.all(mapping.concat(syncing))
  const seen = await reader.end()
  beside.close()
  return { noted, isClosed, isWaiting, said, left, ...seen }
}
export type EndAfterNote = typeof endAfterNote
export type EndBesideStuck = typeof endBesideStuck
Object.assign(globalThis, { endBesideStuck, endBesideMapped, endAfterNote, readBeside })
