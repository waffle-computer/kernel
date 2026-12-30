/**
 * What the walk of the kernel's core has to answer when a path leads into a directory whose files are not in the tables, such as a
 * folder of the computer in Node: where it left the tables, and what is left of the path. Whoever knows those files goes on there.
 */
import { requiredVolumes } from "./volume-calls.ts"
import { ENOTSUP, FT_DIR } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Making } from "../../../kernel/core/making.ts"
import type { Arrived } from "../../../kernel/node/folder/core.ts"
import { CoreInRust, FIRST, SECOND, SINGLE } from "../../../kernel/node/folder/in-rust/core.ts"
import {
  handleOf,
  isUntold,
  KIND,
  lockOf,
  note,
} from "../../../kernel/node/folder/in-typescript/rows.ts"
import { Access, F, FILE_ACCESS } from "../../../kernel/tables/layout.ts"
import type { Kernel, RustCore } from "../core.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { modules } from "../../../kernel/modules.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { MountField } from "../../../kernel/tables/store.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import type { Root } from "../callers.ts"
import type { World } from "../world.ts"

/** Here the files are elsewhere. */
export const FOLDER = "/open/d"
/** Where a path begins: in the usual directory, or in one that is somewhere in the folder. */
export const Start = { ROOT: "root", OPEN: "/open", IN_FOLDER: "in the folder" } as const
export type Start = (typeof Start)[keyof typeof Start]
export interface PathCase {
  readonly path: string
  /** What is left of it. */
  readonly rest: string
  readonly start?: Start
  /** The place in the folder where it goes on. Without one that is the folder itself. */
  readonly from?: "start" | "cwd" | "fd"
}

export const LINKS: Readonly<Record<string, string>> = {
  "/to": FOLDER,
  "/in": `${FOLDER}/x`,
  "/again": "in",
  "/open/round": "d/../d/y",
  "/tocwd": "/proc/self/cwd",
}
/** With a name behind the last one, which is what a call that only looks something up asks. */
export const PATHS: readonly PathCase[] = [
  { path: FOLDER, rest: "" },
  { path: `${FOLDER}/`, rest: "/" },
  { path: `${FOLDER}/a/b`, rest: "/a/b" },
  { path: `/open//d//a/`, rest: "//a/" },
  { path: `${FOLDER}/.`, rest: "/." },
  // Only whoever knows the folder knows whether there is an `a` above which this is.
  { path: `${FOLDER}/a/../../a`, rest: "/a/../../a" },
  { path: `${FOLDER}/..`, rest: "/.." },
  { path: "d/a", start: Start.OPEN, rest: "/a" },
  { path: "../open/d", start: Start.OPEN, rest: "" },
  { path: "/to", rest: "" },
  { path: "/to/a", rest: "/a" },
  { path: "/in", rest: "/x" },
  { path: "/in/", rest: "/x/" },
  { path: "/again/y/z", rest: "/x/y/z" },
  { path: "/open/round/z", rest: "/../d/y/z" },
  { path: "a/../b", start: Start.IN_FOLDER, from: "start", rest: "a/../b" },
  { path: "..", start: Start.IN_FOLDER, from: "start", rest: ".." },
  { path: ".", start: Start.IN_FOLDER, from: "start", rest: "." },
  { path: `${FOLDER}/a`, start: Start.IN_FOLDER, rest: "/a" },
  { path: "/proc/self/cwd", from: "cwd", rest: "" },
  { path: "/proc/self/cwd/", from: "cwd", rest: "/" },
  { path: "/proc/self/cwd/../a", from: "cwd", rest: "/../a" },
  { path: "/tocwd/a", from: "cwd", rest: "/a" },
  { path: "/proc/self/fd/3", from: "fd", rest: "" },
  { path: "/proc/self/fd/3/a", from: "fd", rest: "/a" },
]
/** The same for a call that wants the directory of the last name. */
export const PARENTS: readonly PathCase[] = [
  { path: `${FOLDER}/new`, rest: "/new" },
  { path: `${FOLDER}/a/new/`, rest: "/a/new/" },
  { path: `${FOLDER}//new`, rest: "//new" },
  { path: "d/new", start: Start.OPEN, rest: "/new" },
  { path: "/to/new", rest: "/new" },
  { path: "/in/new", rest: "/x/new" },
  { path: "/to/../new", rest: "/../new" },
  { path: "new", start: Start.IN_FOLDER, from: "start", rest: "new" },
  { path: "../new", start: Start.IN_FOLDER, from: "start", rest: "../new" },
  { path: "/proc/self/cwd/new", from: "cwd", rest: "/new" },
]

/** The files of the computer that a test has told of being closed, by their tickets. Whoever looks at it empties it before. */
export const told: number[] = []
/**
 * The kind of open files that whoever knows the folder adds, as `kindFor` in `kernel/node/folder/in-typescript/file-calls.ts` does. Its handle is one of the
 * folder itself, so nobody can unmount it. `closed` hears of each file that nobody has any more.
 */
