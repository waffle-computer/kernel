/** Adds the folder to the core in Rust. */
import { Guest } from "../../../abi/wire.ts"
import type { Joined, RustCore } from "../../../core.ts"
import { Answer } from "../../../core/shared-numbers.ts"
import { Changes } from "../changes.ts"
import { HeldFiles } from "../files.ts"
import type { OpenFiles } from "../open-files.ts"
import { openOften, Opening } from "../opening.ts"
import { Paths } from "../paths.ts"
import type { Called } from "./called.ts"
import { CoreInRust } from "./core.ts"
import { enter, fileCalls, pathOfWorkingIn } from "./file-calls.ts"
import { putInFront } from "./in-front.ts"
import { type Folder, pathCalls } from "./path-calls.ts"

/** So many bytes count as another call of the program. */
const BYTES_PER_CALL_BITS = 14

export function addCalls(core: RustCore, open: OpenFiles): void {
  const own = new CoreInRust(core)
  const paths = new Paths(open, own)
  const folder: Folder = {
    core: own,
    paths,
    held: new HeldFiles(open, own),
    opening: new Opening(open, own),
    changes: new Changes(open.computer),
  }
  addToHost(core, folder)
  core.inFolder = (slow, joined) => {
    const program = new Program(core, joined)
    const files = fileCalls(program, folder)
    const calls = { ...pathCalls(program, folder), ...files.calls }
    putInFront(slow, calls, joined.broken)
    return files.openFile
  }
}

class Program implements Called {
  readonly guest = new Guest()
  private isBound = false
  constructor(
    private readonly core: RustCore,
    private readonly joined: Joined,
  ) {}
  begin(): number {
    this.bind()
    this.guest.follow()
    return this.joined.slot()
  }
  /** Not before its first call. Until then nobody knows how many pages of the memory it counts as its own. */
  private bind(): void {
    if (this.isBound) return
    const { memory, pages } = this.joined
    this.guest.bind(memory, undefined, {
      get value() {
        return pages()
      },
    })
    this.isBound = true
  }
  moves(bytes: number): void {
    this.core.spend(bytes >> BYTES_PER_CALL_BITS)
  }
}

/** What the host does for a child that runs no program yet goes past the bridge. */
function addToHost(core: RustCore, folder: Folder): void {
  const { core: own, opening, paths } = folder
  const open = core.open.bind(core)
  core.open = (slot, path, how, by) => {
    const { access, fdFlags, flags, follow, mode } = how
    const order = { oflags: flags, access, fdflags: fdFlags, mode }
    const ask = (next: string): number | undefined => open(slot, next, how, by)
    return openOften(order, () =>
      paths.through<number | undefined>(slot, path, ask, opening.file(order, follow)),
    )
  }
  const chdir = core.chdir.bind(core)
  core.chdir = (slot, path, by) =>
    paths.through<number | undefined>(
      slot,
      path,
      (next) => chdir(slot, next, by),
      opening.directory,
    )
  const fchdir = core.fchdir.bind(core)
  core.fchdir = (slot, fd) => {
    for (;;) {
      const answer = fchdir(slot, fd)
      if (answer !== Answer.OUTSIDE) return answer
      const at = own.heldAt(slot, fd)
      if (at) return enter(folder, at)
    }
  }
  const getcwd = core.getcwd.bind(core)
  core.getcwd = (slot) => {
    for (;;) {
      const path = getcwd(slot)
      if (path !== Answer.OUTSIDE) return path
      const inFolder = pathOfWorkingIn(folder, slot)
      // Another thread may have left the folder meanwhile.
      if (inFolder !== undefined) return inFolder
    }
  }
}
