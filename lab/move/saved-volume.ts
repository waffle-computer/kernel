/**
 * A saved volume under the step-2 driver (`store-driver.ts`), for the test that goes back from the new kernel (`back.ts`).
 * It runs in main's file Worker, and the disk Worker is the one of the new kernel. The driver answers at once and never
 * waits for the disk. So everything is brought into memory first, which is far too much for a real page.
 */
import type { DiskSetup, FromDisk } from "../combined/disk-worker.ts"
import { Files } from "../combined/files.ts"
import { PAGE_OWNER, ROOT_UID, USER } from "../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { fileState, letGo } from "../files/src/shared/disk-hold.ts"
import { isSaved } from "../files/src/shared/disk-state.ts"
import { FileState, MEMORY_PLACES } from "../files/src/shared/layout.ts"
import { KeptLock } from "../files/src/shared/web-locks.ts"
import { FileType, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { BACK_CHANNEL, BACK_VOLUME, BackMessage } from "./back-names.ts"

/** Nothing leaves memory until half of the pages are in use. */
const PAGES = 32_768
const ROWS = 16_384
const CHUNK_BYTES = 1 << 20
const LOOK_MS = 5
const SAVE_MS = 20_000
/** `back.sh` can turn it off, to show what happens then. */
const DROPS_PROGRAMS = true
const DOTS: ReadonlySet<string> = new Set([".", ".."])

export async function openSaved(): Promise<Files> {
  const at = kernelLayout({ pages: PAGES, rows: ROWS })
  const memory = newMemory(at)
  const lock = new KeptLock(navigator.locks, `step-2-${crypto.randomUUID()}`)
  await lock.held
  await startDisk({ memory, at, name: BACK_VOLUME, life: lock.name, pageLock: lock.name, places: MEMORY_PLACES })
  const files = new Files(memory, at, PAGE_OWNER + 1)
  await giveWay(files, "")
  await load(files, "")
  const channel = new BroadcastChannel(BACK_CHANNEL)
  channel.onmessage = async ({ data }: MessageEvent<BackMessage>) => {
    if (data === BackMessage.SAVE) channel.postMessage((await save(files)) ? BackMessage.SAVED : BackMessage.LOST)
  }
  return files
}
async function startDisk(setup: DiskSetup): Promise<void> {
  const worker = new Worker("/disk-worker.js", { type: "module" })
  const answer = await new Promise<FromDisk>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<FromDisk>) => resolve(data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(setup)
  })
  if (!("ready" in answer)) throw new Error(`the volume does not open: ${JSON.stringify(answer)}`)
  worker.onmessage = ({ data }: MessageEvent<FromDisk>) => console.error("disk Worker:", JSON.stringify(data))
}
async function must(files: Files, what: string, work: () => number): Promise<number> {
  const result = await files.patient(work)
  if (result < 0) throw new Error(`${what}: ${result}`)
  return result
}
async function pathsIn(files: Files, directory: string): Promise<readonly string[]> {
  let names: string[] = []
  await must(files, directory, () => {
    const found = files.namesIn(directory || "/")
    if (typeof found === "number") return found
    names = found
    return 0
  })
  return names.filter((name) => !DOTS.has(name)).map((name) => `${directory}/${name}`)
}
/**
 * The programs that the new kernel has put there go. This release brings its own, and may refuse to start when something
 * else is at their paths. What a program or a user has written to stays. So does another name that a user has given to a
 * program, and such a name is in a directory where no program has only one.
 */
async function withoutPrograms(files: Files, directory: string, paths: readonly string[]): Promise<readonly string[]> {
  if (!DROPS_PROGRAMS) return paths
  const stat = newStat()
  const programs: string[] = []
  let isTheirs = false
  for (const path of paths) await must(files, path, () => {
    // This also brings its row, if that is still on the disk.
    const errno = files.stat(ROOT_INO, path, false, stat)
    if (errno !== 0 || !files.isImageFile(path)) return errno
    programs.push(path)
    isTheirs ||= stat.nlink === 1
    return 0
  })
  if (!isTheirs) return paths
  for (const path of programs) await must(files, path, () => files.unlink(ROOT_INO, path))
  await giveWay(files, directory)
  const gone = new Set(programs)
  return paths.filter((path) => !gone.has(path))
}
/**
 * Today's page is user 1000, and `/` belongs to that user. The new kernel makes `/` and the directories of its programs
 * for root, so this page could not put its own there. Other files of root stay root's, such as Waffle OS's programs.
 */
async function giveWay(files: Files, directory: string): Promise<void> {
  for (let path = directory; ; path = path.slice(0, path.lastIndexOf("/"))) {
    await must(files, path, () => {
      files.actFor(ROOT_UID, ROOT_UID)
      return files.chown(ROOT_INO, path || "/", USER, USER)
    })
    if (path === "") return
  }
}
/** The names, rows and contents of a directory and all below it. */
async function load(files: Files, directory: string): Promise<void> {
  const stat = newStat()
  for (const path of await withoutPrograms(files, directory, await pathsIn(files, directory))) {
    await must(files, path, () => files.stat(ROOT_INO, path, false, stat))
    if (stat.type === FileType.DIR) await load(files, path)
    if (stat.type === FileType.FILE && stat.aux === 0) await loadBytes(files, path)
  }
}
async function loadBytes(files: Files, path: string): Promise<void> {
  const handle = await must(files, path, () => files.open(ROOT_INO, path, OpenFlag.READ, 0))
  const into = new Uint8Array(CHUNK_BYTES)
  let read = 1
  for (let at = 0; read > 0; at += read) read = await must(files, path, () => files.read(handle, into, at))
  await must(files, path, () => files.close(handle))
}
/** Whether everything is on disk and the file closed, so that another kernel can open it. */
async function save({ w }: Files): Promise<boolean> {
  letGo(w)
  const end = performance.now() + SAVE_MS
  while (fileState(w) !== FileState.CLOSED && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
  return fileState(w) === FileState.CLOSED && isSaved(w)
}
