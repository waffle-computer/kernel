/**
 * What can happen to the second file with copies for `fork`: it is missing, cut off, late, without an end or from another build. When a file
 * is no good, the page makes all copies itself. A `fork` fails only when the tool for that is missing too.
 */
import { isDeepStrictEqual } from "node:util"
import { type Endless, endlessModule, endlessPage } from "../endless.ts"
import type { BashFunctions } from "../noted-forks.ts"
import type { Ended, KernelPage } from "../runner/kernel-page.ts"
import { TWO_WAYS, TWO_WAYS_THREADS } from "../packed.ts"
import { fromAll } from "./all-workers.ts"
import { type Answer, Files, type ForkPage, give, Needed, Program } from "./fork-page.ts"

export interface ForkCase {
  readonly name: string
  readonly work: (forks: ForkPage) => Promise<string | undefined>
}
/** The released shell whose copies are files. `dash` has its own inside, and runs the scripts around it. */
const PROGRAM = Program.Bash
const SAYS_SO = "I/O error"
const Killed = { Term: 143, Kill: 137 } as const
const LATER_MS = 300
const ENDED_MS = 10_000
const LOOK_MS = 20
const NOT_FOUND = 404

const nothing: Answer = () => new Response("", { status: NOT_FOUND })
const cut: Answer = async (file) => new Response((await file.arrayBuffer()).slice(0, 9999))
const delayed =
  (answer: Answer): Answer =>
  async (file) => {
    await Bun.sleep(LATER_MS)
    return answer(file)
  }
/** What the page's owner hears of them. */
const Reason = { Missing: `refused ${NOT_FOUND}`, Wrong: "invalid 200" } as const
type Reason = (typeof Reason)[keyof typeof Reason]
const TOOL_MISSING = `wafflify.wasm ${Reason.Missing}`
/** The first try may get what a cache has, so there is a second one. */
const TRIES = 2
/** So often a program that can't go on without its copies asks for them, before it is killed. */
const LATE_FORKS = 5

/** Answers the ones that aren't right. */
const wrongs = (all: Readonly<Record<string, readonly [isRight: boolean, got: unknown]>>) =>
  Object.entries(all)
    .filter(([, [isRight]]) => !isRight)
    .map(([what, [, got]]) => `${what}: ${JSON.stringify(got)}`)
    .join("\n") || undefined

/** All ordinary commands, with one function only in the second file. */
function taken(what: string, isLate: boolean): ForkCase["work"] {
  return async (forks) => {
    const expected = await forks.usually()
    await forks.begin({ [PROGRAM]: what }, { isLate })
    const got = await forks.outputs(PROGRAM)
    const counted = await fromAll<{ unforeseen: number }>(forks.page, "counters")
    const unforeseen = counted.reduce((sum, each) => sum + each.unforeseen, 0)
    const { rest, tool } = forks.asked
    const wrong = got.filter((line, at) => line !== expected[at])
    return wrongs({
      outputs: [wrong.length === 0, wrong.slice(0, 3)],
      // Whoever looks before the fork never finds something new after it.
      "found after the fork": [unforeseen === (isLate ? rest : 0), unforeseen],
      "the second file": [what !== Files.Usual || rest === 0, rest],
      "copies made in the page": [tool === 0, tool],
    })
  }
}

const LINES = [
  "x=$(echo first)",
  "echo got $x",
  "(echo below)",
  "x=$(echo second)",
  "echo then $x",
  "echo end",
]
/**
 * A shell with a prompt goes on after a command that failed. The other shell runs it, and has all of its own copies. It
 * types a line when the next prompt is there, because `dash` forgets what it has already read from a pipe when a command
 * fails.
 */
