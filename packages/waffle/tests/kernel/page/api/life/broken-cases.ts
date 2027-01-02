/**
 * The end of a runtime whose tables are broken, in a real browser. The volume has saved a file, and then the row of its name is
 * broken in memory. Whoever finds that, the app hears once which row it is, and each call that waits or comes later says the same.
 * Nothing is saved from then on, nothing of the runtime is left on the page, and the next one finds what was saved before.
 */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { Machine, StartMachine } from "../../../../../kernel/page/api/page.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { BrokenWord } from "../../../../../kernel/core/shared-numbers.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { DentryField as D, Head } from "../../../../../kernel/tables/store.ts"
import { G, HOME, PAGE_OWNER, P, PROC_BASE } from "../../../../../kernel/tables/layout.ts"
import { Over } from "../../../../../kernel/tables/apps.ts"
import { ROOT_INO } from "../../../../../kernel/tables/files.ts"
import { FileRows } from "../../../core/file-rows.ts"
import { bytesAt, moduleOf } from "../adapters/cases.ts"
import { FIRST, hasPrinted, LETTERS, NOTE } from "../boot/tools.ts"
import { DASH, ENV, type PageCase, Place } from "../case.ts"
import { Looking } from "../terminals/looking.ts"
import { inVolume, leftBy, until, withRuntime } from "./tools.ts"

/** Who finds it. */
const Finder = {
  PAGE: "found by the page",
  PROGRAM: "found by a program",
  LANE: "found by a program behind a lane",
  DISK: "found by the disk Worker",
  LAST_SAVE: "found by the last save, when the app ends the runtime",
  /** Its Worker was ended before it could tell anybody, or give the lock back. */
  GONE: "found by a Worker that has gone with the lock",
} as const
type Finder = (typeof Finder)[keyof typeof Finder]

const FOLDER = "/work"
const NAME = "saved"
const SAVED = `${FOLDER}/${NAME}`
const UNSAVED = "/work/unsaved"
const CONTENTS = "saved before the failure"
/** Which program the shell has to start. */
const WANTED = "/tmp/wanted"
const TOOL = "/usr/bin/tool"
/** The same program behind a lane. */
const LANE_TOOL = "/usr/bin/lane-tool"
const NO_ADAPTER = "export default () => ({ imports: {} })"
/** What a command says that `dispose()` ends. */
const ENDED_WITH_RUNTIME = "Runtime was disposed while running a command"
/** `ground::Place`. */
const ENTRY_WITHOUT_CHILD = 1
/** No process has this row. */
const NOBODY = 0x7fffffff
const SOME_PROCESSES = 8
const LETTERS_COUNT = 1000

type Files = Machine["files"]

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
/** What a call says that has to fail. */
const refusal = (call: Promise<unknown>): Promise<string> =>
  call.then((answer) => `it answered ${JSON.stringify(answer)}`, message)

const isFoundBySave = (finder: Finder): boolean =>
  finder === Finder.DISK || finder === Finder.LAST_SAVE
const rowOf = ({ at }: Files, entry: number): number => (entry - at.dentry) / D.WORDS
/** Breaks the row of a name so that the next save takes it first. Answers what the app has to hear of it. The lock is held. */
function breakSave(files: Files, entry: number): string {
  const { w } = files
  const row = rowOf(files, entry)
  w[entry + D.PARENT] = 0
  w[entry + D.DIRTY] = w[Head.DIRTY_DENTRIES]!
  w[Head.DIRTY_DENTRIES] = row
  return `Broken kernel table: entry without parent at row ${row}`
}
/** The same for each finder. */
function breakRow(files: Files, finder: Finder): string {
  const { w, memory } = files
  const rows = new FileRows(files)
  const entry = rows.entryIn(w[rows.entryIn(ROOT_INO, "work") + D.CHILD]!, NAME)
  if (isFoundBySave(finder)) return breakSave(files, entry)
  const row = rowOf(files, entry)
  w[entry + D.CHILD] = 0
  if (finder === Finder.GONE) leaveWithLock(new Int32Array(memory), row)
  return `Broken kernel table: entry without child at row ${row}`
}
/** As the first Worker leaves it that is ended right after the trap. Nobody can walk through the processes either. */
function leaveWithLock(words: Int32Array, row: number): void {
  words[G.Broken] = (row << BrokenWord.PLACE_BITS) | ENTRY_WITHOUT_CHILD
  for (let slot = 0; slot < SOME_PROCESSES; slot++)
    words[PROC_BASE + slot * P.WORDS + P.Parent] = NOBODY
}
async function breakUnderLock(files: Files, leave: boolean, change: () => string): Promise<string> {
  const lock = new LockKeeper(files, leave ? HOME : PAGE_OWNER)
  if (!(await until(() => lock.tryTake())))
    throw new Error("could not take the lock to break the row")
  try {
    return change()
  } finally {
    if (!leave) lock.drop()
  }
}
function broken(files: Files, finder: Finder): Promise<string> {
  return breakUnderLock(files, finder === Finder.GONE, () => breakRow(files, finder))
}

