/** What a call says about its programs, checked and copied before it waits for anything. */
import { readCopies } from "../../../../core/wasi/prepared-receipt.ts"
import { type PackageProgram, ProgramConflictError } from "../../types/programs.ts"
import { refuse } from "../not-built.ts"
import { pathsOf } from "./definition.ts"

/** Programs with a Worker of their own need lanes, and `argv0` a word of the kernel's. */
const LATER_IN_PROGRAM = ["launch", "argv0"] as const

export interface ProgramPlan {
  readonly program: PackageProgram
  /** The first one is the program's own, the others are its aliases. */
  readonly paths: readonly [string, ...string[]]
  /** What the build says that the bytes are. */
  readonly receipt: unknown
}

/** Throws when something in it is wrong, or when two of them want the same path. */
export function plansOf(programs: readonly PackageProgram[]): readonly ProgramPlan[] {
  const known = new Set<string>()
  for (const path of programs.flatMap(pathsOf)) {
    if (!isCanonical(path)) throw new TypeError(`Program path must be absolute: ${path}`)
    if (known.has(path))
      throw new ProgramConflictError(path, "two programs in this install claim it")
    known.add(path)
  }
  return programs.map(planOf)
}
function planOf(program: PackageProgram): ProgramPlan {
  refuse(program, LATER_IN_PROGRAM)
  const { path, aliases = [] } = program
  return {
    program,
    paths: [path, ...aliases],
    // The page may change its own one later. This throws a `TypeError` when it isn't plain data.
    receipt: receiptOf(program),
  }
}
const isCanonical = (path: string): boolean =>
  path.startsWith("/") &&
  path
    .slice(1)
    .split("/")
    .every((name) => name !== "" && name !== "." && name !== "..")
function copyOf(receipt: unknown): unknown {
  try {
    return structuredClone(receipt)
  } catch (cause) {
    throw new TypeError("A prepared program's receipt must be plain data", { cause })
  }
}
/** A relative address would be one of the page, and not of the package, so it is a mistake in the package. */
function receiptOf({ prepared }: PackageProgram): unknown {
  const receipt = copyOf(prepared) as PackageProgram["prepared"]
  if (receipt?.copies !== undefined) readCopies(receipt.copies)
  return receipt
}
