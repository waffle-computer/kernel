/**
 * Builds the kernel's core in Rust for the simulator: with a step before each access, and as a page loads it. There are two
 * builds: the core as it is, apart from `RUST_CHANGES`, and one in which every planted fault stands beside the right code. A
 * number that the module gets with its start says which of them counts. A build for each fault would take many times as long.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { KERNEL_BUILD } from "../../../kernel/core/kernel-build.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { newTables } from "../../../kernel/core/tables.ts"
import { buildPauses, compile, coreForPage, KERNEL } from "../../../scripts/build-kernel.ts"
import { finishModule, forJavaScript } from "../../../scripts/kernel-module.ts"
import { AREAS } from "../../kernel/core/builds.ts"
import type { Mutant } from "../engine.ts"
import { AT } from "../lock/tables.ts"
import { CRATES } from "./crates.ts"
import { RUST_CHANGES, RUST_FAULTS } from "./planted.ts"
import { accessesOf, type Site, type WasmCode, type WasmParts } from "./steps.ts"
import type { BuiltCore } from "./volume-calls.ts"

const REPOSITORY = join(CRATES, "../..")
const MADE = join(REPOSITORY, ".build/sim-rust")
/** Behind the last file of a build that is whole. */
const DONE = "done"
/** The crate of the core, and the one with calls for tests only. */
const NAMES = ["core", "checks"] as const
/** Of the tables of the core and its sources. */
const [AT_FILE, LIB_FILE] = ["ground/src/at.rs", "ground/src/lib.rs"] as const

/** What else decides about a build: which compiler, with which flags, and what is refused of what it makes. */
const BUILT_WITH = [
  "rust-toolchain.toml",
  "packages/waffle/scripts/build-kernel.ts",
  "packages/waffle/scripts/kernel-module.ts",
  "packages/waffle/kernel/abi/module-shape.ts",
] as const
const builtWith = BUILT_WITH.map((path) => readFileSync(join(REPOSITORY, path), "utf8"))
  .concat(KERNEL_BUILD)
  .join("\0")

/** By their paths below the folder of the crates. */
type Sources = Map<string, string>
function sources(): Sources {
  const all = Array.from(new Bun.Glob("**/*").scanSync({ cwd: CRATES, dot: true }))
  const own = all.filter((path) => !path.split(sep).includes("target")).toSorted()
  return new Map(own.map((path) => [path, readFileSync(join(CRATES, path), "utf8")]))
}
function replaceIn(all: Sources, name: string, path: string, find: string, replace: string): void {
  const text = all.get(path)
  const found = text?.split(find).length ?? 0
  if (found !== 2) throw new Error(`${name}: its text occurs ${found - 1} times in ${path}`)
  all.set(
    path,
    text!.replace(find, () => replace),
  )
}
const pathOf = (file: string): string => relative(CRATES, file)

/** The name that a `let` gives, and to what. */
const LET = /^(\s*let (?:mut )?\w+ = )([^;]*);\n$/
/** The right code and the wrong one, and the choice between them. */
function choice({ name, file, find, replace }: Mutant, number: number): string {
  const at = pathOf(file).startsWith("ground") ? "crate::at" : "ground::at"
  const isWrong = `${at}::planted() == ${number}`
  const [right, wrong] = [LET.exec(find), LET.exec(replace)]
  if (right?.[1] !== wrong?.[1]) throw new Error(`${name}: both have to give the same name`)
  if (right && wrong) return `${right[1]}if ${isWrong} { ${wrong[2]} } else { ${right[2]} };\n`
  if (/[;}]\s*$/.test(find)) return `if ${isWrong} {\n${replace}} else {\n${find}}\n`
  // Only once there: the compiler doesn't inline a function that has two callers, and its answer would need a stack.
  if (replace.startsWith(find))
    return `{ let right = ${find}; if ${isWrong} { right${replace.slice(find.length)} } else { right } }`
  // A block groups the expression even where rustc warns about parentheses.
  return `{ let use_fault = ${isWrong}; if use_fault { ${replace} } else { ${find} } }`
}
function plantAll(all: Sources): void {
  // The name says which one counts.
  const names = new Set(RUST_FAULTS.map(({ name }) => name))
  if (names.size < RUST_FAULTS.length) throw new Error("two planted faults have the same name")
  replaceIn(
    all,
    "planted",
    AT_FILE,
    "    page_table page_area\n",
    "    page_table page_area planted\n",
  )
  replaceIn(all, "planted", AT_FILE, "pub(crate) fn $name()", "pub fn $name()")
  replaceIn(all, "planted", LIB_FILE, "\nmod at;\n", "\npub mod at;\n")
  for (const [i, fault] of RUST_FAULTS.entries())
    replaceIn(all, fault.name, pathOf(fault.file), fault.find, choice(fault, i + 1))
}

