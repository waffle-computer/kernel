/**
 * The folder of one run. Everything that a run makes is inside, so removing it is enough.
 *
 * A run holds a lock on a file in its folder. The system drops that lock when the run ends, however it ends. So the next
 * run can tell its own dead folders from those in use, and from everybody else's.
 */
import { dlopen, FFIType } from "bun:ffi"
import { closeSync, existsSync, openSync, readFileSync, renameSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, rmdir, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  checkBrowserTmpdir,
  scratchTemplate,
  SUPERVISED_TMPDIR_LAYOUT,
} from "../../../testing/browser-tmpdir.ts"

const PREFIX = "wk-"
const NAME = /^wk-[A-Za-z0-9]{6}$/
const LOCK = "waffle-kernel-tests.lock"
const REMOVED = { recursive: true, force: true, maxRetries: 5 }
const LOCK_EXCLUSIVE = 2
const LOCK_NO_WAIT = 4
/** Folders in the shared memory file system that the browser supervisor made for this run. */
const SHARED = "shared-memory-folders"
const SHARED_NAME = /^\/dev\/shm\/wb-[A-Za-z0-9]{6}$/
/** A run writes its lock right after it made the folder. */
const EMPTY_FOR_MS = 60_000

const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
})
const lock = (fd: number): boolean => libc.symbols.flock(fd, LOCK_EXCLUSIVE | LOCK_NO_WAIT) === 0

export interface RunFolder {
  readonly path: string
  /** Removes it, but for these of its files. Those stay until the next run, which finds the folder dead. */
  remove(kept?: readonly string[]): Promise<void>
}

export async function makeRunFolder(): Promise<RunFolder> {
  const template = scratchTemplate(PREFIX, { layout: SUPERVISED_TMPDIR_LAYOUT })
  await mkdir(dirname(template), { recursive: true })
  await removeDead(dirname(template))
  const path = await mkdtemp(template)
  try {
    await checkBrowserTmpdir(
      path,
      process.env.STORAGE_SCRATCH_ROOT,
      PREFIX,
      SUPERVISED_TMPDIR_LAYOUT,
    )
  } catch (error) {
    await rmdir(path)
    throw error
  }
  // The file gets its name once it is locked, so nobody finds it unlocked while this run lives.
  const early = join(path, "early")
  const fd = openSync(early, "w")
  if (!lock(fd)) throw new Error(`cannot lock ${early}`)
  renameSync(early, join(path, LOCK))
  return {
    path,
    async remove(kept = []) {
      if (kept.length === 0) await rm(path, REMOVED)
      else await removeOthers(path, kept.concat(join(path, LOCK)))
      closeSync(fd)
    },
  }
}

async function removeOthers(path: string, kept: readonly string[]): Promise<void> {
  for (const name of await readdir(path)) {
    const file = join(path, name)
    if (!kept.includes(file)) await rm(file, REMOVED)
  }
}

/** A part of the run notes the folder that its supervisor made outside, in case both are killed. */
export const sharedMemoryNote = (run: string): string => join(run, SHARED)

/** Removes what killed runs have left, and ends their browsers. Answers the folders that were removed. */
async function removeDead(root: string): Promise<string[]> {
  const removed: string[] = []
  for (const name of await readdir(root)) {
    if (NAME.test(name) && (await removeIfDead(join(root, name)))) removed.push(join(root, name))
  }
  return removed
}

async function removeIfDead(path: string): Promise<boolean> {
  if ((await stat(path).catch(() => undefined))?.uid !== process.getuid?.()) return false
  const file = join(path, LOCK)
  if (!existsSync(file)) return removeIfEmpty(path)
  let fd: number
  try {
    fd = openSync(file, "r")
  } catch {
    // Another run removes it at this moment, or it is somebody else's.
    return false
  }
  try {
    if (!lock(fd)) return false
    await endProcessesOf(path)
    for (const shared of sharedFoldersOf(path)) await rm(shared, { recursive: true, force: true })
    await rm(path, REMOVED)
    return true
  } finally {
    closeSync(fd)
  }
}

/** A run that was killed before it had its lock leaves an empty folder. `rmdir` removes no other. */
async function removeIfEmpty(path: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(path)
    if (Date.now() - mtimeMs < EMPTY_FOR_MS) return false
    await rmdir(path)
    return true
  } catch {
    return false
  }
}

function sharedFoldersOf(path: string): string[] {
  const note = sharedMemoryNote(path)
  if (!existsSync(note)) return []
  return readFileSync(note, "utf8")
    .split("\n")
    .filter((line) => SHARED_NAME.test(line))
}

/** Processes with the folder's name in their command line, which is random, and all that they have started. */
export async function processesOf(path: string): Promise<number[]> {
  const listing = await new Response(
    Bun.spawn(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="], { stderr: "ignore" }).stdout,
  ).text()
  const parents = new Map<number, number>()
  const found = new Set<number>()
  for (const line of listing.split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/, 2).map(Number) as [number, number]
    if (pid === process.pid) continue
    parents.set(pid, parent)
    if (line.includes(path)) found.add(pid)
  }
  return withChildren(found, parents)
}
function withChildren(found: Set<number>, parents: ReadonlyMap<number, number>): number[] {
  for (let count = 0; count < found.size;) {
    count = found.size
    for (const [pid, parent] of parents) if (found.has(parent)) found.add(pid)
  }
  return Array.from(found)
}

async function endProcessesOf(path: string): Promise<void> {
  for (const pid of await processesOf(path)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // It has ended by itself.
    }
  }
}
