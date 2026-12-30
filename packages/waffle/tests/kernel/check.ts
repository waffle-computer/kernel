/** Run shell commands on the joined kernel under Bun, in one Worker without a disk, and compare their output. */
import { countsOf } from "./audit/counts.ts"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { programCopySuffixes } from "../../../../tools/program-pack.ts"
import { loadWafflifyCompanion } from "../../interrupt/wafflify.ts"
import { type Around, type CoreModules, RustCore, Files, formatFiles } from "./core.ts"
import type { BellOf } from "../../kernel/tables/process.ts"
import { type KernelLayout, kernelLayout } from "../../kernel/tables/memory.ts"
import { newStat, ROOT_INO } from "../../kernel/tables/files.ts"
import { Durable } from "../../kernel/tables/store.ts"
import { coreNamed, Core } from "./core/builds.ts"
import { CheckedCore } from "./core/checked.ts"
import { BIRTH, fixtureBinding } from "./apps/own-core.ts"
import { type TestMemory, memoryFor } from "./page/api/memory.ts"
import { pageTables } from "./page/page-store.ts"
import type { Binding, WorkerCalls } from "../../kernel/worker/task/binding.ts"
import { CASES } from "./cases/shell-cases.ts"
import type { Admit } from "../../kernel/worker/admission/admitted.ts"
import { admit } from "../../kernel/worker/admission/admit.ts"
import { type Admission, companionOf, compile } from "../../kernel/worker/compile.ts"
import { forkInside, isPackedModule, packedOf } from "../../kernel/worker/packed.ts"
import { sh } from "./worker/driver.ts"
import { nearDisk, openNear } from "./late/near-disk.ts"
import { EXEC_CASES } from "./cases/exec-cases.ts"
import { FILE_CASES } from "./cases/file-cases.ts"
import { GUEST_NAMES } from "./guest-names.ts"
import { type HostOptions, Spread } from "../../kernel/worker/options.ts"
import { ADDED_GUESTS, GUESTS, PROGRAMS, RELEASE, WAFFLIFY } from "./places.ts"
import { PROC_CASES } from "./cases/proc-cases.ts"
import { STARTER_CASES } from "./cases/starter-cases.ts"
import { ProgramHost } from "../../kernel/worker/suspend-host.ts"
import { installImage, loadImage, SystemImage } from "../../kernel/late/system-image.ts"
import type { ProgramRow } from "../../kernel/late/start-names.ts"
import { VFORK_CASES } from "./cases/vfork-cases.ts"
import { auditKernel } from "./audit/kernel.ts"
import { auditFiles } from "./audit/files.ts"

/** A disk may be slow, and that is no hang. */
const HANG_MS = 60_000
type Options = Partial<
  Omit<HostOptions, "core"> &
    Pick<Admission, "away"> & {
      readonly bell: BellOf
      /** How many pages of 4 KiB the files may take. */
      readonly pages: number
      /** How many files there may be, because none can leave the memory without a disk. */
      readonly fileRows: number
      /** These programs have an adapter, so this Worker gives them to the one of `bell`. */
      readonly lanes: readonly string[]
      /** With the disk of `LAB_DISK`, whatever that says. */
      readonly disk: boolean
      /** Its number. The first Worker has 0. */
      readonly worker: number
      /** A Worker that differs from the real one, or its files. */
      readonly Host: typeof ProgramHost<WorkerCalls>
      readonly Files: typeof Files
      /** A core that differs from the real one. */
      readonly coreOf: (modules: CoreModules, around: Around) => RustCore
      /** A file of copies for `fork` of a program that the build has packed. */
      readonly copiesOf: (module: WebAssembly.Module, file: number) => Promise<Buffer>
    }
>

export async function boot(
  trace?: (line: string) => void,
  more: Options = {},
  added: readonly string[] = [],
): Promise<ProgramHost<WorkerCalls>> {
  const guests = Array.from(new Set(GUEST_NAMES.concat(ADDED_GUESTS, added)))
  const rows = (await releasedPrograms()).concat(
    guests.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] })),
  )
  return bootWith(
    rows,
    (id) => `${guests.includes(id) ? GUESTS : PROGRAMS}/${id}.wasm`,
    trace,
    more,
  )
}
/** The same with the programs of the pinned release, and no others. */
export const bootReleased = async (more?: Options): Promise<ProgramHost<WorkerCalls>> =>
  bootWith(await releasedPrograms(RELEASE), (id) => `${RELEASE}/${id}.wasm`, undefined, more)