const talk = (forks: ForkPage, program: Program = PROGRAM) =>
  forks.sh(
    `: >said; prompts=0
for line in ${LINES.map((line) => `'${line}'`).join(" ")}; do
  prompts=$((prompts + 1))
  until [ "$(grep -c '^ready$' said)" -ge $prompts ]; do
    if grep -q '^over$' said; then exit; fi
    sleep 0.02
  done
  echo "$line"
done | { PS1='ready
' ${program} -i 2>>said; echo "status $?"; echo over >>said; }
cat said >&2`,
  )
/** What `talk` prints when every command works. */
const TALKED = "got first\nbelow\nthen second\nend\nstatus 0\n"

/** Either of the files of copies. */
type EitherFile = typeof Needed.Usual | typeof Needed.Rest
interface BadFile {
  readonly which: EitherFile
  readonly answer: (file: Response, forks: ForkPage) => Response | Promise<Response>
  readonly reason: Reason
}
/** One of the files is no good, so the page makes all copies. Its owner hears of the file once. */
function replaced(
  what: string,
  { which, answer, reason }: BadFile,
  isLate: boolean,
): ForkCase["work"] {
  const name = `${PROGRAM}.${which === Needed.Usual ? "fork" : "fork-rest"}.wasm`
  return async (forks) => {
    await forks.begin({ [PROGRAM]: what }, { isLate })
    forks.answers[which] = (file) => answer(file, forks)
    const { out } = await talk(forks)
    const { asked } = forks
    const told = await forks.told()
    return wrongs({
      output: [out === TALKED, out],
      "asked for the file": [asked[which] === TRIES, asked],
      "asked for the tool": [asked.tool === 1, asked],
      "the page heard": [told.join() === `${name} ${reason}`, told],
      tables: await sound(forks),
    })
  }
}
/** The page can't make the copies either. */
function refused(what: string, answer: Answer, isLate: boolean): ForkCase["work"] {
  return async (forks) => {
    await forks.begin({ [PROGRAM]: what }, { isLate })
    Object.assign(forks.answers, { rest: answer, tool: nothing })
    const { out, err } = await talk(forks)
    const expected = isLate ? `status ${Killed.Kill}\n` : "got\nbelow\nthen\nend\nstatus 0\n"
    const asked = { ...forks.asked }
    // Two of the lines need the second file, and each fails at once.
    const failed = isLate ? LATE_FORKS : 2
    const told = await forks.told()
    Object.assign(forks.answers, { rest: give, tool: give })
    const again = await talk(forks)
    return wrongs({
      "without it": [out === expected, out],
      "what it says": [isLate || err.includes(SAYS_SO), err.slice(0, 300)],
      // Once more the first time, and later always past the cache.
      "asked again": [asked.rest === TRIES + failed - 1 && asked.tool === failed, asked],
      "the page heard": [told.filter((line) => line === TOOL_MISSING).length === asked.tool, told],
      "once it comes": [again.out === TALKED, again.out],
      "the tool in the end": [forks.asked.tool === asked.tool, forks.asked],
      tables: await sound(forks),
    })
  }
}
/** The kernel says one thing about a file that did not come, and nothing else. */
async function sound(forks: ForkPage): Promise<readonly [boolean, string]> {
  const wrong = await forks.page.call<readonly string[]>("pageAudit")
  return [wrong.length === 0, wrong.join("\n")]
}
/** The second file is asked for and doesn't come. */
interface Held {
  /** Whoever has asked for the file waits in its fork from then on, until `open` lets the file come. */
  readonly isAsked: Promise<true>
  readonly open: () => void
}
/** The second file takes as long as `work`, also when that throws. */
async function whileHeld<T>(forks: ForkPage, work: (held: Held) => Promise<T>): Promise<T> {
  const { promise: isOpen, resolve: open } = Promise.withResolvers<void>()
  const { promise: isAsked, resolve: ask } = Promise.withResolvers<true>()
  forks.answers.rest = async (file) => {
    ask(true)
    await isOpen
    return file
  }
  try {
    return await work({ isAsked, open })
  } finally {
    open()
  }
}
/** It writes its number down before the fork that waits. */
const WAITS = `${PROGRAM} -c 'echo $$ >pid; x=$(echo a); echo got $x; :' & `
async function next(forks: ForkPage): Promise<readonly [boolean, string]> {
  const { out } = await forks.sh(`${PROGRAM} -c 'x=$(echo a); echo got $x; :'`)
  return [out === "got a\n", out]
}
function signalled(what: string, name: "TERM" | "KILL", isLate: boolean): ForkCase["work"] {
  const status = name === "TERM" ? Killed.Term : Killed.Kill
  // The C library holds signals back while it forks, as musl does, and `bash` blocks this one even before. So it ends
  // once the file is there.
  const needsFile = name === "TERM"
  const signal = async (forks: ForkPage, { isAsked, open }: Held) => {
    const running = forks.sh(`${WAITS} wait $!; echo status $?`)
    // A shell that ends without asking is wrong too, and nobody has to wait for it.
    await Promise.race([isAsked, running])
    await forks.sh(`read pid <pid; kill -${name} $pid`)
    if (needsFile) open()
    const { out } = await running
    const { rest, tool } = forks.asked
    return { out, rest, tool }
  }
  return async (forks) => {
    await forks.begin({ [PROGRAM]: what }, { isLate })
    const { out, rest, tool } = await whileHeld(forks, (held) => signal(forks, held))
    return wrongs({
      output: [out === `status ${status}\n`, out],
      asked: [rest === 1 && tool === 0, { rest, tool }],
      "the next one": await next(forks),
      tables: await sound(forks),
    })
  }
}
/** The last of these starts the shell and hears how it ends, so it has to go on when another one ends. */
const [WORKERS, STARTS_IN] = [4, 3]
/** Where the two shells are, once the one in the background waits for its file. */
interface Places {
  readonly waiting: number
  readonly other: number
}
/** Undefined when one of the shells isn't there any more. */
async function placesOf(page: KernelPage): Promise<Places | undefined> {
  const script = "read pid <pid; read other <other; kill -0 $pid $other && echo $pid $other"
  const { out, status } = await page.call<Ended>("on", STARTS_IN, "sh", script, {})
  const [pid, other] = out.trim().split(" ").map(Number)
  if (status !== 0 || !pid || !other) return undefined
  const workerOf = (process: number): Promise<number> => page.call("workerOf", process)
  return { waiting: await workerOf(pid), other: await workerOf(other) }
}
/** Ends the Worker in which a shell waits for its file. Answers what the other shell has said about that, or what is wrong before. */
async function endWaiting(
  { page }: ForkPage,
  { isAsked }: Held,
  script: string,
  isMarked: boolean,
): Promise<Ended | string> {
  const running = page.call<Ended>("on", STARTS_IN, "sh", script, {})
  const first = await Promise.race([isAsked, running])
  if (first !== true) return `it never asks for the second file: ${JSON.stringify(first)}`
  const places = await placesOf(page)
  if (!places) return "the shell that waits for the second file is gone"
  const { waiting, other } = places
  // Without its Worker nobody could say what comes of this.
  if (waiting === STARTS_IN || waiting === other)
    return `it waits beside others: ${JSON.stringify(places)}`
  await page.call("kill", waiting, isMarked)
  return running
}
function ended(what: string, isMarked: boolean, isLate: boolean): ForkCase["work"] {
  return async (forks) => {
    const busy = { workers: WORKERS, warm: WORKERS, host: { spread: "busy" }, isLate }
    await forks.begin({ [PROGRAM]: what }, busy)
    // So that the other Workers know the program, and the shell in the background goes to one of them.
    const many = `for i in 1 2 3 4 5 6; do ${PROGRAM} -c 'sleep 0.1; :' & done; wait`
    const script = `echo $$ >other; ${WAITS} wait $!; echo ended with $?; ${PROGRAM} -c '(echo b); :'`
    const said = await whileHeld(forks, async (held) => {
      await forks.sh(many)
      return endWaiting(forks, held, script, isMarked)
    })
    if (typeof said === "string") return said
    const { out, status } = said
    return wrongs({
      output: [out === `ended with ${Killed.Kill}\nb\n` && status === 0, { out, status }],
      "the next one": await next(forks),
      tables: await sound(forks),
    })
  }
}
/**
 * Processes move between Workers, and the second file takes a while, so some Workers have it and others don't. When it is
 * missing, one of them makes all copies, also for those that have the first file.
 */
