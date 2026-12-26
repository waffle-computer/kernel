/** What Workers do with files beside their changes. Each of these calls takes the lock by itself, some of them several times. */
import {
  Condemned,
  type Files,
  HandleField as H,
  MAX_FILES,
  newStat,
  nextTurn,
  OpenFlag,
  ROOT_INO,
  StoreErrno,
} from "../../../kernel/core.ts"
import { fileSceneOf } from "../../parts/file-scene.ts"
import { PAGES_WORKER } from "../../parts/tables.ts"
import type { Context, WasmAlone } from "../../threads.ts"
import { type Life, type LivesPlan, N } from "./plan.ts"
import type { Kept } from "./rules.ts"

const [PROGRAM, MISSING] = ["/program", "/missing"] as const
/** Two open files without a name, as a program has them that nobody else shall find. Each has a page, which is free again after it. */
const NAMELESS = 2
const CONTENTS = new Uint8Array(100).fill(7)

/** The file that Workers bring a program from. A process of the page writes it, and has ended before anybody starts. */
export function installProgram(memory: SharedArrayBuffer, alone: WasmAlone | undefined): void {
  const scene = fileSceneOf(memory, PAGES_WORKER, alone)
  const host = scene.host()
  const fd = scene.open(host, PROGRAM)
  scene.write(host, fd, CONTENTS)
  scene.close(host, fd)
  scene.end(host)
}
/** Whether a call was refused because there is no room, which is no fault. Whoever ended in the middle may still have some. */
function isFull(result: number): boolean {
  if (result === -StoreErrno.NOSPC || result === -StoreErrno.NFILE) return true
  if (result < 0) throw new Error(`refused with ${result}`)
  return false
}
/** They are closed in the change that comes after this. */
export function openNameless(files: Files, me: number): readonly number[] {
  const handles: number[] = []
  for (let i = 0; i < NAMELESS; i++) {
    const path = `/${me}-${i}`
    const handle = files.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o600)
    if (isFull(handle)) break
    if (files.unlink(ROOT_INO, path) !== 0) throw new Error(`${path} keeps its name`)
    handles.push(handle)
    if (!isFull(files.write(handle, CONTENTS, 0))) emptyInSteps(files, handle)
  }
  return handles
}
/** As the kernel empties a long file. It gives the lock back between two steps, and a handle of its own keeps the file meanwhile. */
function emptyInSteps(files: Files, handle: number): void {
  // Not the number that `fstat` tells, which is that of the file and not of its row.
  const row = handleWord(files, handle, H.INODE)
  files.begin()
  if (files.keep(row) === 0) return void files.abort(0)
  files.emptyRest(row)
  files.endKeeping()
}
const handleWord = (files: Files, handle: number, field: number): number =>
  files.w[files.at.handle + handle * H.WORDS + field]!
/**
 * Handles of that kind that are open. For a handle that is no program's, the store has the row of a file that doesn't exist: that of
 * the Worker, counted from the last file on.
 */
export const keptIn = (files: Files): readonly Kept[] =>
  files
    .handles()
    .filter(({ handle }) => (handleWord(files, handle, H.FLAGS) & OpenFlag.QUIET) !== 0)
    .map(({ handle, row }) => ({ handle, worker: row - MAX_FILES }))
/** As the host does it for a program: it opens the file, looks at it and closes it later. It asks again until it need not wait. */
async function openAndClose(files: Files): Promise<void> {
  const handle = await files.patient(() => files.open(ROOT_INO, PROGRAM, OpenFlag.PATH, 0))
  if (isFull(handle)) return
  files.fstat(handle, newStat())
  await nextTurn()
  await files.patient(() => files.close(handle))
}
async function seek(files: Files): Promise<void> {
  const found = await files.patient(() => files.open(ROOT_INO, MISSING, OpenFlag.PATH, 0))
  if (found !== -StoreErrno.NOENT) throw new Error(`${MISSING} is there: ${found}`)
}
/** So many times, or until this Worker hears that it has to stop. */
export async function bringPrograms(
  files: Files,
  { loads = 0, seeks }: Life,
  { note, wasEnded }: Context<LivesPlan>,
): Promise<void> {
  try {
    for (let i = 0; i < loads; i++) {
      if (seeks) await seek(files)
      await openAndClose(files)
      await nextTurn()
    }
  } catch (error) {
    if (wasEnded(error)) return
    if (!(error instanceof Condemned)) throw error
    note(N.STOPPED)
  }
  note(N.LOADED)
}
