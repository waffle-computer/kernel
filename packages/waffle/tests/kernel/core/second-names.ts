/**
 * Who may give a file another name: its owner, root, and whoever may read and write it anyway, as on Linux. Both cores ask, on
 * every way to the file. TypeScript also answers for Rust when a path leads through `/proc`, or while somebody watches files. In a
 * process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/second-names.ts [CASE...]`.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, hearOf, runCases } from "./findings.ts"
import { link, symlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

const [ROOT, OWNER, STRANGER] = [0, 1, 3] as const
const { ACCES, PERM, XDEV } = StoreErrno
/** Files of root that a stranger could write, but for what their modes say besides. */
const MADE = [
  ["/open/set-user", 0o4777],
  ["/open/set-group", 0o2676],
  ["/open/group-only", 0o2666],
] as const
const FILES = [
  [OWNER, "/home/u/ro", 0],
  [STRANGER, "/open/a", 0],
  // Nobody can run it as the group, so for that this bit says nothing.
  [STRANGER, "/open/group-only", 0],
  [STRANGER, "/etc/passwd", PERM],
  [STRANGER, "/open/set-user", PERM],
  [STRANGER, "/open/set-group", PERM],
  [STRANGER, "/dev/null", PERM],
  [ROOT, "/etc/shadow", 0],
  [ROOT, "/open/set-user", 0],
] as const

type Give = (h: Hand, path: string, to: string) => number
const byPath: Give = (h, path, to) => link(h, path, to)
const throughDescriptor: Give = (h, path, to) => {
  const fd = h.open(path, { flags: Open.PATH })
  return link(h, `/proc/self/fd/${fd}`, to, FOLLOW)
}
const throughFolder: Give = (h, path, to) => {
  const cut = path.lastIndexOf("/")
  const fd = h.open(path.slice(0, cut), { flags: Open.PATH | Open.DIRECTORY })
  return link(h, `/proc/self/fd/${fd}${path.slice(cut)}`, to)
}

function start(isWatched: boolean): Hand {
  const h = new Hand(false)
  h.addProc()
  for (const [path, mode] of MADE) {
    h.world.five.close(h.open(path, { flags: Open.CREAT, write: true }))
    h.chmod(path, mode)
  }
  symlink(h, "a", "/open/way")
  if (isWatched) hearOf(h, Change.CREATED)
  return h
}
function tryAll(f: Findings, give: Give, isWatched = false): void {
  const h = start(isWatched)
  for (const [user, path, want] of FILES) {
    const said = `${path} for user ${user}`
    const { nlink } = h.as(ROOT).look(path)
    f.equal(said, give(h.as(user), path, `/open/${user}${path.length}`), want)
    const more = want === 0 ? 1 : 0
    f.equal(`the names, ${said}`, h.as(ROOT).look(path).nlink, nlink + more)
  }
  h.as(STRANGER)
  h.world.root.mount("/open/d")
  f.equal("on another volume", give(h, "/etc/passwd", "/open/d/c"), XDEV)
  f.equal("the directory is asked last", give(h, "/etc/passwd", "/etc/other"), PERM)
  f.equal("and it says no", give(h, "/open/a", "/etc/other"), ACCES)
  f.isWhole(h)
}

const cases: Cases = {
  "by its path": (f) => tryAll(f, byPath),
  "by its path, while somebody watches": (f) => tryAll(f, byPath, true),
  "through its descriptor": (f) => tryAll(f, throughDescriptor),
  "through its descriptor, while somebody watches": (f) => tryAll(f, throughDescriptor, true),
  "through the descriptor of its directory": (f) => tryAll(f, throughFolder),
  "a link of somebody else gets no other name"(f) {
    for (const isWatched of [false, true]) {
      const h = start(isWatched)
      f.equal("a stranger", link(h.as(STRANGER), "/open/way", "/open/c"), PERM)
      f.equal("root", link(h.as(ROOT), "/open/way", "/open/c"), 0)
      f.isWhole(h)
    }
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