function hashOf(all: Sources): string {
  const hasher = new Bun.CryptoHasher("sha256").update(`${builtWith.length}\0${builtWith}`)
  for (const [path, text] of all) hasher.update(`${path}\0${text.length}\0${text}`)
  return hasher.digest("hex")
}
const plainOf = (folder: string, name: string): string => join(folder, `plain-${name}.wasm`)
/** Leaves in `folder` what a page loads, and each module with its pauses and without, and the list of its sites. */
function build(all: Sources, folder: string): void {
  for (const [path, text] of all) {
    const file = join(folder, "crates/kernel", path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const target = join(folder, "target")
  writeFileSync(join(folder, CORE_FILE), coreForPage(folder, KERNEL_BUILD, target))
  const tool = buildPauses(REPOSITORY)
  for (const name of NAMES) {
    const plain = plainOf(folder, name)
    const compiled = compile(folder, name, [], target)
    // Only for what it refuses: a planted fault can make a function use a stack, and there is none.
    finishModule(name, compiled, KERNEL)
    writeFileSync(plain, compiled)
    const paused = join(folder, `${name}.wasm`)
    execFileSync(tool, [plain, paused, join(folder, `${name}.json`), "loads"], { stdio: "inherit" })
    for (const file of [plain, paused]) writeFileSync(file, forJavaScript(readFileSync(file)))
  }
  for (const rest of ["target", "crates"]) rmSync(join(folder, rest), { recursive: true })
  writeFileSync(join(folder, DONE), "")
}
/** The folder with these modules. It is kept, and other processes may be making the same one. */
function builtFrom(all: Sources): string {
  const folder = join(MADE, hashOf(all).slice(0, 16))
  if (existsSync(join(folder, DONE))) return folder
  const own = `${folder}-${process.pid}`
  build(all, own)
  try {
    renameSync(own, folder)
  } catch (error) {
    if (!existsSync(join(folder, DONE))) throw error
    rmSync(own, { recursive: true })
  }
  return folder
}

async function codeIn(folder: string, name: string): Promise<WasmCode> {
  const sites = JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8")) as readonly Site[]
  const files = [join(folder, `${name}.wasm`), plainOf(folder, name)]
  const [module, plain] = await Promise.all(
    files.map((file) => WebAssembly.compile(readFileSync(file))),
  )
  return { module: module!, accesses: accessesOf(sites), plain: plain! }
}
const numberOf = ({ name }: Mutant): number =>
  RUST_FAULTS.findIndex((fault) => fault.name === name) + 1
/** Whether it is planted in the core, and not in the TypeScript around it. */
export const isInRust = (change: Mutant): boolean => numberOf(change) > 0
/** The crates with these changes, and which planted fault counts, from 1. Without one, none is in the text. */
function changed(changes: readonly Mutant[]): readonly [all: Sources, planted: number] {
  const all = sources()
  const faults = changes.filter((change) => numberOf(change) > 0)
  for (const { name, file, find, replace } of changes.filter((change) => numberOf(change) === 0))
    replaceIn(all, name, pathOf(file), find, replace)
  const [fault] = faults
  if (!fault) return [all, 0]
  plantAll(all)
  return [all, numberOf(fault)]
}
/** The core with these changes. A planted fault among them is one of `RUST_FAULTS`. */
export async function kernelInRust(changes: readonly Mutant[]): Promise<WasmParts> {
  const [all, planted] = changed(changes)
  const folder = builtFrom(all)
  const [core, checks] = await Promise.all(NAMES.map((name) => codeIn(folder, name)))
  return {
    bytes: newTables(AT, AREAS).tables.buffer.byteLength,
    codes: { core: core!, checks: checks! },
    numbers: { planted },
    fingerprint: `${hashOf(all)} ${planted}`,
  }
}
/**
 * The same core as a page has it, without steps. The programs of a volume and its disk Worker take turns only between calls. Beside it
 * is the one with steps, for a page that is ended in the middle of a call.
 */
export async function coreOfPage(
  changes: readonly Mutant[],
): Promise<BuiltCore & Pick<WasmParts, "fingerprint">> {
  const [all, planted] = changed(changes)
  const folder = builtFrom(all)
  const moduleOf = modulesFrom((file) => Bun.file(join(folder, file)).bytes())
  const [modules, paused] = await Promise.all([compileCore(moduleOf), moduleOf("core.wasm")])
  return { modules, paused, planted, fingerprint: `${hashOf(all)} ${planted}` }
}

/** Before the tests: each of their files needs both builds, and all of them would begin to make them at the same time. */
if (import.meta.main) {
  const [anyFault] = RUST_FAULTS
  const builds = [RUST_CHANGES, RUST_CHANGES.concat(anyFault!)]
  for (const changes of builds) builtFrom(changed(changes)[0])
}
