/** The files that the build makes of one program. */
import { mkdtemp, rm } from "node:fs/promises"
import { BUILD_SECTION, FORK_SECTION, forkPartsOf, sectionOf } from "../../kernel/worker/compile.ts"
import { COPY_NAME } from "../../kernel/worker/fork-stack.ts"
import { FORK_TOOL, SCRATCH } from "./places.ts"
import { prepare, prepareCompanion } from "../../kernel/worker/prepare/prepare.ts"
import {
  Cursor,
  HEADER_BYTES,
  name as named,
  Section,
  sections,
  u32,
} from "../../kernel/worker/wasm-code.ts"

type Bytes = Uint8Array<ArrayBuffer>
/** The functions that were on the stack of one build of a program when it forked. In another build they have other numbers. */
export interface ForkList {
  /** The SHA-256 of that program. */
  readonly build: string
  readonly functions: readonly number[]
}
export interface Synthesizers {
  readonly all: (source: Bytes) => Bytes
  /** The copies of these functions, and those of all others. */
  readonly parts: (source: Bytes, functions: readonly number[]) => Promise<readonly [Bytes, Bytes]>
}
export interface PackOptions {
  readonly checked?: boolean
  readonly list?: ForkList | undefined
  /** Up to this size the copies are inside the program, all of them. */
  readonly insideBytes?: number
}
export interface PackedProgram {
  readonly bytes: Bytes
  readonly copies: readonly Bytes[]
  readonly isInside: boolean
  /** What whoever builds should know. */
  readonly note: string
}
/** So that a small shell needs no second download. */
const INSIDE_BYTES = 64 * 1024
/** The section with the names of functions, and the part of it that has them. */
const NAMES = "name"
const FUNCTION_NAMES = 1
const encoder = new TextEncoder()

export const buildOf = (source: Bytes): string =>
  new Bun.CryptoHasher("sha256").update(source).digest("hex")

export async function packed(
  id: string,
  source: Bytes,
  make: Synthesizers,
  { checked = false, list, insideBytes = INSIDE_BYTES }: PackOptions = {},
): Promise<PackedProgram> {
  const ready = prepared(source, checked)
  // The kernel cannot run it yet, so it stays as it is.
  if (typeof ready === "string") return { bytes: source, copies: [], isInside: false, note: ready }
  const {
    bytes,
    first: { pages, from, length },
    again,
    shared,
    long,
  } = ready
  const build = buildOf(source)
  const fork = forkPartsOf(new WebAssembly.Module(bytes), source)
  const all = fork && make.all(source)
  const isInside = all !== undefined && all.length <= insideBytes
  const isOld = list !== undefined && list.build !== build
  const inOne = all ? [all] : []
  const made = all && list && !isOld && !isInside ? await make.parts(source, list.functions) : inOne
  const copies = made.map((module) =>
    withNames(withSection(module, BUILD_SECTION, encoder.encode(build))),
  )
  const [section, about] = sectionOf({
    id,
    first: { pages, from, length },
    again,
    shared,
    long,
    fork: fork && { ...fork, files: copies.length },
    build,
  })
  const whole = withSection(
    isInside ? withSection(bytes, FORK_SECTION, copies[0]!) : bytes,
    section,
    encoder.encode(about),
  )
  return {
    bytes: whole,
    copies,
    isInside,
    note: isOld ? "(its list is for another build, so all copies are in one file)" : "",
  }
}
function prepared(source: Bytes, checked: boolean): ReturnType<typeof prepare> | string {
  try {
    return prepare(source, checked)
  } catch (error) {
    return `left as it is: ${String(error)}`
  }
}
export function withSection(bytes: Uint8Array, name: string, content: Uint8Array): Bytes {
  const inside = Buffer.concat([new Uint8Array(named(name)), content])
  return new Uint8Array(
    Buffer.concat([bytes, new Uint8Array([Section.CUSTOM].concat(u32(inside.length))), inside]),
  )
}
/** Gives all functions of a module the same name, which a stack trace shows. */
function withNames(companion: Bytes): Bytes {
  const parts = sections(companion)
  const own = parts.find(({ id }) => id === Section.FUNCTION)
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(companion)).filter(
    ({ kind }) => kind === "function",
  ).length
  const count = imported + (own ? new Cursor(companion, own.from).u32() : 0)
  const names = u32(count).concat(
    Array.from({ length: count }, (_, at) => u32(at).concat(named(COPY_NAME))).flat(),
  )
  const kept = parts.filter(
    ({ id, from }) => id !== Section.CUSTOM || new Cursor(companion, from).name() !== NAMES,
  )
  const chunks = kept.map(({ id, from, end }) =>
    Buffer.concat([new Uint8Array([id].concat(u32(end - from))), companion.subarray(from, end)]),
  )
  return withSection(
    Buffer.concat([companion.subarray(0, HEADER_BYTES)].concat(chunks)),
    NAMES,
    new Uint8Array([FUNCTION_NAMES].concat(u32(names.length), names)),
  )
}

/** The copies of these functions, and those of all others, made by the Rust tool in `lab/programs/fork-modules`. */
export async function usualAndRest(
  source: Bytes,
  functions: readonly number[],
): Promise<readonly [Bytes, Bytes]> {
  const scratch = await mkdtemp(`${SCRATCH}/fork-parts-`)
  try {
    const [program, list, first, second] = [
      "program.wasm",
      "list.txt",
      "first.wasm",
      "second.wasm",
    ].map((name) => `${scratch}/${name}`) as [string, string, string, string]
    await Promise.all([Bun.write(program, source), Bun.write(list, functions.join("\n"))])
    const { exitCode, stderr } =
      await Bun.$`${FORK_TOOL} split ${program} ${list} ${first} ${second}`.quiet().nothrow()
    if (exitCode !== 0) throw new Error(`${FORK_TOOL}: ${stderr.toString()}`)
    const [usual, rest] = await Promise.all(
      [first, second].map(async (path) => prepareCompanion(await Bun.file(path).bytes())),
    )
    return [usual!, rest!]
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
