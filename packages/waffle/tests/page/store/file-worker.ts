/// <reference lib="webworker" />
/** Looks at the files of a site, damages them, or keeps one open, as something outside the runtime would. */
import { checksum, PAGE } from "../../kernel/core.ts"
import { R } from "../../../store/disk/root.ts"
import { Deed, type Order } from "./trouble.ts"

const SUM_SEED = 1
let held: FileSystemSyncAccessHandle | undefined
let stale: FileSystemDirectoryHandle | undefined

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
  return (await root.getFileHandle(name)).createSyncAccessHandle()
}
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

const deeds: Readonly<Record<Deed, (volume: string) => Promise<unknown>>> = {
  [Deed.NAMES]: namesOf,
  [Deed.SPARE]: async (volume) => {
    const root = await navigator.storage.getDirectory()
    const entry = await root.getFileHandle(`${volume}-spare`).catch(() => null)
    return entry && (await entry.getFile()).size
  },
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