/** Has it found, and checks what the finder's own call says, if it has one. */
async function find(
  { runtime }: Place,
  waiting: Waiting,
  finder: Finder,
  reason: string,
): Promise<void> {
  const { filesystem } = runtime
  const calls: Partial<Record<Finder, () => Promise<string | undefined>>> = {
    // A folder looks for the last name by itself. A call with a whole path walks along it first, which finds the row but can't name it.
    [Finder.PAGE]: () => refusal(filesystem.root(FOLDER).then((folder) => folder.unlink(NAME))),
    [Finder.PROGRAM]: () => waiting.unlink(TOOL),
    [Finder.LANE]: () => waiting.unlink(LANE_TOOL),
    [Finder.DISK]: () => refusal(filesystem.sync()),
    [Finder.LAST_SAVE]: () => refusal(runtime.dispose()),
  }
  const said = await calls[finder]?.()
  if (said !== undefined) mustBe(`the call that was ${finder}`, said, reason)
}
function mustBe(what: string, got: unknown, right: unknown): void {
  if (got !== right) throw new Error(`${what}: ${got}, not ${right}`)
}

/** What the page's window hears, which should be nothing: `onError` has told it. */
class Uncaught {
  readonly heard: string[] = []
  private readonly hear = (event: Event): void => {
    const { error, reason } = event as Event & {
      readonly error?: unknown
      readonly reason?: unknown
    }
    this.heard.push(message(error ?? reason))
  }
  constructor() {
    for (const type of ["error", "unhandledrejection"]) addEventListener(type, this.hear)
  }
  end(): void {
    for (const type of ["error", "unhandledrejection"]) removeEventListener(type, this.hear)
  }
}

/** What waits in the system while the row is found. */
interface Waiting {
  /** Has this program take the name of the saved file away. Answers what the page hears of that, if there is anybody to ask. */
  unlink(tool: string): Promise<string | undefined>
  /** Checks how it has ended. A command says one of these. */
  settled(reasons: readonly string[]): Promise<void>
}
type Begin = (runtime: Runtime) => Promise<Waiting>
async function command(runtime: Runtime): Promise<Waiting> {
  const process = runtime.spawn(TOOL, ["wait"])
  const ended = refusal(process.result)
  await process.pid
  return {
    unlink: (tool) => refusal(runtime.run(tool, ["unlink", SAVED])),
    async settled(reasons) {
      const reason = await ended
      if (!reasons.includes(reason)) throw new Error(`the command that waits: ${reason}`)
    },
  }
}
/**
 * The page can't start anything beside this system, so its shell waits for the name of the program. A browser may let the shell go on
 * for a moment after the end. No program can start then, and the shell would say so after the letters. And `dispose()` kills its
 * programs a moment before it, so it could say that the first one was killed.
 */
const SHELL = `exec 2> /dev/null
${FIRST} ${LETTERS} ${LETTERS_COUNT} exit ${NOTE}
while ! test -s ${WANTED}; do sleep 0.01; done
$(cat ${WANTED}) unlink ${SAVED}
sleep 1000`
async function booted(runtime: Runtime): Promise<Waiting> {
  const { console, result } = await runtime.boot(DASH, { args: ["-c", SHELL], env: ENV })
  await hasPrinted(runtime)
  const outcome = result.then(({ kind }) => kind, message)
  return {
    async unlink(tool) {
      // The system may be over before the page hears that this is written.
      runtime.filesystem.writeFile(WANTED, tool).catch(() => {})
      return undefined
    },
    async settled() {
      mustBe("how the booted system has ended", await outcome, "stopped")
      // Nobody has read it so far.
      const printed = await new Looking(console).letters(Infinity)
      mustBe("what it has printed", printed, `it ends after ${LETTERS_COUNT}`)
    },
  }
}
const SYSTEMS: Readonly<Record<string, Begin>> = {
  "with a command that waits": command,
  "in a booted system": booted,
}

/** What the app hears of it, and how it stood with the disk at that moment. */
interface Heard {
  readonly text: string
  readonly saves: number
  readonly isSaving: boolean
}
function heardIn({ files: { w } }: Place, error: unknown): Heard {
  return {
    text: message(error),
    saves: w[Head.COMMITS]!,
    isSaving: w[Head.COMMITTING] !== 0,
  }
}

