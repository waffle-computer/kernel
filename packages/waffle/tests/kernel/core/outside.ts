/**
 * What the walk of the kernel's core has to answer when a path leads into a directory whose files are not in the tables, such as a
 * folder of the computer in Node: where it left the tables, and what is left of the path. Whoever knows those files goes on there.
 */
import { Making } from "../../../kernel/core/making.ts"
import {
  Access,
  F,
  FILE_ACCESS,
  FILE_BASE,
  type Files,
  type Kernel,
  Kind,
  modules,
  OpenFlag,
  ROOT_INO,
  Volumes,
} from "../core.ts"
import type { Root } from "../callers.ts"
import type { World } from "../world.ts"
import { Core } from "./builds.ts"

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

/** The kind of open files that whoever knows the folder adds. Its handle is one of the folder itself, so nobody can unmount it. */
export function addKind(kernel: Kernel): void {
  kernel.types[Kind.FOLDER] = {
    readiness: (_, want) => want,
    watch: () => {},
    closed: () => {},
    handleOf: (file) => kernel.fileWord(file, F.Target),
  }
}
/** For every kernel that is made from now on. */
export const withKind = (): void => void modules.kernel.push(addKind)
/**
 * Whether this core says when it closes a file that is elsewhere for the last time. The one in Rust doesn't yet: the file stays open on
 * the computer until the runtime ends, and its locks stay too.
 */
export const saysWhenClosed = (core: Core): boolean => core === Core.TYPESCRIPT
/** Its links lead to what a process has open there. */
export function mountProc(root: Root): void {
  root.mkdir("/proc")
  root.make({ kind: Making.MOUNT, path: "/proc", mode: 0o555, pages: 0, isComputed: true })
}
/** The inode of the folder. */
export function mountOutside(files: Files): number {
  files.actFor(0, 0)
  const volume = new Volumes(files).mount(FOLDER, { outside: true })
  if (volume < 0) throw new Error(`no folder: ${volume}`)
  files.find(ROOT_INO, FOLDER, true)
  return files.paths.outside.directory
}
/** Opens something in the folder, as `fd` or as the directory of the caller. Answers its row. */
export function openInFolder(
  { kernel, files, seat }: World,
  folder: number,
  fd?: number,
  access: number = Access.Read,
): number {
  const { slot } = seat.proc
  files.begin()
  const file = kernel.freeFile(slot)
  const handle = files.newHandle(folder, OpenFlag.PATH, file + 1)
  const kind: number = Kind.FOLDER
  if (fd === undefined) {
    kernel.workIn(slot, file, handle)
    kernel.set(FILE_BASE + file * F.WORDS + F.Kind, kind)
  } else kernel.openAs(slot, fd, file, kind, handle, 0, access << FILE_ACCESS, 0)
  files.end()
  return file
}