export async function releasedPrograms(folder = PROGRAMS): Promise<ProgramRow[]> {
  if (!folder)
    throw new Error(
      "no folder of programs: `boot` needs LAB_PROGRAMS, `bootReleased` needs WAFFLE_TEST_PROGRAMS",
    )
  return (
    JSON.parse(await readFile(`${folder}/manifest.json`, "utf8")) as { programs: ProgramRow[] }
  ).programs
}
/** A number from outside, for runs with other sizes. */
const chosen = (name: string): number | undefined =>
  process.env[name] ? Number(process.env[name]) : undefined
/** A file system without a disk: it holds what fits into the shared memory. */
async function openInMemory(memory: SharedArrayBuffer, at: KernelLayout): Promise<void> {
  formatFiles(memory, at, Durable.NO)
}
type TestPage = ReturnType<typeof pageTables>
const pagesOf = new WeakMap<Binding["files"], TestPage>()

/** Keep using the page that installed this image and gave its Workers permission to run. */
export function pageFor(files: Binding["files"]): TestPage {
  const found = pagesOf.get(files)
  if (!found) throw new Error("no page for this Worker")
  return found
}

export function joinHost(
  at: KernelLayout,
  tables: TestMemory,
  worker: number,
  bell?: BellOf,
  coreOf = usualCore,
  OwnFiles = Files,
): Binding {
  const owner = pageTables(at, tables, undefined, bell)
  owner.page.allow(worker, BIRTH)
  if (bell) owner.page.allow(bell.worker, BIRTH)
  const { memory, core } = tables
  const binding = fixtureBinding(
    { memory, at, number: worker, bell, birth: BIRTH },
    core,
    coreOf,
    () => new OwnFiles(memory, at, worker + 1),
  )
  pagesOf.set(binding.files, owner)
  return binding
}

/** From now on the program at `path` has the adapter with this number. */
export function adapt(
  worker: Binding["files"],
  { adapted }: SystemImage,
  path: string,
  adapter = 1,
): void {
  const { files } = pageFor(worker)
  const places = files.inRust ? files.inRust.placesOf(files) : files
  const stat = newStat()
  places.actFor(0, 0)
  if (places.stat(ROOT_INO, path, true, stat) !== 0 || !adapted.add(stat, adapter))
    throw new Error(path)
}
/** The same with these programs only. `fileOf` names the file of each, or is what would be in it. Its copies for `fork` are beside the file. With `LAB_DISK` there is a disk, which forgets as much as it can all the time. */
export async function bootWith(
  rows: readonly ProgramRow[],
  fileOf: (id: string) => string | Uint8Array,
  trace?: (line: string) => void,
  more: Options = {},
): Promise<ProgramHost<WorkerCalls>> {
  const load = async (id: string): Promise<Uint8Array> => {
    const file = fileOf(id)
    return typeof file === "string" ? new Uint8Array(await readFile(file)) : file
  }
  const copiesOf = (module: WebAssembly.Module, file: number): Promise<Buffer> => {
    const { id } = packedOf(module)
    const from = fileOf(id)
    if (typeof from !== "string") throw new Error(`nothing is beside ${id}, which is no file`)
    return readFile(join(dirname(from), `${id}${programCopySuffixes[file]!}`))
  }
  return bootImage(new SystemImage(await loadImage(rows, load)), trace, { copiesOf, ...more })
}
/** A core of the build that `LAB_CORE` names. */
export const usualCore = (modules: CoreModules, around: Around): RustCore => {
  const isChecked = coreNamed(process.env.LAB_CORE) !== Core.RUST
  return new (isChecked ? CheckedCore : RustCore)(modules, around)
}
const noCopies = (): Promise<Buffer> => Promise.reject(new Error("the copies have no place"))
export async function bootImage(
  image: SystemImage,
  trace?: (line: string) => void,
  {
    away,
    bell,
    pages,
    fileRows,
    lanes = [],
    disk = Boolean(process.env.LAB_DISK),
    worker = 0,
    Host = ProgramHost<WorkerCalls>,
    Files: OwnFiles = Files,
    copiesOf = noCopies,
    coreOf = usualCore,
    ...more
  }: Options = {},
): Promise<ProgramHost<WorkerCalls>> {
  const openStore = disk ? openNear : openInMemory
  const at = kernelLayout({
    pages: chosen("LAB_PAGES") ?? pages,
    rows: chosen("LAB_ROWS") ?? fileRows,
    processes: chosen("LAB_PROCESSES"),
  })
  const tables = memoryFor(at)
  await openStore(tables.memory, at)
  const binding = joinHost(at, tables, worker, bell, coreOf, OwnFiles)
  const { files } = binding
  await installImage(pageFor(files).files, image)
  for (const { name, paths } of image.entries)
    if (lanes.includes(name)) for (const path of paths) adapt(files, image, path)
  const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
  const admitter = async (): Promise<Admit> => admit
  const host = new Host(binding, image, {
    spread: Spread.NONE,
    trace,
    askTurn: (turn) => void setImmediate(turn),
    compile: (id, source, checked, signal) =>
      compile(id, source, { admitter, away }, checked, signal),
    companion: async ({ module, bytes }, file) => {
      const built = isPackedModule(module) && (forkInside(module) ?? (await copiesOf(module, file)))
      const copies = built || companionOf(bytes(), (from) => synthesize(from).bytes)
      return { module: await WebAssembly.compile(copies), hasAll: !built }
    },
    diagnostic: (text) => process.stderr.write(text),
    ...more,
  })
  host.open()
  return host
}

