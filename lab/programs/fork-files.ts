/**
 * Programs whose forks' copies come in two files, in one engine: with each function in turn missing from the first file,
 * with files that don't come, come late or belong to another build, and with a Worker that is ended while it waits for one.
 *
 * Usage: bun fork-files.ts ENGINE VARIANTS PART... VARIANTS is what `fork-variants.ts` made. A PART is `taken:PROGRAM:3/8`,
 * the third of eight shares, or `missing:PROGRAM` and the like, see `PARTS`. With `:late` behind it the kernel does not look at the stack before a fork.
 */
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"
import type { Counters } from "../combined/host.ts"
import { PROGRAMS, SCRATCH } from "../combined/places.ts"
import { FORK_SCRIPTS } from "./fork-scripts.ts"
import { ITEMS } from "./fork-variants.ts"

const [engine, variants, ...parts] = process.argv.slice(2) as [Engine, string, ...string[]]
type Program = keyof typeof ITEMS
const HANG_MS = 60_000
const NOT_FOUND = 404
const HOME = 0
const programs = await mkdtemp(`${SCRATCH}/wc-forks-`)
for (const name of await readdir(PROGRAMS)) if (!/^(dash|bash)\./.test(name)) await symlink(`${PROGRAMS}/${name}`, `${programs}/${name}`)

/** Which files the page gets, by program. */
const serving = new Map<string, string>()
/** What becomes of a request for a file of copies. */
type Answer = (file: Response) => Response | Promise<Response>
const give: Answer = (file) => file
let answers: { usual: Answer; rest: Answer } = { usual: give, rest: give }
let asked = { usual: 0, rest: 0 }
const nothing = (): Response => new Response("", { status: NOT_FOUND })

const lab = await openLab(engine, {
  programs,
  respond(path) {
    const [, program, kind] = /^\/programs\/(dash|bash)(\.fork|\.fork-rest)?\.wasm$/.exec(path) ?? []
    if (!program) return undefined
    const what = serving.get(program)!
    if (!kind) return new Response(Bun.file(what === "whole" ? `${variants}/whole/${program}.wasm` : `${variants}/${program}.wasm`))
    const which = kind === ".fork" ? "usual" : "rest"
    asked[which]++
    if (what === "whole") return new Response(Bun.file(`${variants}/whole/${program}.fork.wasm`))
    return answers[which](new Response(Bun.file(`${variants}/${program}/${what}${which === "rest" ? ".rest" : ""}.wasm`)))
  },
})
let bad = 0
function say(isRight: boolean, what: string, more: unknown = ""): void {
  if (!isRight) bad++
  console.log(engine, lab.version, isRight ? "right" : "WRONG", what, typeof more === "string" ? more : JSON.stringify(more))
}
/** Firefox gives old pages back late, and has room for the compiled programs of about 80. */
const PAGES_BEFORE_COLLECTING = 10
let pages = 0
/** A new page with these files. */
async function begin(files: Partial<Record<Program, string>>, options: object = {}): Promise<void> {
  for (const program of ["dash", "bash"] as const) serving.set(program, files[program] ?? "usual")
  answers = { usual: give, rest: give }
  asked = { usual: 0, rest: 0 }
  await lab.reload()
  if (++pages % PAGES_BEFORE_COLLECTING === 0) await lab.collect()
  await lab.call("boot", options)
}
const sh = (script: string, program: Program = "dash"): Promise<Result> => lab.call("sh", script, { argv: [`/usr/bin/${program}`, "-c", script] })
const counters = (): Promise<Counters> => lab.call("counters")
async function sound(what: string): Promise<void> {
  const wrong = (await lab.call<string[]>("pageAudit")).concat(await lab.call<string>("diagnostics"))
  say(wrong.length === 1, `${what}: tables`, wrong.length === 1 ? "" : wrong)
}

// Each function in turn

/** What does not depend on the time or on a process number. */
const plain = ({ out, err, status }: Result): string => JSON.stringify([out, err.replaceAll(/\d+\.\d+s|\b\d{2,}\b/g, "#"), status])
async function outputs(program: Program): Promise<readonly string[]> {
  const seen: string[] = []
  for (const { script, bash } of FORK_SCRIPTS) if (!bash || program === "bash") seen.push(`${script}\t${plain(await sh(script, program))}`)
  return seen
}
async function taken(program: Program, share: string, isLate: boolean): Promise<void> {
  const [at, of] = share.split("/").map(Number) as [number, number]
  await begin({ [program]: "whole" })
  const expected = await outputs(program)
  for (const what of ["usual"].concat(ITEMS[program].map(String)).filter((_, i) => i % of === at - 1)) {
    await begin({ [program]: what }, { host: { foresees: !isLate } })
    const started = performance.now()
    const got = await outputs(program)
    const ms = performance.now() - started
    const { unforeseen, forks } = await counters()
    const wrong = got.filter((line, i) => line !== expected[i])
    // Whoever looks before the fork never finds something new after it.
    const isRight = wrong.length === 0 && (isLate ? unforeseen === asked.rest : unforeseen === 0) && (what !== "usual" || asked.rest === 0)
    say(isRight, `${program} without ${what}${isLate ? ", found after the fork" : ""}`, { scripts: got.length, forks, secondFile: asked.rest, unforeseen, ms: Math.round(ms), wrong: wrong.slice(0, 3) })
  }
}

