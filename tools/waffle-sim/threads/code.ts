/** Builds a program for several threads into one text, which every thread loads. */
import {
  assertClosed,
  bundle,
  fingerprintOf,
  freeNames,
  type Mutant,
  parseProgram,
  type ProgramGlobals,
  programText,
} from "../program.ts"
import { globalsFor } from "./globals.ts"
import { rewriteAccesses } from "./rewrite.ts"
import type { Subject } from "./subject.ts"
import { ACCESS_NAMES } from "./views.ts"

export interface Code {
  readonly text: string
  /** The same for the same source, wherever it was built. */
  readonly fingerprint: string
}
/** `added` are names that the program may use besides those on the allowlist. */
export async function buildCode(
  entry: string,
  changes: readonly Mutant[],
  added: readonly string[],
): Promise<Code> {
  const body = await bundle(entry, changes)
  const tree = parseProgram(body)
  const free = freeNames(tree).filter((name) => name !== "undefined")
  assertClosed(
    tree,
    free.filter((name) => !added.includes(name)),
  )
  const names = free.concat(ACCESS_NAMES)
  // Already plain JavaScript: the marker keeps Bun from transpiling it again.
  const text = `// @bun\nexport const names = ${JSON.stringify(names)}\nexport function boot({ ${names.join(", ")} }) {\n${programText(rewriteAccesses(body))}\n}\n`
  return { text, fingerprint: fingerprintOf(body) }
}

export interface Loaded {
  readonly names: readonly string[]
  /** Every call evaluates the program anew. */
  boot(globals: ProgramGlobals): { readonly subject: Subject<unknown> }
}
export async function loadCode(text: string): Promise<Loaded> {
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
  try {
    return (await import(url)) as Loaded
  } finally {
    URL.revokeObjectURL(url)
  }
}
/** For the setup, the checks and the trace: they run while nobody else does, so their accesses are no steps. */
export const outsiderOf = ({ names, boot }: Loaded, added: readonly string[]): Subject<unknown> =>
  boot(globalsFor(names, false, Object.fromEntries(added.map((name) => [name, undefined])))).subject
