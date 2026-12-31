/** A folder of the computer for a case, with a secret beside it that nobody may ever see through the folder. */
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Computer, computer } from "../../../../../../kernel/node/folder/computer.ts"
import {
  type Entry,
  type Folder,
  type MaySearch,
  type Out,
  Walk,
} from "../../../../../../kernel/node/folder/walk.ts"

export const SECRET = "SECRET"
export const INSIDE = "inside"
/** What a walk has come to, as cases write it: the path in the scratch folder, where the rest goes on, or an error. */
export type Answer = string | number | { readonly out: string }

export class Tree {
  /** Has all of the following in it. */
  readonly scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "waffle-folder-")))
  /** What gets mounted. */
  readonly top = join(this.scratch, "top")
  /** It has the same names in it as the folder, but with the secret. */
  readonly outside = join(this.scratch, "outside")
  constructor() {
    this.fill(this.top, INSIDE)
    this.fill(this.outside, SECRET)
    fs.writeFileSync(join(this.scratch, "file"), SECRET)
  }
  private fill(folder: string, text: string): void {
    fs.mkdirSync(join(folder, "a/b/c"), { recursive: true })
    for (const directory of ["", "a", "a/b", "a/b/c"])
      fs.writeFileSync(join(folder, directory, "file"), text)
  }
  /** A path in the folder. */
  at(path: string): string {
    return join(this.top, path)
  }
  link(text: string, path: string): void {
    fs.symlinkSync(text, this.at(path))
  }
  fifo(path: string): void {
    const { status, stderr } = spawnSync("mkfifo", [this.at(path)])
    if (status !== 0) throw new Error(String(stderr))
  }
  remove(): void {
    fs.rmSync(this.scratch, { recursive: true, force: true })
  }
}
/** The real calls, but for those that a case brings. */
export const computerWith = (own: Partial<Computer>): Computer => ({ ...computer, ...own })

/** The folder of a tree with its walks. It opens and closes like a mount. */
export class Walked {
  readonly folder: Folder
  readonly start: Entry
  constructor(
    readonly tree: Tree,
    readonly calls: Computer = computer,
    crossMounts = false,
  ) {
    const top = calls.openTop(tree.top)
    const seen = lookedAt(calls, top)
    this.folder = { top, seen, mount: calls.mountOf(top), crossMounts }
    this.start = { file: top, seen, isShut: false }
  }
  close(): void {
    this.calls.close(this.folder.top)
  }
  walk(start = this.start, maySearch: MaySearch = () => true): Walk {
    return new Walk(this.calls, this.folder, start, maySearch)
  }
  /** Where a path leads to, by the name that the file has now. */
  to(
    path: string,
    { start = this.start, follow = true, maySearch = () => true }: WalkOptions = {},
  ): Answer {
    const walk = this.walk(start, maySearch)
    try {
      return this.answer(walk.to(path, follow))
    } finally {
      walk.close()
    }
  }
  private answer(end: Entry | Out | number): Answer {
    if (typeof end === "number" || "out" in end) return end
    const name = nameOf(String(end.file)).replace(this.tree.scratch, "")
    return end.isShut ? `${name} (shut)` : name
  }
  /** A directory that a program has open. */
  held(path: string): Entry {
    const file = this.calls.open(this.folder.top, path)
    return { file, seen: lookedAt(this.calls, file), isShut: false }
  }
}
export interface WalkOptions {
  readonly start?: Entry
  readonly follow?: boolean
  readonly maySearch?: MaySearch
}
export function lookedAt(calls: Computer, file: number): Entry["seen"] {
  const seen = calls.look(file)
  if (typeof seen === "number") throw new Error(`cannot look at ${file}: ${seen}`)
  return seen
}
/** Works with a tree, and leaves nothing of it. Answers what `work` does, or which descriptors it has left open. */
export async function inTree<Result>(
  work: (tree: Tree) => Result | Promise<Result>,
): Promise<Result | string> {
  const tree = new Tree()
  try {
    const result = await work(tree)
    const open = openIn(tree)
    return open.length > 0 ? `left open: ${open.join(" ")}` : result
  } finally {
    tree.remove()
  }
}
/** The descriptors that this process has open in the scratch folder. */
export const filesIn = ({ scratch }: Tree): readonly number[] =>
  fs
    .readdirSync("/proc/self/fd")
    .filter((file) => nameOf(file).startsWith(scratch))
    .map(Number)
/** The same by their names. */
export const openIn = (tree: Tree): readonly string[] =>
  filesIn(tree).map((file) => nameOf(String(file)))
export function nameOf(file: string): string {
  try {
    return fs.readlinkSync(`/proc/self/fd/${file}`)
  } catch {
    // The one that has just listed them.
    return ""
  }
}
