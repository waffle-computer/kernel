/** A small memory that a full disk keeps full, so a page that comes for a call pushes others out. */
import { Open } from "../../../kernel/abi/wire.ts"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { Cold } from "./cold.ts"
import type { Findings } from "./findings.ts"
import { BUFFER, Program } from "./program.ts"
import { chmod, open } from "./programs.ts"

const PAGE_BYTES = 4096
const WASM_PAGE = 65_536
/** In a small memory where this is not a quarter, the disk Worker lets everything go that can leave whenever it brings something. */
export const [SMALL, FEW_LEFT] = [128, 20]
/** No case here waits as often. */
const TOO_OFTEN = 400
/** Each page of a file has bytes of its own. */
export const markOf = (page: number): number => 1 + (page % 250)
/**
 * A program with a file of which only the disk has the pages, each in a place of its own. The rest of memory is full of what a full
 * disk doesn't take, but for `left` pages. In memory the file is in a volume that is never saved.
 */
export function crowded(
  f: Findings,
  count: number,
  left: number,
  isInMemory = false,
  source?: Uint8Array,
) {
  const cold = new Cold(f, { pages: SMALL })
  const { h, near, words } = cold
  if (isInMemory) h.world.root.mount("/open/d", SMALL)
  const path = "/open/d/pieces"
  const fd = cold.try(() => open(h, path, Open.CREAT))
  if (source) cold.gives("allow execution", () => chmod(h, path, 0o755), 0)
  const other = cold.try(() => open(h, "/open/other", Open.CREAT))
  const program = new Program(h, Math.ceil((BUFFER + (count + 1) * PAGE_BYTES) / WASM_PAGE))
  const waits = { count: 0 }
  program.onPark = () => {
    if (++waits.count > TOO_OFTEN) throw new Error("it asks for ever")
    cold.serve()
  }
  const writes = (to: number, page: number): number | undefined => {
    const at = page * PAGE_BYTES
    const part = to === fd ? source?.subarray(at, at + PAGE_BYTES) : undefined
    if (part) program.bytes.set(part, BUFFER)
    else program.bytes.fill(markOf(page), BUFFER, BUFFER + PAGE_BYTES)
    program.list([BUFFER, part?.length ?? PAGE_BYTES])
    return program.writeAt(to, page * PAGE_BYTES)
  }
  // From the end to the start, so that no page lies behind the one before it.
  for (let page = count - 1; page >= 0; page--) {
    f.equal(`page ${page}`, writes(fd, page), 0)
    near.disk.commit()
  }
  near.forget()
  cold.file.isDiskFull = true
  for (let page = 0; words[Head.PAGES_LEFT]! > left && writes(other, page) === 0; page++);
  waits.count = 0
  return { cold, program, fd, waits, path }
}
export type Crowded = ReturnType<typeof crowded>

/** The disk Worker answers, and has done what nobody waits for before the program runs again. */
export function servesAndRests({ cold }: Crowded): void {
  cold.serve()
  cold.near.disk.step()
}
/** Whether this page of the file is in memory. It is one of those that the row of the file names. */
export function isThere({ cold: { h }, path }: Crowded, page: number): boolean {
  const { at, store } = h.world
  return store[at.inode + h.world.rowOf(path) * InodeField.WORDS + InodeField.DIRECT + page]! > 0
}
export function firstWrong(program: Program, count: number, want: (at: number) => number): number {
  return program.bytes.subarray(BUFFER, BUFFER + count).findIndex((byte, at) => byte !== want(at))
}
