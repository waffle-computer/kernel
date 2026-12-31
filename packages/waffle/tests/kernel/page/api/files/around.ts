/** Something else happens at a call that the page makes for its files. */
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"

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
/**
 * `call` makes the call, and answers nothing while the page still has to wait for something. `given` is what the page gives with it.
 * A path begins at the root, and the last one says for whom the page acts.
 */
type Act = (call: () => number | undefined, given: readonly unknown[]) => number | undefined

/** Puts `act` in the place of every call of `name`, and answers how to end that. */
export function around(
  { inRust: core }: PageFiles,
  name: FileCall | "chown",
  act: Act,
): () => void {
  const own = (core as unknown as Partial<Record<string, Call>>)[name]
  if (!own) throw new Error(`the page's files have no ${name}`)
  const replaced: Call = (...given) => act(() => own.apply(core, given as unknown[]), given)
  Object.assign(core!, { [name]: replaced })
  return () => void Object.assign(core!, { [name]: own })
}
/** Runs `then` right after every such call. */
export const after = (files: PageFiles, name: FileCall, then: () => void): (() => void) =>
  around(files, name, (call) => {
    const answer = call()
    if (answer !== undefined) then()
    return answer
  })
/** Runs `then` right after the next such call only. */
export function onceAfter(files: PageFiles, name: FileCall, then: () => void): void {
  const end = after(files, name, () => {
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