export function addKind(
  kernel: Kernel,
  closed = (ticket: number): void => void told.push(ticket),
): void {
  // The core in Rust says it after the lock, and the one in TypeScript under it.
  kernel.onClosedInFolder = (ticket) => {
    closed(ticket)
    return 0
  }
  kernel.types[Kind.FOLDER] = {
    readiness: (_, want) =>
      (want & Access.Read ? Ready.In : 0) | (want & Access.Write ? Ready.Out : 0),
    watch: () => {},
    closed: (file) => closed(kernel.fileWord(file, F.Aux)),
    handleOf: (file) => handleOf(kernel, file),
    inodeOf: (file) => lockOf(kernel, file),
    isUntold: (file) => isUntold(kernel, file),
  }
}
/** For every kernel that is made from now on. */
export const withKind = (): void => void modules.kernel.push((kernel) => addKind(kernel))
/** Its links lead to what a process has open there. */
export function mountProc(root: Root): void {
  root.mkdir("/proc")
  root.make({ kind: Making.MOUNT, path: "/proc", mode: 0o555, pages: 0, isComputed: true })
}
/** The inode of the folder. */
export function mountOutside(world: Pick<World, "files" | "kernel">): number {
  const volumes = requiredVolumes(world)
  if (!world.kernel.core) world.files.actFor(0, 0)
  const volume = volumes.mount(FOLDER, { outside: true })
  return world.files.w[mountRow(volume) + MountField.ROOT]!
}
/** What is open there, and for whom. */
interface Inside {
  /** Without one it is the directory of the caller. */
  readonly fd?: number
  readonly access?: number
  /** `FD_CLOEXEC`, or nothing. */
  readonly fdFlags?: number
  /** By what the host knows the open file. */
  readonly ticket?: number
  /** By what locks know the file. */
  readonly number?: number
}
/** Opens a directory in the folder. Answers its row. */
export function openInFolder(
  { kernel, files, seat }: World,
  folder: number,
  { fd, access = Access.Read, fdFlags = 0, ticket = 0, number }: Inside = {},
): number {
  const { slot } = seat.proc
  files.begin()
  const file = kernel.freeFile(slot)
  const handle = files.newHandle(folder, OpenFlag.PATH, file + 1)
  if (fd === undefined) kernel.workIn(slot, file, handle)
  else kernel.openAs(slot, fd, file, KIND, handle, 0, access << FILE_ACCESS, fdFlags)
  note({ kernel }, file, { ticket, type: FT_DIR, ...(number !== undefined && { number }) })
  files.end()
  return file
}

type Import = (...given: readonly unknown[]) => number
/** The calls that the core in Rust can leave to whoever knows the folder, by what they are about. */
const ABOUT = {
  TWO_PATHS: /path_(link|rename)$/,
  PATH: /\.(path_|chdir$)/,
  OPEN_FILE: /\.(fd_|fchdir$|tty_ioctl$)/,
  WORKING_DIRECTORY: /\.getcwd$/,
} as const
/** This one tells its errnos below 0. */
const HAS_RESULTS = /\.tty_ioctl$/
/**
 * Stands in for whoever knows the folder, for the core in Rust. It refuses each call there, as the core in TypeScript does by itself as long
 * as nobody has told it of the folder. `arrived` hears where a path has come in.
 */
export function refuseThere(
  { kernel }: Pick<World, "kernel">,
  arrived: (at: Arrived) => void = () => {},
): void {
  const core = kernel.core as RustCore | undefined
  if (!core || core.inFolder) return
  const own = new CoreInRust(core)
  const comesIn = (slot: number, name: string): boolean => {
    const sides = ABOUT.TWO_PATHS.test(name) ? [FIRST, SECOND] : [SINGLE]
    const all = sides.flatMap((side) => own.arrivedAt(slot, side) ?? [])
    for (const at of all) arrived(at)
    return all.length > 0
  }
  const isThere = (slot: number, name: string, fd: number): boolean => {
    if (ABOUT.PATH.test(name)) return comesIn(slot, name)
    if (ABOUT.OPEN_FILE.test(name)) return own.heldAt(slot, fd) !== undefined
    return ABOUT.WORKING_DIRECTORY.test(name) && own.workingIn(slot) !== undefined
  }
  core.inFolder = (slow, { slot }) => {
    for (const [name, before] of Object.entries(slow)) {
      const errno = HAS_RESULTS.test(name) ? -ENOTSUP : ENOTSUP
      const call: Import = (...given) =>
        isThere(slot(), name, given[0] as number) ? errno : (before as unknown as Import)(...given)
      slow[name] = call as unknown as WebAssembly.ImportValue
    }
  }
}
