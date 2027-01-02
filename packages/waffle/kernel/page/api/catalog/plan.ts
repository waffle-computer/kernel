/** What a call says about its programs, checked and copied before it waits for anything. */
import { ProgramLoadKind } from "../../../../proc/types.ts"
import { tell } from "../../own/callbacks.ts"
import { ownBytes } from "../../../../core/own-bytes.ts"
import type { PageAdapter } from "../../../lane/adapters.ts"
import type { Adapters } from "./adapters.ts"
import { readCopies } from "../../../../core/wasi/prepared-receipt.ts"
import {
  type InstallProgramsOptions,
  type PackageProgram,
  ProgramConflictError,
  type ProgramPackage,
  ProgramRollbackError,
} from "../../types/programs.ts"
import { refuse } from "../not-built.ts"
import type { Owners } from "./owners.ts"

/** A `launch` answers a Worker, and the kernel starts its own. */
const LATER_IN_PROGRAM = ["launch"] as const
const LATER_IN_OPTIONS = ["launcher", "launchInterpreter"] as const

/** Where a program's bytes come from. */
export type Origin = Pick<
  PackageProgram,
  "path" | "wasm" | "source" | "script" | "maxDownloadBytes"
>
export interface ProgramPlan {
  /** The page's own one, for `onLoad`. All else is read in the call, because the page may change it later. */
  readonly program: PackageProgram
  readonly origin: Origin
  readonly adapter: PageAdapter | undefined
  readonly preload: boolean
  /** The first one is the program's own, the others are its aliases. */
  readonly paths: readonly [string, ...string[]]
  /** What the build says that the bytes are. */
  readonly receipt: unknown
}
type Hooks = readonly (() => Promise<void>)[]
/** One call that installs programs. */
export interface InstallOrder extends Pick<InstallProgramsOptions, "signal" | "onLoad"> {
  readonly plans: readonly ProgramPlan[]
  /** What the packages release when none of this is there any more. */
  readonly hooks: Hooks
}

export const cancelled = (): Error => new Error("Program installation was cancelled")
/** Throws when something in it is wrong. Otherwise it has its paths from now on, and nobody else gets them. */
export function orderOf(
  owners: Owners,
  packages: readonly ProgramPackage[],
  adapters: Adapters,
  options: InstallProgramsOptions = {},
): InstallOrder {
  refuse(options, LATER_IN_OPTIONS)
  const { signal, onLoad } = options
  if (signal?.aborted) throw cancelled()
  const plans = packages.flatMap(({ programs }) =>
    programs.map((program) => planOf(program, adapters)),
  )
  const hooks = packages.flatMap(({ dispose }) => (dispose ? [dispose] : []))
  claim(owners, plans)
  return { plans, hooks, signal, onLoad }
}
/** Answers what went wrong. Each hook runs, whatever one before it does. */
export async function release(hooks: Hooks): Promise<readonly unknown[]> {
  const errors: unknown[] = []
  for (const hook of hooks)
    await Promise.resolve()
      .then(hook)
      .catch((error: unknown) => void errors.push(error))
  return errors
}
/** Why an installation has failed, when `more` went wrong while it was taken back. */
export const failureOf = (error: unknown, more: readonly unknown[]): unknown =>
  more.length === 0
    ? error
    : new ProgramRollbackError([error].concat(more), "Program install rollback failed")
export const pathsIn = (plans: readonly ProgramPlan[]): readonly string[] =>
  plans.flatMap(({ paths }) => paths)

/** Throws when something in it is wrong, or when two of them want the same path. */
export function claim(owners: Owners, plans: readonly ProgramPlan[]): void {
  const paths = pathsIn(plans)
  const known = new Set<string>()
  for (const path of paths) {
    if (!isCanonical(path)) throw new TypeError(`Program path must be absolute: ${path}`)
    if (known.has(path))
      throw new ProgramConflictError(path, "two programs in this install claim it")
    known.add(path)
  }
  owners.claim(paths)
}
/** Collection members keep their package identity even when the installation waits for code. */
export type Plans = ReadonlyMap<PackageProgram, ProgramPlan>
export function plansFor(
  targets: readonly (ProgramPackage | string)[],
  adapters?: Adapters,
): Plans {
  const plans = new Map<PackageProgram, ProgramPlan>()
  for (const target of targets) {
    if (typeof target === "string") continue
    for (const program of target.programs) plans.set(program, planOf(program, adapters))
  }
  return plans
}
export function reportFailure(
  plans: readonly ProgramPlan[],
  onLoad: InstallProgramsOptions["onLoad"],
  error: unknown,
): void {
  if (!onLoad) return
  for (const { program, paths } of plans) {
    if (error instanceof ProgramConflictError && !paths.includes(error.path)) continue
    tell(onLoad, program, { kind: ProgramLoadKind.ERROR, error })
  }
}
function planOf(program: PackageProgram, adapters?: Adapters): ProgramPlan {
  const { adapter, preload, launch, script } = program
  if (adapter !== undefined && (launch !== undefined || script !== undefined))
    throw new TypeError("A program with an adapter cannot specify launch or script")
  if (adapter !== undefined && !adapters)
    throw new TypeError("Call registerAdapter after createRuntime, then await installPrograms")
  refuse(program, LATER_IN_PROGRAM)
  const { path, aliases = [] } = program
  return {
    program,
    origin: originOf(program),
    adapter: adapter === undefined ? undefined : adapters?.of(adapter),
    preload: preload === true,
    paths: [path, ...aliases],
    // This throws a `TypeError` when it isn't plain data.
    receipt: receiptOf(program),
  }
}
function originOf({ path, wasm, source, script, maxDownloadBytes }: PackageProgram): Origin {
  return {
    path,
    wasm: wasm instanceof URL ? new URL(wasm) : wasm,
    source: source instanceof Uint8Array ? ownBytes(source) : source,
    script: script && { interpreter: script.interpreter, source: script.source },
    maxDownloadBytes,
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
