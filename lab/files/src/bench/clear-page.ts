import { fileState, letGo, takeBack } from "../shared/disk-hold.ts"
import { watchSite } from "../shared/disk-watch.ts"
import { FileState, Head, layoutOf } from "../shared/layout.ts"
import type { SaveOrder } from "./clear-worker.ts"

/** A page of its own for each tab of `clear.ts`, which calls these from outside. */
const AT = layoutOf({ inodes: 256, dentries: 512, handles: 32, pages: 512 })
const ANSWER_MS = 20_000
const PROGRAM = 2

function hear<T>(worker: Worker, key: string, message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error(`no "${key}" after ${ANSWER_MS} ms`)), ANSWER_MS)
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) errors.push(String(e.data.error).split("\n")[0]!)
      if (e.data.error && key === "ready") reject(new Error(String(e.data.error)))
      if (!(key in e.data)) return
      clearTimeout(limit)
      resolve(e.data[key] as T)
    }
    worker.postMessage(message)
  })
}

const errors: string[] = []
let clearedAt = 0
/** How long after the clear the disk Worker said that the mount is over. */
let endedMs: number | undefined
let w: Int32Array
let disk: Worker
let program: Worker
/** Kept, because it keeps the connection to the database. */
const life = new AbortController()
interface Mount { neverAsks?: boolean; listens?: boolean }
async function mount(name: string, { neverAsks = false, listens = false }: Mount = {}): Promise<object> {
  const memory = new SharedArrayBuffer(AT.bytes)
  w = new Int32Array(memory)
  disk = new Worker("/lab-disk-worker.js", { type: "module" })
  program = new Worker("/clear-worker.js", { type: "module" })
  await hear(disk, "ready", { memory, at: AT, name, neverAsks })
  disk.onmessage = (e: MessageEvent<{ error?: string }>) => {
    if (!e.data.error) return
    errors.push(e.data.error.split("\n")[0]!)
    endedMs = performance.now() - clearedAt
    disk.terminate()
  }
  await hear(program, "done", { memory, at: AT, owner: PROGRAM })
  const started = performance.now()
  if (listens) await watchSite(w, life.signal)
  return { listenMs: performance.now() - started }
}
const nameOf = (state: FileState): string => Object.entries(FileState).find(([, value]) => value === state)![0]
const state = (): object => ({ file: nameOf(fileState(w)), failed: w[Head.FAILED], syncErrno: w[Head.SYNC_ERRNO], errors: errors.slice(), endedMs })
async function until(wanted: FileState[]): Promise<object> {
  const end = performance.now() + ANSWER_MS
  while (!wanted.includes(fileState(w)) && performance.now() < end) await new Promise((again) => setTimeout(again, 1))
  return state()
}

const PLAIN = "plain-new-tab"
/** Files as a next tab would write them, without any of our code. */
async function plainWrite(count: number): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const directory = await root.getDirectoryHandle(PLAIN, { create: true })
  for (let i = 0; i < count; i++) {
    const out = await (await directory.getFileHandle(`f${i}`, { create: true })).createWritable()
    await out.write(`file ${i}`)
    await out.close()
  }
}
/** How many of them are there and right, or the error. */
async function plainRead(count: number): Promise<number | string> {
  try {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle(PLAIN)
    let right = 0
    for (let i = 0; i < count; i++) {
      const text = await directory.getFileHandle(`f${i}`).then(async (file) => (await file.getFile()).text(), () => "")
      if (text === `file ${i}`) right++
    }
    return right
  } catch (error) {
    return String(error)
  }
}

Object.assign(globalThis, {
  lab: () => Promise.resolve("ready"),
  mount,
  save: (value: number, times = 1) => hear(program, "done", { value, times } satisfies SaveOrder),
  read: () => hear(program, "done", { read: true }),
  state,
  /** Who holds the volume's lock and who waits for it. */
  async locks() {
    const { held = [], pending = [] } = await navigator.locks.query()
    return { held: held.map(({ name }) => name), pending: pending.map(({ name }) => name) }
  },
  async letGo() {
    const started = performance.now()
    letGo(w)
    const after = await until([FileState.CLOSED, FileState.CHANGED, FileState.CLEARED])
    return { ...after, ms: performance.now() - started }
  },
  async takeBack() {
    const started = performance.now()
    takeBack(w)
    const after = await until([FileState.OPEN, FileState.CHANGED, FileState.CLEARED])
    return { ...after, ms: performance.now() - started }
  },
  stop() {
    program.terminate()
    disk.terminate()
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
  },
  plainWrite, plainRead,
  names: async () => {
    const names: string[] = []
    for await (const name of ((await navigator.storage.getDirectory()) as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name)
    return names
  },
  /** The site deletes its own data, as a page of it can ask for. */
  async clear() {
    clearedAt = performance.now()
    const { status } = await fetch("/clear", { cache: "no-store" })
    return { status, ms: performance.now() - clearedAt }
  },
})
export {}
