/** What Workers do with files beside their changes. Each of these calls takes the lock by itself, some of them several times. */
import { Condemned } from "../../../../kernel/tables/process.ts"
import { type Files, HandleField as H, MAX_FILES } from "../../../kernel/core.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import {
  newStat,
  OpenFlag,
  ROOT_INO,
  Errno as StoreErrno,
} from "../../../../kernel/tables/files.ts"
import { nextTurn } from "../../../../kernel/tables/sleep.ts"
import { Waiter } from "../../../../kernel/worker/task/unfinished.ts"
import { fileSceneOf } from "../../parts/file-scene.ts"
import { PAGES_WORKER } from "../../parts/tables.ts"
import type { Context, WasmAlone } from "../../threads.ts"
import { AT, storeWords } from "../tables.ts"
import type { Closes } from "../tidy.ts"
import { type Life, type LivesPlan, N } from "./plan.ts"
import type { Kept } from "./rules.ts"

export const [PROGRAM, MISSING] = ["/program", "/missing"] as const
/** Two open files without a name, as a program has them that nobody else shall find. Each has a page, which is free again after it. */
export const NAMELESS = 2
export const CONTENTS = new Uint8Array(100).fill(7)

/** The file that Workers bring a program from. A process of the page writes it, and has ended before anybody starts. */
export function installProgram(memory: SharedArrayBuffer, alone: WasmAlone | undefined): void {
  const scene = fileSceneOf(memory, PAGES_WORKER, alone)
  const host = scene.host()
  const fd = scene.open(host, PROGRAM)
  scene.write(host, fd, CONTENTS)
  scene.close(host, fd)
  scene.end(host)
}
export interface WorkerFiles extends Closes {
  /** So many as there is room for. They are closed in the change that comes after this. */
  openNameless(me: number): readonly number[]
  /** As the host does it for a program: it opens the file, looks at it and closes it later. */
  openAndClose(): Promise<void>
  /** Looks for a program that is not there. */
  seek(): Promise<void>
}
/** Whether a call was refused because there is no room, which is no fault. Whoever ended in the middle may still have some. */
function isFull(result: number): boolean {
  if (result === -StoreErrno.NOSPC || result === -StoreErrno.NFILE) return true
  if (result < 0) throw new Error(`refused with ${result}`)
  return false
}
export class FilesInTypeScript implements WorkerFiles {
  constructor(readonly files: Files) {}
  openNameless(me: number): readonly number[] {
    const { files } = this
    const handles: number[] = []
    for (let i = 0; i < NAMELESS; i++) {
      const path = `/${me}-${i}`
      const handle = files.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o600)
      if (isFull(handle)) break
      if (files.unlink(ROOT_INO, path) !== 0) throw new Error(`${path} keeps its name`)
      handles.push(handle)
      if (!isFull(files.write(handle, CONTENTS, 0))) this.emptyInSteps(handle)
    }
    return handles
  }
  /** As the kernel empties a long file. It gives the lock back between two steps, and a handle of its own keeps the file meanwhile. */
  private emptyInSteps(handle: number): void {
    const { files } = this
    // Not the number that `fstat` tells, which is that of the file and not of its row.
    const row = handleWord(files.w, handle, H.INODE)
    files.begin()
    if (files.keep(row) === 0) return void files.abort(0)
    files.emptyRest(row)
    files.endKeeping()
  }
  /** It asks again until it need not wait. */
  async openAndClose(): Promise<void> {
    const { files } = this
    const handle = await files.patient(() => files.open(ROOT_INO, PROGRAM, OpenFlag.PATH, 0))
    if (isFull(handle)) return
    files.fstat(handle, newStat())
    await nextTurn()
    await files.patient(() => files.close(handle))
  }
  async seek(): Promise<void> {
    const { files } = this
    const found = await files.patient(() => files.open(ROOT_INO, MISSING, OpenFlag.PATH, 0))
    if (found !== -StoreErrno.NOENT) throw new Error(`${MISSING} is there: ${found}`)
  }
  closeKept(): void {
    this.files.closeKept()
  }
  /** Nobody waits in a call that broke down. */
  endWait(): void {
    this.files.waiter = Waiter.NOBODY
  }
}
const handleWord = (w: Int32Array, handle: number, field: number): number =>
  w[AT.handle + handle * H.WORDS + field]!
/** Handles that a call has made only for itself. */
export function keptIn(memory: SharedArrayBuffer): readonly Kept[] {
  const w = storeWords(memory)
  return openIn(memory).filter(
    ({ handle }) => (handleWord(w, handle, H.FLAGS) & OpenFlag.QUIET) !== 0,
  )
}
/**
 * All of them. With the core in Rust a Worker closes whatever it opens, so none is left. For a handle that is no program's, the store
 * has the row of a file that doesn't exist: that of the Worker, counted from the last file on. It is written down as one more.
 */
export function openIn(memory: SharedArrayBuffer): readonly Kept[] {
  const w = storeWords(memory)
  // No handle has the number 0.
  return Array.from({ length: w[Head.HANDLE_HIGH]! }, (_, handle) => handle)
    .filter((handle) => handle > 0 && handleWord(w, handle, H.INODE) !== 0)
    .map((handle) => ({ handle, worker: handleWord(w, handle, H.OWNER) - 1 - MAX_FILES }))
}
/** So many times, or until this Worker hears that it has to stop. */
export async function bringPrograms(
  files: WorkerFiles,
  { loads = 0, seeks }: Life,
  { note, wasEnded }: Context<LivesPlan>,
): Promise<void> {
  try {
    for (let i = 0; i < loads; i++) {
      if (seeks) await files.seek()
      await files.openAndClose()
      await nextTurn()
    }
  } catch (error) {
    if (wasEnded(error)) return
    if (!(error instanceof Condemned)) throw error
    note(N.STOPPED)
  }
  note(N.LOADED)
}
