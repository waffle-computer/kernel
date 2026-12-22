/// <reference lib="webworker" />
import type { DiskFile } from "../shared/space.ts"
import { summary } from "./stats.ts"

/**
 * Can another Worker read a file while the Worker that has it open is inside `flush()`? The writer keeps the only
 * access handle. The reader has none: it takes a `File` of the same entry. It reads only blocks that no longer change.
 */
export const Role = { WRITER: "writer", READER: "reader" } as const
export const FileUse = { FRESH: "fresh", KEPT: "kept" } as const
export interface DuringOrder { role: (typeof Role)[keyof typeof Role]; name: string; shared: SharedArrayBuffer; use?: (typeof FileUse)[keyof typeof FileUse]; ms?: number }
/** Words that both share. `FLUSH` counts up at the start and at the end of each flush, so it is odd during one. */
const At = { FLUSH: 0, IS_BUSY: 1, STOP: 2 } as const

const BLOCK_WORDS = 1024
const BLOCK = BLOCK_WORDS * 4
const STABLE_BLOCKS = 4096
const RUN_BLOCKS = 256
const wordOf = (block: number, i: number): number => Math.imul(block + 1, 0x9e3779b1) ^ i
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function write(file: FileSystemFileHandle, shared: Int32Array): Promise<unknown> {
  const handle = await (file as unknown as { createSyncAccessHandle(): Promise<DiskFile & { close(): void }> }).createSyncAccessHandle()
  const run = new Int32Array(RUN_BLOCKS * BLOCK_WORDS)
  const bytes = new Uint8Array(run.buffer)
  for (let first = 0; first < STABLE_BLOCKS; first += RUN_BLOCKS) {
    for (let i = 0; i < run.length; i++) run[i] = wordOf(first + Math.floor(i / BLOCK_WORDS), i % BLOCK_WORDS)
    handle.write(bytes, { at: first * BLOCK })
  }
  handle.flush()
  postMessage({ ready: true })
  const flushes: number[] = []
  while (Atomics.load(shared, At.STOP) === 0) {
    if (Atomics.load(shared, At.IS_BUSY) === 0) {
      await pause(2)
      continue
    }
    handle.write(bytes.fill(flushes.length), { at: (STABLE_BLOCKS + (flushes.length % 16) * RUN_BLOCKS) * BLOCK })
    Atomics.add(shared, At.FLUSH, 1)
    const started = performance.now()
    handle.flush()
    flushes.push(performance.now() - started)
    Atomics.add(shared, At.FLUSH, 1)
  }
  handle.close()
  return { flushMs: summary(flushes) }
}

async function read(entry: FileSystemFileHandle, shared: Int32Array, use: DuringOrder["use"], ms: number): Promise<unknown> {
  const times: number[] = []
  const errors: Record<string, number> = {}
  const kept = await entry.getFile()
  let [wrong, beganInFlush, endedInSameFlush] = [0, 0, 0]
  const end = performance.now() + ms
  for (let n = 0; performance.now() < end; n++) {
    const block = (n * 1657) % STABLE_BLOCKS
    const flush = Atomics.load(shared, At.FLUSH)
    const started = performance.now()
    try {
      const file = use === FileUse.KEPT ? kept : await entry.getFile()
      const words = new Int32Array(await file.slice(block * BLOCK, (block + 1) * BLOCK).arrayBuffer())
      times.push(performance.now() - started)
      if (words.length !== BLOCK_WORDS || !words.every((word, i) => word === wordOf(block, i))) wrong++
    } catch (error) {
      const { name } = error as Error
      errors[name] = (errors[name] ?? 0) + 1
    }
    if (flush % 2 === 1) {
      beganInFlush++
      if (Atomics.load(shared, At.FLUSH) === flush) endedInSameFlush++
    }
    await pause(1)
  }
  return { readMs: times.length > 0 ? summary(times) : undefined, wrong, errors, beganInFlush, endedInSameFlush }
}

addEventListener("message", async (event: MessageEvent<DuringOrder>) => {
  const { role, name, shared, use, ms } = event.data
  const words = new Int32Array(shared)
  try {
    const entry = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })
    postMessage({ ok: role === Role.WRITER ? await write(entry, words) : await read(entry, words, use, ms!) })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