function spread(what: string, isLate: boolean, answer: Answer = give): ForkCase["work"] {
  return async (forks) => {
    const expected = await forks.usually()
    await forks.begin(
      { [PROGRAM]: what },
      { workers: 5, warm: 5, host: { spread: "stages" }, isLate },
    )
    forks.answers.rest = delayed(answer)
    // The first ones all wait for the same file.
    const one = `${PROGRAM} -c 'x=$(echo a | cat); echo $x | cat; :'`
    const many = await forks.sh(`for i in 1 2 3 4 5 6; do ${one} & done; wait`)
    const got = await forks.outputs(PROGRAM)
    const wrong = got.filter((line, at) => line !== expected[at])
    const { tool } = forks.asked
    return wrongs({
      "six at once": [many.out === "a\n".repeat(6), many.out],
      outputs: [wrong.length === 0, wrong.slice(0, 3)],
      "asked for the tool": [tool === (answer === give ? 0 : 1), tool],
      tables: await sound(forks),
    })
  }
}

const EACH_FILE_ONCE: Readonly<Record<Needed, number>> = { usual: 1, rest: 1, tool: 0 }
const OFTEN = "often 4 5\n"
const SELDOM = "seldom 46 200\n"
/** Long after the test is over. */
const KEPT: ResponseInit = { headers: { "cache-control": "max-age=600" } }
const beginWays = (forks: ForkPage, isNamed = true): Promise<void> => forks.begin({}, { isNamed })

