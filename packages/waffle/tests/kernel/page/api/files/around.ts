/** Something else happens at a call that the page makes for its files, whichever core makes it. */
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"

/** What both cores have under the same name. */
type FileCall =
  | "chmod"
  | "mkdir"
  | "open"
  | "read"
  | "readdir"
  | "rename"
  | "rmdir"
  | "symlink"
  | "truncate"
  | "unlink"
  | "write"
type Call = (...given: readonly unknown[]) => number | undefined
interface Made {
  /** What the page gives with it. In Rust a path begins at the root, and the last one says for whom the page acts. */
  readonly given: readonly unknown[]
  readonly isInRust: boolean
}
/** `call` makes the call. It answers nothing when Rust leaves that to TypeScript, where it is made next. */
type Act = (call: () => number | undefined, made: Made) => number | undefined

/** Puts `act` in the place of every call of `name`, and answers how to end that. */
export function around(files: PageFiles, name: FileCall | "chown", act: Act): () => void {
  const ends = [files, files.inRust].map((core) => {
    const own = core && (core as unknown as Partial<Record<string, Call>>)[name]
    if (!own) return () => {}
    const isInRust = core !== files
    const replaced: Call = (...given) =>
      act(() => own.apply(core, given as unknown[]), { given, isInRust })
    Object.assign(core, { [name]: replaced })
    return () => void Object.assign(core, { [name]: own })
  })
  return () => {
    for (const end of ends) end()
  }
}
/** Runs `then` right after every such call. */
export const after = (files: PageFiles, name: FileCall, then: () => void): (() => void) =>
  around(files, name, (call) => {
    const answer = call()
    if (answer !== undefined) then()
    return answer
  })
/** Runs `then` right after the next such call only. The page's own call ends after the one in Rust that it makes. */
export function onceAfter(files: PageFiles, name: FileCall, then: () => void): void {
  let isOver = false
  const end = after(files, name, () => {
    if (isOver) return
    isOver = true
    end()
    then()
  })
}
/** Runs `then` right before the next such call only. */
export function onceBefore(files: PageFiles, name: FileCall, then: () => void): void {
  const end = around(files, name, (call) => {
    end()
    then()
    return call()
  })
}
