/// <reference lib="webworker" />
import { loaderFor } from "../shared/disk-loop.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { Errno, OpenFlag, ROOT_INO } from "../store.ts"

export const FullTask = { FILL: "fill", AFTER: "after", VERIFY: "verify" } as const
export interface FullOrder {
  task: (typeof FullTask)[keyof typeof FullTask]
  memory: SharedArrayBuffer
  at: Layout
  owner: number
  /** Files that exist, and how many of them, from the first on, to delete or that are deleted. */
  made?: number
  removed?: number
}
const FILE_PAGES = 256
const MOST_FILES = 1000
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const valueOf = (i: number): number => (i % 250) + 1

addEventListener("message", (event: MessageEvent<FullOrder>) => {
  const { task, memory, at, owner, made = 0, removed = 0 } = event.data
  const store = new SharedStore(memory, at, owner)
  store.onSync = () => store.waitSync(store.askSync())
  store.loader = loaderFor(store.w, store.owner)
  const put = (path: string, value: number): number => {
    const handle = store.open(ROOT_INO, path, NEW, 0o644)
    if (handle < 0) return handle
    const n = store.write(handle, new Uint8Array(FILE_PAGES * PAGE).fill(value), 0)
    store.close(handle)
    // A write that finds room for a part of it says how much that was. The next one would say why.
    return n === FILE_PAGES * PAGE ? 0 : Math.min(n, -Errno.NOSPC)
  }
  /** Files whose contents are not what was written. */
  const wrong = (first: number, count: number): number[] => {
    const bytes = new Uint8Array(FILE_PAGES * PAGE + 1)
    const isWrong = (i: number): boolean => {
      const handle = store.open(ROOT_INO, `/f${i}`, OpenFlag.READ, 0)
      if (handle < 0) return true
      const n = store.read(handle, bytes, 0)
      store.close(handle)
      return n !== FILE_PAGES * PAGE || bytes.subarray(0, n).some((b) => b !== valueOf(i))
    }
    return Array.from({ length: count - first }, (_, i) => first + i).filter(isWrong)
  }
  const fill = (): object => {
    let files = 0
    let errno = 0
    while (files < MOST_FILES && (errno = put(`/f${files}`, valueOf(files))) === 0) files++
    // The one that was refused may exist without contents, as anywhere. It does not count.
    store.unlink(ROOT_INO, `/f${files}`)
    const syncs = [store.sync(), store.sync()]
    return { made: files, errno, syncs, mkdir: store.mkdir(ROOT_INO, "/no", 0o755), wrong: wrong(0, files) }
  }
  const after = (): object => {
    // Room that others made is found when the disk is asked again, and a sync does that.
    const first = store.sync()
    let unlinks = 0
    for (let i = 0; i < removed; i++) unlinks = Math.min(unlinks, store.unlink(ROOT_INO, `/f${i}`))
    return { first, unlinks, put: put("/after", 7), sync: store.sync(), wrong: wrong(removed, made) }
  }
  const tasks = { [FullTask.FILL]: fill, [FullTask.AFTER]: after, [FullTask.VERIFY]: () => ({ wrong: wrong(removed, made) }) }
  try {
    postMessage({ done: tasks[task]() })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