/** The server hasn't got the right file yet, nor the tool. A cache keeps its answer, and then the server has both. */
function kept(answer: Answer, isNewPage: boolean): ForkCase["work"] {
  return async (forks) => {
    await beginWays(forks)
    Object.assign(forks.answers, { rest: answer, tool: nothing })
    const first = await forks.sh(`${TWO_WAYS} seldom`)
    if (isNewPage) await beginWays(forks)
    else Object.assign(forks.answers, { rest: give, tool: give })
    const before = forks.asked.tool
    const again = await forks.sh(`${TWO_WAYS} seldom`)
    return wrongs({
      "without the right file": [first.out === "seldom -1 200\n", first],
      "once it is there": [again.out === SELDOM, again],
      "copies made in the page": [forks.asked.tool === before, forks.asked],
      tables: await sound(forks),
    })
  }
}
const keptCases = Object.entries({
  "a 404": () => new Response("", { ...KEPT, status: NOT_FOUND }),
  "a file of another build": (_, forks) =>
    new Response(forks.file(TWO_WAYS, Files.Older, ".fork-rest").body, KEPT),
} satisfies Record<string, (file: Response, forks: ForkPage) => Response>).flatMap(
  ([what, answer]) =>
    [false, true].map((isNewPage): ForkCase => ({
      name: `${TWO_WAYS}: ${what} that a cache keeps is asked for again${isNewPage ? ", also after a reload" : ""}`,
      work: (forks) => kept((file) => answer(file, forks), isNewPage)(forks),
    })),
)

