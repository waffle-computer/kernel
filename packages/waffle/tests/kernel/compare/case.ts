/** What a case is, and the calls that many of them make. */
import { FdFlag, Open, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import {
  END,
  FIRST_VOLUME,
  PageField,
  PageState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { DupFlag, FOLLOW, Head, Job, NONE, STAT_BYTES } from "../core.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { AT_CWD } from "../world.ts"
import type { Answer, Program } from "./program.ts"

export interface Case {
  /** What was there before the call. */
  readonly prepare?: (p: Program) => unknown
  /** What it answers is compared too. */
  readonly call: (p: Program) => unknown
  /**
   * The Worker of the caller ends for good, with all its programs, and another one clears up. For the end of a process, which
   * is not one change. The caller is then a child of the first process, and everybody else lives in another Worker.
   */
  readonly isLost?: boolean
  /**
   * Rust leaves this call to TypeScript, so the case only shows that nothing is left behind by that. Whoever ports the call
   * takes this away. The comparison fails when it is missing, and when it is no longer true.
   */
  readonly notInRust?: true
}
export type Cases = Readonly<Record<string, Case>>

/** Places in `USERS`. The first one is root. */
export const [ROOT, OWNER, GROUP, STRANGER] = [0, 1, 2, 3] as const
export const CWD = AT_CWD
export const READ = 0x2
export const READ_WRITE = 0x42
interface How {
  readonly flags?: number
  readonly rights?: number
  readonly fdflags?: number
  readonly mode?: number
  readonly dir?: number
  readonly follow?: number
}
/** `p.word()` has the descriptor then. Descriptors are given from 0 on. */
export function open(p: Program, path: string, how: How = {}): Answer {
  const { flags = 0, rights = READ, fdflags = 0, mode = 0o666, dir = CWD, follow = FOLLOW } = how
  return p.call("path_open_mode", dir, follow, path, flags, rights, 0, fdflags, mode)
}
export const CREATE = { flags: Open.CREAT, rights: READ_WRITE } as const
export const stat = (p: Program, path: string, follow: number = FOLLOW): Answer =>
  p.call("path_filestat_ext", CWD, follow, path, STAT_BYTES)
export const unlink = (p: Program, path: string): Answer => p.call("path_unlink_file", CWD, path)
export const close = (p: Program, fd: number): Answer => p.call("fd_close", fd)
export const dup2 = (p: Program, fd: number, target: number): Answer =>
  p.call("fd_dup", fd, target, DupFlag.EXACT)
export const pipe = (p: Program, flags = 0): Answer => p.call("pipe2", undefined, flags)
export const neverWaits = (p: Program, fd: number): Answer =>
  p.call("fd_fdstat_set_flags", fd, FdFlag.NONBLOCK)
export const wait = (p: Program, options: number = WaitOption.EXITED, id = 0): Answer =>
  p.call("waitid", id === 0 ? WaitId.ALL : WaitId.PID, id, options)
/** What `call` does as somebody else. */
export function as(p: Program, caller: Parameters<Program["as"]>[0], call: () => unknown): void {
  const { task } = p
  p.as(caller)
  call()
  p.as(task)
}
/** Another thread of the caller. Answers its row, or `NONE` for one that no Worker has begun. */
export function thread(p: Program, isBegun = true): number {
  const { kernel, task } = p
  kernel.addModule(0, Job.Thread)
  kernel.begin()
  kernel.setIdle(false)
  const number = kernel.spawnThread(task.slot, 0, 0)
  if (number < 0) throw new Error(`no thread: ${number}`)
  task.threaded = true
  if (!isBegun) return NONE
  const slot = kernel.nextJob()
  if (slot === NONE) throw new Error("nobody took the thread")
  kernel.finishJob(slot)
  return slot
}
/** Files in this directory are only in memory. */
export const MEMORY = "/open/d"
export function mountMemory({ world: { files, kernel } }: Program): number {
  const volume = new Volumes(files, kernel.core as RustCore | undefined).mount(MEMORY)
  if (volume <= FIRST_VOLUME) throw new Error(`no volume: ${volume}`)
  return volume
}
/** The disk Worker copies all pages that have changed, so they are off the list and no write may touch them. */
export function freezePages({ world: { files } }: Program): void {
  const { w, at } = files
  for (let page = w[Head.DIRTY_PAGES]!; page !== END;) {
    const row = at.pageTable + page * PageField.WORDS
    w[row + PageField.STATE] = PageState.FROZEN
    page = w[row + PageField.NEXT]!
  }
  w[Head.DIRTY_PAGES] = END
  w[Head.DIRTY_PAGE_COUNT] = 0
}
