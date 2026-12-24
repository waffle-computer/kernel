/** The page's calls to the file store in Rust, for one process of the page. That process says who asks. */
import { BLOCK } from "../abi/calls.ts"
import { FileSystem } from "../core-ts/combined/devices.ts"
import { FOLLOW, STAT_BYTES, StatHas } from "../core-ts/combined/core/five.ts"
import type { Kernel } from "../core-ts/combined/kernel/kernel.ts"
import { PAGE_OWNER } from "../core-ts/combined/kernel/layout.ts"
import { FileType, type Stat } from "../core-ts/files/src/store.ts"
import { type CoreModules, RustCore } from "./core.ts"
import { FROM_ROOT, PageCore } from "./page.ts"

/** What a program learns about a file. It gets three times, and not the one of the contents. */
export type FileFacts = Pick<
  Stat,
  "ino" | "volume" | "type" | "mode" | "uid" | "gid" | "nlink" | "size" | "times"
>
/** Where `path_filestat_ext` puts them, in bytes. */
const At = {
  VOLUME: 0,
  INO: 8,
  TYPE: 16,
  LINKS: 24,
  SIZE: 32,
  TIMES: 40,
  HAS: 64,
  MODE: 68,
  UID: 72,
  GID: 76,
} as const
const TIME_WORDS = 6
const WORD_BYTES = 4

export class FilesInRust {
  constructor(
    private readonly core: PageCore,
    private readonly slot: number,
  ) {}

  /** As `Files.stat` with a path from the root. `undefined` when TypeScript has to make the call, with nothing changed. */
  stat(path: string, follow: boolean, into: FileFacts): number | undefined {
    const { core, slot } = this
    const bytes = core.putPath(path)
    const flags = follow ? FOLLOW : 0
    const errno = core.make(slot, ({ runtime_fs }) =>
      runtime_fs.path_filestat_ext(FROM_ROOT, flags, core.path, bytes, core.answer, STAT_BYTES),
    )
    if (errno === undefined || errno === BLOCK) return errno
    if (errno === 0) this.tell(into)
    return -errno
  }
  private tell(into: FileFacts): void {
    const { view, answer } = this.core
    const word = (at: number): number => view.getInt32(answer + at, true)
    into.volume = word(At.VOLUME) - FileSystem.FILES
    into.ino = word(At.INO)
    into.type = word(At.HAS) & StatHas.FIFO ? FileType.FIFO : word(At.TYPE)
    into.nlink = word(At.LINKS)
    into.size = Number(view.getBigInt64(answer + At.SIZE, true))
    into.mode = word(At.MODE)
    into.uid = word(At.UID)
    into.gid = word(At.GID)
    for (let i = 0; i < TIME_WORDS; i++) into.times[i] = word(At.TIMES + i * WORD_BYTES)
  }
}
/**
 * The page's own calls to the file store as root, or `undefined` when the kernel has no core in Rust. The page gets its instance
 * and a process with the first of them. That takes the lock, so it belongs where the calls do, and may throw `LockTaken` too.
 */
export function rootFilesOf(
  kernel: Kernel,
  modules: CoreModules | undefined,
): () => FilesInRust | undefined {
  let files: FilesInRust | undefined
  return () => {
    if (!modules || files) return files
    const slot = kernel.createHost(PAGE_OWNER)
    if (slot < 0) return undefined
    files = new FilesInRust(new PageCore(new RustCore(modules, kernel)), slot)
    return files
  }
}