async function goThrough(place: Place, finder: Finder, begin: Begin): Promise<void> {
  const { runtime } = place
  const { filesystem } = runtime
  await filesystem.writeFileDurable(SAVED, CONTENTS)
  const waiting = await begin(runtime)
  await filesystem.writeFile(UNSAVED, CONTENTS)
  const reason = await broken(place.files, finder)
  const words = new Int32Array(place.files.memory)
  await find(place, waiting, finder, reason)
  if (!(await until(() => runtime.disposed))) throw new Error("the runtime goes on")
  const first = words[G.Broken]
  // The end of the runtime ends its programs first, and then it saves.
  await waiting.settled(finder === Finder.LAST_SAVE ? [reason, ENDED_WITH_RUNTIME] : [reason])
  const calls: Readonly<Record<string, () => Promise<unknown>>> = {
    "dispose()": () => runtime.dispose(),
    "dispose() once more": () => runtime.dispose(),
    "a later read": () => filesystem.readText(SAVED),
    "a later command": () => runtime.run(TOOL),
    "a later system": () => runtime.boot(TOOL),
  }
  for (const [what, call] of Object.entries(calls)) mustBe(what, await refusal(call()), reason)
  mustBe("why the system is over", words[G.Over], Over.STOPPED)
  mustBe("the first place", words[G.Broken], first)
}
/** All that the app has heard, which is one thing. Whatever is on the disk was there by then, or on its way. */
function checkHeard({ files: { w } }: Place, heard: readonly Heard[], finder: Finder): void {
  const [first] = heard
  if (!first || heard.length > 1)
    throw new Error(`onError heard ${JSON.stringify(heard.map(({ text }) => text))}`)
  if (first.isSaving && !isFoundBySave(finder)) return
  mustBe("the saves after that", w[Head.COMMITS]! - first.saves, 0)
}

/** One runtime from its start to its end. */
async function live(options: RuntimeOptions, finder: Finder, begin: Begin): Promise<void> {
  const heard: Heard[] = []
  const onError = (error: unknown): void => void heard.push(heardIn(place, error))
  const place = new Place({ ...options, onError })
  const adapter = moduleOf(NO_ADAPTER)
  try {
    const source = (): Promise<Uint8Array> => bytesAt("/tool.wasm")
    place.runtime.registerAdapter("none", adapter)
    await installPrograms(place.runtime, [
      {
        name: "tools",
        programs: [
          { path: TOOL, source },
          { path: LANE_TOOL, source, adapter: "none" },
        ],
      },
    ])
    await goThrough(place, finder, begin)
    checkHeard(place, heard, finder)
  } finally {
    await place.runtime.dispose().catch(() => {})
    URL.revokeObjectURL(adapter)
  }
}
/** The system is there, and the start goes on. Then a row breaks, and the disk Worker finds it and ends. */
function breakInStart(start: StartMachine, hear: (reason: string) => void): StartMachine {
  return async (...given) => {
    const machine = await start(...given)
    const { files } = machine
    const { memory } = files
    const reason = await breakUnderLock(files, false, () =>
      breakSave(files, new FileRows(files).entryIn(ROOT_INO, "etc")),
    )
    hear(reason)
    files.askSync()
    const words = new Int32Array(memory)
    if (!(await until(() => Atomics.load(words, G.Broken) !== BrokenWord.NONE)))
      throw new Error("the disk Worker has found nothing")
    return machine
  }
}
/** The start fails with it, and the volume is not lost. */
async function startInVain(options: RuntimeOptions): Promise<void> {
  const heard: string[] = []
  let reason = "no row is broken"
  const start = breakInStart(Place.start, (found) => (reason = found))
  const onError = (error: unknown): void => void heard.push(message(error))
  const { runtime } = new Place({ ...options, onError }, start)
  const { filesystem } = runtime
  filesystem.onOwnershipLost = (loss) => void heard.push(`lost: ${loss.message}`)
  mustBe("the start", await refusal(filesystem.ready()), reason)
  mustBe("dispose()", await refusal(runtime.dispose()), reason)
  mustBe("what the app has heard", heard.join(), reason)
  mustBe("whether the volume is lost", filesystem.ownershipLost, false)
}
const save = (options: RuntimeOptions): Promise<unknown> =>
  withRuntime(options, ({ filesystem }) => filesystem.writeFileDurable(SAVED, CONTENTS))

/** `use` leaves nothing in the page, and what was saved before is still there. */
const brokenCase = (name: string, use: (options: RuntimeOptions) => Promise<void>): PageCase => ({
  name: `a broken table ${name}`,
  right: { left: {}, uncaught: [], saved: CONTENTS },
  async got(before) {
    await before.runtime.dispose()
    const options = inVolume("broken-table")
    const uncaught = new Uncaught()
    try {
      const left = await leftBy(() => use(options))
      const saved = await withRuntime(options, ({ filesystem }) => filesystem.readText(SAVED))
      return { left, uncaught: uncaught.heard, saved }
    } finally {
      uncaught.end()
    }
  },
})

export const brokenCases: readonly PageCase[] = Object.entries(SYSTEMS)
  .flatMap(([system, begin]) =>
    Object.values(Finder).map((finder) =>
      brokenCase(`${system}, ${finder}`, (options) => live(options, finder, begin)),
    ),
  )
  .concat(
    brokenCase(`in a start, ${Finder.DISK}`, async (options) => {
      await save(options)
      await startInVain(options)
    }),
  )