// Files that don't come, come late or are wrong

/** These functions are on the stack for `x=$(...)`, and not for `(...)`. */
const FOR_SUBSTITUTION: Readonly<Record<Program, string>> = { dash: "14", bash: "596" }
const OTHER: Readonly<Record<Program, Program>> = { dash: "bash", bash: "dash" }
const KILLED = 137
const LATER_MS = 300
/**
 * A shell with a prompt goes on after a command that failed. The other shell runs it, and has all of its own copies. The
 * lines come one by one, because `dash` forgets what it has already read when a command fails.
 */
const talk = (program: Program, lines: readonly string[]): Promise<Result> =>
  sh(`{ ${lines.map((line) => `echo '${line}'; sleep 0.2`).join("; ")}; } | ${program} -i; echo "status $?"`, OTHER[program])
const TWICE = ["x=$(echo first)", "echo got $x", "(echo below)", "x=$(echo second)", "echo then $x", "echo end"]
const SAYS_SO: Readonly<Record<Program, string>> = { dash: "Cannot fork", bash: "Resource temporarily unavailable" }

/** The second file never comes, or not whole. */
async function refused(program: Program, what: string, answer: Answer, isLate: boolean): Promise<void> {
  await begin({ [program]: FOR_SUBSTITUTION[program], [OTHER[program]]: "whole" }, { host: { foresees: !isLate } })
  answers.rest = answer
  const { out, err, ms } = await talk(program, TWICE)
  const expected = isLate ? `status ${KILLED}\n` : "got\nbelow\nthen\nend\nstatus 0\n"
  say(out === expected && (isLate || err.includes(SAYS_SO[program])) && asked.rest > 1, `${program}: the second file ${what}${isLate ? ", found after the fork" : ""}`, { out, err: err.slice(0, 300), ms: Math.round(ms), asked: asked.rest })
  // It comes after all.
  answers.rest = give
  const again = await talk(program, TWICE)
  say(again.out === "got first\nbelow\nthen second\nend\nstatus 0\n", `${program}: and later it does`, again.out)
  await sound(program)
}
/** What `PROGRAM/other.wasm` has are copies for another build. */
async function old(program: Program, which: "usual" | "rest", isLate: boolean): Promise<void> {
  await begin({ [program]: FOR_SUBSTITUTION[program], [OTHER[program]]: "whole" }, { host: { foresees: !isLate } })
  answers[which] = () => new Response(Bun.file(`${variants}/${program}/other.wasm`))
  const { out, err } = await talk(program, TWICE)
  const diagnostics = await lab.call<string>("diagnostics")
  const usual = which === "usual" ? "got\nthen\nend\nstatus 0\n" : "got\nbelow\nthen\nend\nstatus 0\n"
  const expected = isLate && which === "rest" ? `status ${KILLED}\n` : usual
  say(out === expected && diagnostics.includes("from another build"), `${program}: the ${which} copies are from another build${isLate ? ", found after the fork" : ""}`, { out, err: err.slice(0, 200) })
}
/** The second file takes for ever. `open` lets it come. */
function hold(): { readonly isAsked: Promise<void>; readonly open: () => void } {
  const { promise: isOpen, resolve: open } = Promise.withResolvers<void>()
  const { promise: isAsked, resolve: ask } = Promise.withResolvers<void>()
  answers.rest = async (file) => {
    ask()
    await isOpen
    return file
  }
  return { isAsked, open }
}
const WAITS = (program: Program): string => `${program} -c 'x=$(echo a); echo got $x; :' & `
async function signalled(program: Program, signal: string, status: number, isLate: boolean): Promise<void> {
  await begin({ [program]: FOR_SUBSTITUTION[program], [OTHER[program]]: "whole" }, { host: { foresees: !isLate } })
  const { open } = hold()
  // The C library holds signals back while it forks, as musl does, and `bash` blocks this one even before. So it ends once the file is there.
  if ((isLate || program === "bash") && signal === "TERM") setTimeout(open, 2000)
  const { out, ms } = await sh(`${WAITS(program)} sleep 0.5; kill -${signal} $!; wait $!; echo status $?`, OTHER[program])
  say(out === `status ${status}\n` && asked.rest === 1, `${program}: ${signal} while it waits for the second file${isLate ? ", found after the fork" : ""}`, { out, ms: Math.round(ms), asked: asked.rest })
  open()
  const after = await sh("x=$(echo a); echo got $x; :", program)
  say(after.out === "got a\n", `${program}: and the next one gets it`, after.out)
  await sound(program)
}
async function ended(program: Program, mark: boolean, isLate: boolean): Promise<void> {
  await begin({ [program]: FOR_SUBSTITUTION[program], [OTHER[program]]: "whole" }, { workers: 3, warm: 3, host: { spread: "busy", foresees: !isLate } })
  const { isAsked, open } = hold()
  // So that the other Workers know the program, and the shell in the background goes to one of them.
  await sh(`for i in 1 2 3 4 5 6; do ${program} -c 'sleep 0.1; :' & done; wait`, OTHER[program])
  await lab.call("begin", `${WAITS(program)} wait $!; echo ended with $?; ${program} -c '(echo b); :'`)
  await isAsked
  await Bun.sleep(100)
  const ends = await Promise.all([1, 2].map(async (number) => lab.call("kill", number, mark)))
  let text = ""
  for (const started = performance.now(); !text.includes("status 0") && performance.now() - started < 10_000; await Bun.sleep(20)) text = await lab.call<string>("printed")
  say(text.startsWith(`ended with ${KILLED}\nb\nstatus 0`), `${program}: its Worker is ended${mark ? "" : " unmarked"} while it waits for the second file${isLate ? ", found after the fork" : ""}`, { text, workers: ends.length })
  open()
  const after = await sh(`${program} -c 'x=$(echo a); echo got $x; :'`, OTHER[program])
  say(after.out === "got a\n", `${program}: and the next one gets it`, after.out)
  await sound(program)
}
/** Processes move between Workers, and the second file takes a while, so some Workers have it and others don't. */
async function spread(program: Program, isLate: boolean): Promise<void> {
  const others = { workers: 5, warm: 5, host: { spread: "stages", foresees: !isLate } }
  await begin({ [program]: "whole" }, others)
  const expected = await outputs(program)
  for (const what of [FOR_SUBSTITUTION[program], "0", String(ITEMS[program].at(-1))]) {
    await begin({ [program]: what }, others)
    answers.rest = async (file) => {
      await Bun.sleep(LATER_MS)
      return file
    }
    // The first ones all wait for the same file.
    const many = await sh(`for i in 1 2 3 4 5 6; do ${program} -c 'x=$(echo a | cat); echo $x | cat; :' & done; wait`)
    const got = await outputs(program)
    const wrong = got.filter((line, i) => line !== expected[i])
    say(many.out === "a\n".repeat(6) && wrong.length === 0, `${program} without ${what} in five Workers${isLate ? ", found after the fork" : ""}`, { asked: asked.rest, wrong: wrong.slice(0, 3), many: many.out })
  }
  await sound(program)
}
type Part = (program: Program, isLate: boolean) => Promise<void>
const PARTS: Readonly<Record<string, Part>> = {
  missing: (program, isLate) => refused(program, "is not there", nothing, isLate),
  cut: (program, isLate) => refused(program, "is cut off", async (file) => new Response((await file.arrayBuffer()).slice(0, 9999)), isLate),
  async old(program, isLate) {
    await old(program, "usual", isLate)
    await old(program, "rest", isLate)
  },
  async signalled(program, isLate) {
    await signalled(program, "TERM", 143, isLate)
    await signalled(program, "KILL", KILLED, isLate)
  },
  async ended(program, isLate) {
    await ended(program, true, isLate)
    await ended(program, false, isLate)
  },
  spread,
}

for (const part of parts) {
  const [name, program, share] = part.split(":") as [string, Program, string]
  const isLate = part.endsWith(":late")
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => reject(new Error(`HANG ${await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)}`)), name === "taken" ? HANG_MS * 5 : HANG_MS * 2)
  })
  try {
    await Promise.race([name === "taken" ? taken(program, share, isLate) : PARTS[name]!(program, isLate), hang])
  } catch (error) {
    say(false, part, String(error).slice(0, 2000))
  }
  clearTimeout(timer)
}
await Promise.race([lab.close(), Bun.sleep(5000)])
await rm(programs, { recursive: true, force: true })
process.exit(bad)