export type Cases = readonly (readonly [script: string, out: string | undefined, status?: number])[]
/** Run them one after the other in one kernel. Answers how many were wrong. */
export async function runCases(
  host: ProgramHost<WorkerCalls>,
  cases: Cases,
  lines: string[] = [],
  hangMs = HANG_MS,
): Promise<number> {
  let bad = 0
  for (const [script, out, status = 0] of cases) {
    const hang = setTimeout(() => {
      console.log(lines.slice(-60).join(""), "HANG", script, host.describe())
      process.exit(1)
    }, hangMs)
    lines.length = 0
    const got = await sh(host, script)
    clearTimeout(hang)
    const wrong = auditFiles(host.kernel, pageFor(host.files).files).concat(
      auditKernel(host.kernel, { core: coreNamed(process.env.LAB_CORE) }),
    )
    if (out === undefined) console.log(JSON.stringify(got))
    if (wrong.length === 0 && (out === undefined || (got.out === out && got.status === status)))
      continue
    bad++
    console.log(
      lines.slice(-120).join(""),
      "BAD",
      JSON.stringify(script),
      JSON.stringify(got),
      "expected",
      JSON.stringify(out),
      wrong,
    )
  }
  if (nearDisk)
    console.log(
      `forgot ${nearDisk.forgot} times, ${nearDisk.disk.names.brought} directories and ${nearDisk.disk.loaded} pages came back`,
    )
  console.log(
    `${cases.length - bad} of ${cases.length} right`,
    JSON.stringify(host.counters),
    JSON.stringify(countsOf(host.kernel)),
  )
  return bad
}

if (import.meta.main) {
  const lines: string[] = []
  const host = await boot(process.env.TRACE ? (line) => void lines.push(line) : undefined)
  const scripts = process.argv.slice(2)
  const cases =
    scripts.length > 0
      ? scripts.map((script) => [script, undefined, 0] as const)
      : CASES.concat(FILE_CASES, PROC_CASES, EXEC_CASES, VFORK_CASES, STARTER_CASES)
  const bad = await runCases(host, cases, lines)
  if (host.core instanceof CheckedCore) console.log(host.core.tally.report())
  if (process.env.LOOP) await time(host, process.env.LOOP)
  process.exit(bad)
}

/** Milliseconds per command in a shell loop, with the empty loop taken off. */
async function time(host: ProgramHost<WorkerCalls>, command: string): Promise<void> {
  const count = 200
  const script = (body: string): string =>
    `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const empty = await sh(host, script(":"))
    const full = await sh(host, script(`${command} >/dev/null`))
    if (full.out !== `${count}\n`) throw new Error(JSON.stringify(full))
    times.push((full.ms - empty.ms) / count)
  }
  times.sort((a, b) => a - b)
  console.log(command, "median", times[10]!.toFixed(4), "ms, fastest", times[0]!.toFixed(4))
}
