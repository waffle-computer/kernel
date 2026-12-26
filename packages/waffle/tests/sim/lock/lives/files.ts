/** What Workers do with files beside their changes. Each of these calls takes the lock by itself, some of them several times. */
import {
  Condemned,
  Files,
  HandleField as H,
  MAX_FILES,
  newStat,
  nextTurn,
  OpenFlag,
  PAGE_OWNER,
  ROOT_INO,
  StoreErrno,
} from "../../../kernel/core.ts"
import type { Context } from "../../threads.ts"
import { AT } from "../tables.ts"
import { type Life, type LivesPlan, N } from "./plan.ts"
import type { Kept } from "./rules.ts"

const [PROGRAM, MISSING] = ["/program", "/missing"] as const
/** Two open files without a name, as a program has them that nobody else shall find. Each has a page, which is free again after it. */
const NAMELESS = 2
const CONTENTS = new Uint8Array(100).fill(7)

/** The file that Workers bring a program from. */
export function installProgram(memory: SharedArrayBuffer): void {
  const files = new Files(memory, AT, PAGE_OWNER + 1)
  const handle = files.open(ROOT_INO, PROGRAM, OpenFlag.CREAT | OpenFlag.WRITE, 0o755)
  if (handle <= 0 || files.write(handle, CONTENTS, 0) !== CONTENTS.length)
    throw new Error("no program")
  files.close(handle)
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