/** One file is from before the list in the recipe changed. The function of this fork is in neither of the two. */
const mixed = (id: string, which: EitherFile): ForkCase => ({
  name: `${id}: the ${which === Needed.Usual ? "first" : "second"} file is from the same program with another list`,
  async work(forks) {
    await beginWays(forks)
    const [way, ending, right] =
      which === Needed.Usual ? ["often", ".fork", OFTEN] : ["seldom", ".fork-rest", SELDOM]
    forks.answers[which] = () => forks.file(id, Files.Older, ending)
    const { out } = await forks.sh(`${id} ${way}; ${id} ${way}; ${id} often`)
    const told = await forks.told()
    return wrongs({
      output: [out === right.repeat(2) + OFTEN, out],
      "the page heard": [told.join() === `${id}${ending}.wasm ${Reason.Wrong}`, told],
      files: [forks.asked[which] === TRIES && forks.asked.tool === 1, forks.asked],
      tables: await sound(forks),
    })
  },
})
/** Nobody has made a mistake then, so nobody hears anything. */
const unnamed = (id: string): ForkCase => ({
  name: `${id}: nobody says where its files are`,
  async work(forks) {
    await beginWays(forks, false)
    const { out } = await forks.sh(`${id} often; ${id} seldom; ${id} often`)
    const { usual, rest, tool } = forks.asked
    const told = await forks.told()
    return wrongs({
      output: [out === OFTEN + SELDOM + OFTEN, out],
      asked: [usual + rest === 0 && tool === 1, forks.asked],
      "the page heard": [told.length === 0, told],
      tables: await sound(forks),
    })
  },
})
const onlyOtherAsks = (id: string): ForkCase => ({
  name: `${id}: only its other fork asks for the second file`,
  async work(forks) {
    await beginWays(forks)
    const often = await forks.sh(`${id} often; ${id} often`)
    const { usual, rest } = forks.asked
    const seldom = await forks.sh(`${id} seldom; ${id} seldom`)
    return wrongs({
      "the fork that the build knows": [often.out === OFTEN.repeat(2), often],
      "its files": [usual === 1 && rest === 0, { usual, rest }],
      "the other one": [seldom.out === SELDOM.repeat(2), seldom],
      "all files": [isDeepStrictEqual(forks.asked, EACH_FILE_ONCE), forks.asked],
      tables: await sound(forks),
    })
  },
})
/** The page doesn't wait for an end that never comes, and leaves no connection open. */
const withoutEnd = (what: string, make: (file: Response) => Promise<Endless>): ForkCase => ({
  name: `${TWO_WAYS}: ${what} never ends`,
  async work(forks) {
    await beginWays(forks)
    let open = 0
    forks.answers.rest = async (file) => {
      const { answer, closed } = await make(file)
      open++
      void closed.then(() => open--)
      return answer
    }
    const { out } = await forks.sh(`${TWO_WAYS} seldom`)
    const told = await forks.told()
    const until = performance.now() + ENDED_MS
    while (open > 0 && performance.now() < until) await Bun.sleep(LOOK_MS)
    return wrongs({
      output: [out === SELDOM, out],
      "the page heard": [told.join() === `${TWO_WAYS}.fork-rest.wasm ${Reason.Wrong}`, told],
      files: [forks.asked.rest === TRIES && forks.asked.tool === 1, forks.asked],
      "connections that stay open": [open === 0, open],
      tables: await sound(forks),
    })
  },
})
const endlessCases: readonly ForkCase[] = [
  withoutEnd("a file that is right up to its end", async (file) =>
    endlessModule(new Uint8Array(await file.arrayBuffer())),
  ),
  withoutEnd("a page in place of a file", async () => endlessPage()),
]
/** Programs from the program build, which had the names of the functions in one of their forks. */
export const TWO_WAYS_CASES: readonly ForkCase[] = [TWO_WAYS, TWO_WAYS_THREADS]
  .flatMap((id) => [
    onlyOtherAsks(id),
    mixed(id, Needed.Usual),
    mixed(id, Needed.Rest),
    unnamed(id),
  ])
  .concat(keptCases, endlessCases, [
    {
      name: `${TWO_WAYS_THREADS}: a fork in the second thread needs the second file for how the thread began`,
      async work(forks) {
        await beginWays(forks)
        const { out } = await forks.sh(`${TWO_WAYS_THREADS} often there`)
        const again = await forks.sh(`${TWO_WAYS_THREADS} seldom there`)
        return wrongs({
          "a function of the first file": [out === OFTEN, out],
          "one of the second": [again.out === SELDOM, again],
          files: [isDeepStrictEqual(forks.asked, EACH_FILE_ONCE), forks.asked],
          tables: await sound(forks),
        })
      },
    },
    {
      name: `${TWO_WAYS}: a file and the tool are missing, and only the fork that needs them fails`,
      async work(forks) {
        await beginWays(forks)
        Object.assign(forks.answers, { rest: nothing, tool: nothing })
        const { out } = await forks.sh(`${TWO_WAYS} seldom; ${TWO_WAYS} often`)
        const told = await forks.told()
        const wanted = [`${TWO_WAYS}.fork-rest.wasm ${Reason.Missing}`, TOOL_MISSING]
        return wrongs({
          output: [out === `seldom -1 200\n${OFTEN}`, out],
          "the page heard": [told.join() === wanted.join(), told],
          tables: await sound(forks),
        })
      },
    },
  ])

