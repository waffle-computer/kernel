/** What Workers do with files beside their changes. Each of these calls takes the lock by itself, some of them several times. */
import { Condemned } from "../../../../kernel/tables/process.ts"
import { HandleField as H, MAX_FILES } from "../../../kernel/core.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { nextTurn } from "../../../../kernel/tables/sleep.ts"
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
export function installProgram(alone: WasmAlone | undefined): void {
  const scene = fileSceneOf(PAGES_WORKER, alone)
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
const handleWord = (w: Int32Array, handle: number, field: number): number =>
  w[AT.handle + handle * H.WORDS + field]!
/**
 * All that are open. A Worker closes whatever it opens, so none is left. For a handle that is no program's, the store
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
