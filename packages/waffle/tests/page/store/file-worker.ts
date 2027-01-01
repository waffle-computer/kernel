/// <reference lib="webworker" />
/** Looks at the files of a site, damages them, or keeps one open, as something outside the runtime would. */
import { checksum } from "../../../store/log/checksum.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { R } from "../../../store/disk/root.ts"
import { holdFile, holdVolume, lifeLock } from "../../../store/disk/disk-watch.ts"
import { newPageLife } from "../../../store/page-life.ts"
import { holdLock, locksBeside } from "../../../store/disk/web-locks.ts"
import { Deed, type Order } from "./trouble.ts"

const SUM_SEED = 1
/** What browsers call the error of a file that somebody has open. The second one is WebKit's. */
const HELD: readonly string[] = ["NoModificationAllowedError", "InvalidStateError"]
/** Only for a file that nobody closes. */
const HELD_MOST_MS = 10_000
const LOOK_MS = 20
let held: FileSystemSyncAccessHandle | undefined
let stale: FileSystemDirectoryHandle | undefined
/** Gives the volume's lock back, and says whether this Worker had it all the time. */
let unlock: (() => Promise<boolean>) | undefined

async function namesOf(volume: string): Promise<string[]> {
  const names: string[] = []
  const root = await navigator.storage.getDirectory()
  for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys())
    if (name.startsWith(`${volume}.`)) names.push(name)
  return names
}
async function open(volume: string): Promise<FileSystemSyncAccessHandle> {
  const [name] = await namesOf(volume)
  if (!name) throw new Error(`there is no volume ${volume}`)
  const root = await navigator.storage.getDirectory()
  const file = await root.getFileHandle(name)
  const end = performance.now() + HELD_MOST_MS
  for (;;) {
    try {
      return await file.createSyncAccessHandle()
    } catch (error) {
      if (!isHeld(error) || performance.now() > end) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
  }
}
/** A Worker that has just ended can hold its file for a moment longer. A runtime waits for that too. */
const isHeld = (error: unknown): boolean =>
  error instanceof DOMException && HELD.includes(error.name)
async function using<T>(
  volume: string,
  work: (file: FileSystemSyncAccessHandle) => T | Promise<T>,
): Promise<T> {
  const file = await open(volume)
  try {
    return await work(file)
  } finally {
    file.flush()
    file.close()
  }
}
/**
 * Like a disk Worker that lives. Without the first lock whoever waits takes this one for a page that the browser has stopped, and has the
 * volume half a second later.
 */
async function lock(volume: string): Promise<void> {
  await holdLock(navigator.locks, lifeLock(newPageLife()))
  let isMine = true
  const giveBack = await holdLock(
    navigator.locks,
    `volume:${volume}`,
    undefined,
    () => (isMine = false),
  )
  unlock = async () => {
    const wasMine = isMine
    await giveBack()
    return wasMine
  }
}
/** Changes both root records. */
const changeRoots = (volume: string, change: (words: Int32Array) => void): Promise<void> =>
  using(volume, (file) => {
    for (const at of [0, PAGE]) {
      const words = new Int32Array(R.SUM + 1)
      file.read(words, { at })
      change(words)
      file.write(words, { at })
    }
  })

async function take(volume: string): Promise<void> {
  const names = await locksBeside(navigator.locks, `volume:${volume}`)
  const taking = names.filter((name) => name.startsWith("volume:") || name.startsWith("turn:"))
  for (const name of taking) await navigator.locks.request(name, { steal: true }, () => undefined)
}
async function leave(volume: string, path: string): Promise<void> {
  await holdLock(navigator.locks, lifeLock(newPageLife()))
  await holdVolume(volume)
  await holdFile(path)
}

const deeds: Readonly<Record<Deed, (volume: string) => Promise<unknown>>> = {
  [Deed.NAMES]: namesOf,
  [Deed.SUM]: (volume) =>
    using(volume, async (file) => {
      const bytes = new Uint8Array(file.getSize())
      file.read(bytes, { at: 0 })
      const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
      return Array.from(sum, (byte) => byte.toString(16).padStart(2, "0")).join("")
    }),
  [Deed.TEAR]: (volume) => changeRoots(volume, (words) => void words[R.LOG_SUM]!++),
  [Deed.RENEW]: (volume) =>
    changeRoots(volume, (words) => {
      words[R.VERSION]!++
      words[R.SUM] = checksum(words, 0, R.SUM, SUM_SEED)
    }),
  [Deed.HOLD]: async (volume) => void (held = await open(volume)),
  [Deed.RELEASE]: async () => void held?.close(),
  [Deed.LOCK]: lock,
  [Deed.UNLOCK]: async () => unlock!(),
  [Deed.TAKE]: take,
  [Deed.LEAVE]: (volume) => leave(volume, `${volume}.${crypto.randomUUID()}`),
  [Deed.LEAVE_FILE]: async (volume) => leave(volume, (await namesOf(volume))[0]!),
  [Deed.DELETE]: async (volume) => {
    const root = await navigator.storage.getDirectory()
    for (const name of await namesOf(volume)) await root.removeEntry(name)
  },
  [Deed.STALE]: async (volume) => {
    const root = await navigator.storage.getDirectory()
    stale = await root.getDirectoryHandle(`stale-${volume}`, { create: true })
  },
  [Deed.BREAK]: async (volume) => {
    await stale!.getFileHandle("probe", { create: true }).catch(() => undefined)
    const root = await navigator.storage.getDirectory()
    return root.getFileHandle(`probe-${volume}`, { create: true }).then(
      () => false,
      (error: unknown) => (error as DOMException).name === "InvalidStateError",
    )
  },
}
async function answer({ data, ports }: MessageEvent<Order>): Promise<void> {
  const done = await deeds[data.deed](data.volume).then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) }),
  )
  ports[0]!.postMessage(done)
}
addEventListener("message", (event: MessageEvent<Order>) => void answer(event))
