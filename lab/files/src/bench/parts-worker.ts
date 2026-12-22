/// <reference lib="webworker" />
import type { DiskFile } from "../shared/disk-file.ts"
import { summary } from "./stats.ts"

/** Would a volume in several files be faster than one in a single file? Raw calls of the browser, no store. */
export const Part = { OPEN: "open", COMMIT: "commit", HELP: "help", READ: "read" } as const
export interface PartOrder {
  part: (typeof Part)[keyof typeof Part]
  shared: SharedArrayBuffer
  /** Files to open. A commit writes contents to the first and a log record to the last. */
  names: string[]
  contents: number
  rounds: number
  /** The log's file belongs to another Worker, so both flushes can run at once. */
  isSplit?: boolean
  /** Chromium: open so that other Workers can have the file open too. */
  isUnsafe?: boolean
}
const At = { GO: 0, DONE: 1, IS_FLUSHING: 2, STOP: 3 } as const
const KIB4 = 4096
const MIB = 1 << 20
const REUSED_MIB = 32
interface Entry { createSyncAccessHandle(options?: { mode: string }): Promise<DiskFile> }

async function open(name: string, isUnsafe = false): Promise<DiskFile> {
  const root = await navigator.storage.getDirectory()
  const entry = (await root.getFileHandle(name, { create: true })) as unknown as Entry
  return isUnsafe ? entry.createSyncAccessHandle({ mode: "readwrite-unsafe" }) : entry.createSyncAccessHandle()
}
async function openAll(names: readonly string[], isUnsafe?: boolean): Promise<{ files: DiskFile[]; tookMs: number[] }> {
  const files: DiskFile[] = []
  const tookMs: number[] = []
  for (const name of names) {
    const started = performance.now()
    files.push(await open(name, isUnsafe))
    tookMs.push(performance.now() - started)
  }
  return { files, tookMs }
}

/** A file whose blocks exist already, as those of a volume mostly do. */
function prepare(file: DiskFile): void {
  if (file.getSize() >= REUSED_MIB * MIB) return
  for (let i = 0; i < REUSED_MIB; i++) file.write(new Uint8Array(MIB).fill(i + 1), { at: i * MIB })
  file.flush()
}

function commit(files: readonly DiskFile[], w: Int32Array, { contents, rounds, isSplit }: PartOrder): object {
  for (const file of files) prepare(file)
  const bytes = new Uint8Array(contents)
  const record = new Uint8Array(KIB4)
  const took: number[] = []
  const log = isSplit ? undefined : files.at(-1)!
  for (let i = 0; i < rounds; i++) {
    bytes.fill(i)
    record.fill(i)
    const at = (i * 7) % (REUSED_MIB - Math.ceil(contents / MIB)) * MIB
    const started = performance.now()
    if (isSplit) wake(w, At.GO)
    files[0]!.write(bytes, { at })
    log?.write(record, { at: ((i * 5) % REUSED_MIB) * MIB + MIB - KIB4 })
    Atomics.store(w, At.IS_FLUSHING, 1)
    for (const file of files) file.flush()
    Atomics.store(w, At.IS_FLUSHING, 0)
    while (isSplit && Atomics.load(w, At.DONE) !== Atomics.load(w, At.GO)) Atomics.wait(w, At.DONE, Atomics.load(w, At.GO) - 1)
    took.push(performance.now() - started)
  }
  return { commitMs: summary(took) }
}
const wake = (w: Int32Array, at: number): void => {
  Atomics.add(w, at, 1)
  Atomics.notify(w, at)
}
function help(file: DiskFile, w: Int32Array): void {
  prepare(file)
  const record = new Uint8Array(KIB4)
  postMessage({ ready: true })
  for (let seen = 0; Atomics.load(w, At.STOP) === 0; ) {
    Atomics.wait(w, At.GO, seen, 1000)
    if (Atomics.load(w, At.GO) === seen) continue
    seen++
    file.write(record.fill(seen), { at: ((seen * 5) % REUSED_MIB) * MIB })
    file.flush()
    wake(w, At.DONE)
  }
}
/** Reads through a second handle on the file that the other Worker flushes. */
function read(file: DiskFile, w: Int32Array): object {
  const into = new Uint8Array(KIB4)
  const [during, idle]: [number[], number[]] = [[], []]
  postMessage({ ready: true })
  for (let i = 0; Atomics.load(w, At.STOP) === 0; i++) {
    const isDuring = Atomics.load(w, At.IS_FLUSHING) === 1
    const started = performance.now()
    file.read(into, { at: ((i * 7919) % (REUSED_MIB * 256)) * KIB4 })
    ;(isDuring ? during : idle).push(performance.now() - started)
    Atomics.wait(w, At.STOP, 0, 0.2)
  }
  return { duringFlushMs: during.length > 0 ? summary(during) : undefined, otherwiseMs: idle.length > 0 ? summary(idle) : undefined }
}

addEventListener("message", async ({ data }: MessageEvent<PartOrder>) => {
  const w = new Int32Array(data.shared)
  try {
    const { files, tookMs } = await openAll(data.names, data.isUnsafe)
    let found: object = {}
    if (data.part === Part.COMMIT) found = commit(files, w, data)
    if (data.part === Part.HELP) help(files[0]!, w)
    if (data.part === Part.READ) found = read(files[0]!, w)
    for (const file of files) file.close()
    postMessage({ done: { openMs: summary(tookMs), ...found } })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
