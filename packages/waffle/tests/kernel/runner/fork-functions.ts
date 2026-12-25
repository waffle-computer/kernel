/**
 * Which functions a program has on its stack when it forks: the list that a recipe gives to the program build, as
 * `usualForks`. It runs ordinary commands in the shells and in `git`, and writes the names as JSON.
 *
 * Usage: bun tests/kernel/runner/fork-functions.ts PROGRAM.wasm NAMED.wasm [OTHERS_DIRECTORY]
 *
 * PROGRAM is what `stageProgram` published, with everything else that it wrote beside it, and NAMED the same program with names,
 * which `stageProgram` writes when `WAFFLE_NAMED_PROGRAMS_DIR` is set. The other programs that the commands start come
 * from the pinned release or from OTHERS_DIRECTORY.
 */
import { basename } from "node:path"
import { FORK_SCRIPTS, GIT_SCRIPTS, TYPED } from "../../../../../lab/programs/fork-scripts.ts"
import { walkArena } from "../../../interrupt/arena-walk.ts"
import { extractRewindMap, type RewindMap } from "../../../interrupt/rewind-map.ts"
import { ENV, run, sh, type Terminal } from "../../../kernel/worker/driver.ts"
import { arenaOf, type Image } from "../../../kernel/worker/program.ts"
import type { Task } from "../../../kernel/core.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { type PackedProgramOperation, preparedNames } from "../../../../../tools/program-pack.ts"
import { bootWith, releasedPrograms as rowsIn } from "../check.ts"
import { releasedPrograms } from "./places.ts"

/** From one typed line to the next. */
const TYPING_MS = 250
const LIMIT_MS = 60_000
const GIT = "git"

/** Notes what each fork of one program saved. */
class NotingHost extends SuspendHost {
  static watched = ""
  static map: RewindMap
  /** The functions, by their index in the program. */
  static readonly seen = new Set<number>()
  static forks = 0
  private note(image: Image): void {
    if (image.program.name !== NotingHost.watched) return
    const { map, seen } = NotingHost
    NotingHost.forks++
    const { lazyOrdinals } = walkArena(image.place.guest.bytes, arenaOf(image), map)
    for (const ordinal of lazyOrdinals) seen.add(map.closures[ordinal]!.finalFuncIdx)
  }
  protected override lend(image: Image): void {
    this.note(image)
    super.lend(image)
  }
  protected override copyApart(
    image: Image,
    parent: Task,
    goOn: (copy: Image, child: Task) => void,
  ): Image | undefined {
    this.note(image)
    return super.copyApart(image, parent, goOn)
  }
}

/** Lines at a shell's prompt, one after the other, whatever it answers. */
async function type(host: SuspendHost, shell: string, lines: readonly string[]): Promise<void> {
  const encoder = new TextEncoder()
  const opened = Promise.withResolvers<Terminal>()
  const nothing = (): void => {}
  const ended = run(host, {
    argv: [`/usr/bin/${shell}`, "-i"],
    env: { ...ENV, PS1: "@> " },
    stdout: nothing,
    stderr: nothing,
    terminal: { rows: 24, columns: 80, onReady: opened.resolve },
  })
  const terminal = await opened.promise
  for (const line of lines) {
    await Bun.sleep(TYPING_MS)
    terminal.type(encoder.encode(line))
  }
  await inTime(ended, "the prompt")
}
async function inTime<T>(work: Promise<T>, what: string): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>()
  const limit = setTimeout(() => reject(new Error(`${what} hangs`)), LIMIT_MS)
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(limit)
  }
}

/** The names of the functions that were on the stack of this program, sorted. */
export async function functionsInForks(
  path: string,
  named: Uint8Array,
  { functions }: PackedProgramOperation["receipt"],
  others: string,
): Promise<readonly string[]> {
  const id = basename(path, ".wasm")
  NotingHost.watched = id
  NotingHost.map = extractRewindMap(await Bun.file(path).bytes())
  const host = await bootWith(
    await rowsIn(others),
    (program) => (program === id ? path : `${others}/${program}.wasm`),
    undefined,
    { Host: NotingHost },
  )
  const shell = id === GIT ? "dash" : id
  const scripts =
    id === GIT
      ? GIT_SCRIPTS
      : FORK_SCRIPTS.filter(({ bash }) => !bash || id === "bash").map(({ script }) => script)
  await sh(host, "mkdir -p /work")
  for (const script of scripts)
    await inTime(sh(host, script, { argv: [`/usr/bin/${shell}`, "-c", script] }), script)
  await type(host, id, TYPED[id] ?? [])
  const names = preparedNames(named, functions)
  return Array.from(new Set(Array.from(NotingHost.seen, (index) => names.get(index) ?? "")))
    .filter(Boolean)
    .toSorted()
}

if (import.meta.main) {
  const [path, named, others = await releasedPrograms()] = process.argv.slice(2) as [
    string,
    string,
    string?,
  ]
  const derivation = await Bun.file(path.replace(/\.wasm$/, "-program.json")).json()
  const { receipt } = derivation.operations.at(-1) as PackedProgramOperation
  const names = await functionsInForks(path, await Bun.file(named).bytes(), receipt, others)
  if (names.length === 0) throw new Error(`${path} had no function on its stack in a fork`)
  console.error(`${NotingHost.forks} forks, ${names.length} functions`)
  console.log(JSON.stringify(names, null, 2))
  process.exit(0)
}