const DASH_SAYS_SO = "Cannot fork"
/** The build puts few copies into the program itself, so no fork needs a file or the tool. */
function inside(isLate: boolean): ForkCase["work"] {
  return async (forks) => {
    await forks.begin({}, { isLate })
    const { out } = await talk(forks, Program.Dash)
    const failed = (await forks.outputs(Program.Dash)).filter((line) => line.includes(DASH_SAYS_SO))
    const told = await forks.told()
    return wrongs({
      output: [out === TALKED, out],
      "couldn't fork": [failed.length === 0, failed.slice(0, 3)],
      asked: [Object.values(forks.asked).every((times) => times === 0), forks.asked],
      "the page heard": [told.length === 0, told],
      tables: await sound(forks),
    })
  }
}
/** All that can happen to the shells. When `isLate`, the kernel doesn't look at the stack before a fork. */
export function forkCases({ usual, forSubstitution }: BashFunctions, isLate: boolean): ForkCase[] {
  const what = String(forSubstitution)
  const instead = (which: EitherFile, answer: BadFile["answer"], reason: Reason) =>
    replaced(what, { which, answer, reason }, isLate)
  const other: BadFile["answer"] = (_, forks) => forks.file(PROGRAM, Files.Other, ".fork")
  const works: Readonly<Record<string, ForkCase["work"]>> = {
    "the second file is not there": instead(Needed.Rest, nothing, Reason.Missing),
    "the second file is cut off": instead(Needed.Rest, cut, Reason.Wrong),
    "the first file is from another build": instead(Needed.Usual, other, Reason.Wrong),
    "the second file is from another build": instead(Needed.Rest, other, Reason.Wrong),
    "the second file and the tool are not there": refused(what, nothing, isLate),
    "TERM while it waits for the second file": signalled(what, "TERM", isLate),
    "KILL while it waits for the second file": signalled(what, "KILL", isLate),
    "its Worker ends while it waits for the second file": ended(what, true, isLate),
    "its Worker ends without a word while it waits": ended(what, false, isLate),
  }
  const late = isLate ? ", found after the fork" : ""
  const named = (about: string, work: ForkCase["work"], program: Program = PROGRAM): ForkCase => ({
    name: `${program}: ${about}${late}`,
    work,
  })
  const spreadOut = [what, String(usual[0]), String(usual.at(-1))]
  return [Files.Usual as string]
    .concat(usual.map(String))
    .map((one) => named(`without ${one}`, taken(one, isLate)))
    .concat(
      spreadOut.map((one) => named(`without ${one} in five Workers`, spread(one, isLate))),
      named("five Workers, and the second file is not there", spread(what, isLate, nothing)),
      Object.entries(works).map(([about, work]) => named(about, work)),
      named("its copies are inside", inside(isLate), Program.Dash),
    )
}
