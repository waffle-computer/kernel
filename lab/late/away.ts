/**
 * The page needs names that are only on disk while nobody can read them: the volume's file is away as in a hidden tab, the
 * browser is asked about the file first, or the disk Worker has ended. The page has to stay awake, hear of it, and go on.
 * And a program's calls wait for the disk while another thread gives their descriptors away.
 * Usage: bun away.ts ENGINE [ROUNDS]
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import type { Watched } from "./away/page.ts"

const [engine = "chromium", rounds = "3"] = process.argv.slice(2) as [Engine, string?]
const AWAY_MS = 400
const HANG_MS = 20_000
/** A page that does nothing else for this long would be seen by a person. In a loop it would be all of `AWAY_MS`. */
const STANDS_STILL_MS = AWAY_MS / 2
const PATH = "/work/deep/er/still"

const lab = await openLab(engine, { entries: `${import.meta.dir}/away`, guests: ["held"] })
const wrong: string[] = []
const limited = async <T>(what: string, work: Promise<T>): Promise<T> =>
  Promise.race([work, Bun.sleep(HANG_MS).then(() => Promise.reject(new Error(`${what}: the page does not answer`)))])
const call = <T>(op: string, ...args: unknown[]): Promise<T> => limited(op, lab.call<T>(op, ...args))
const sh = async (script: string): Promise<string> => (await call<{ out: string }>("sh", script)).out
function check(what: string, got: unknown, wanted: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) wrong.push(`${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`)
}
/** A page that has just loaded knows only the names that it needed for its start. */
async function fresh(): Promise<void> {
  await lab.reload()
  await call("boot", { volume: "away", guests: GUEST_NAMES.concat("held") })
}
async function answered(): Promise<Watched> {
  const end = performance.now() + HANG_MS
  for (;;) {
    const watched = await call<Watched>("watched")
    if (watched.answer !== undefined || performance.now() > end) return watched
    await Bun.sleep(10)
  }
}
async function hears(what: string): Promise<void> {
  await sh(`echo x >${PATH}/new; rm ${PATH}/new; sync`)
  const end = performance.now() + HANG_MS
  let events: readonly string[] = []
  while (events.length < 2 && performance.now() < end) ({ events } = await call<Watched>("watched"))
  check(`${what}, hears`, events.includes("new"), true)
}
const longest: Record<string, number> = {}
function stays(what: string, { longest: ms }: Watched): void {
  longest[what] = Math.round(Math.max(longest[what] ?? 0, ms))
  if (ms > STANDS_STILL_MS) wrong.push(`${what}: the page stood still for ${Math.round(ms)} ms`)
}

async function hidden(): Promise<void> {
  await fresh()
  await call("letGo")
  await call("beginWatch", PATH)
  await Bun.sleep(AWAY_MS)
  check("away, no answer yet", (await call<Watched>("watched")).answer, undefined)
  await call("takeBack")
  const watched = await answered()
  check("away", watched.answer, "watches")
  stays("away", watched)
  await hears("away")
}
async function doubted(): Promise<void> {
  await fresh()
  await call("doubt")
  await call("beginWatch", PATH)
  const watched = await answered()
  check("doubted", watched.answer, "watches")
  stays("doubted", watched)
  await hears("doubted")
}
async function ended(): Promise<void> {
  await fresh()
  // With its file away it surely has not answered when it ends.
  await call("letGo")
  await call("beginWatch", PATH)
  await Bun.sleep(AWAY_MS / 4)
  await call("killDisk")
  const watched = await answered()
  check("ended", /^cannot watch .*: -29$/.test(watched.answer ?? ""), true)
  stays("ended", watched)
}
/** Calls that wait for the disk go on with the file that they began with, whatever their descriptor means by now. */
async function held(): Promise<void> {
  let said = ""
  for (let ms = AWAY_MS; ms <= HANG_MS / 4; ms *= 2) {
    await fresh()
    await sh(`seq 1 200000 >/work/first; head -c 100000 /dev/zero | tr "\\0" o >/work/other; sync`)
    // Its pages have to be out of memory again.
    await fresh()
    const running = sh(`held /work/first /work/other ${ms}`)
    await Bun.sleep(ms / 2)
    await call("letGo")
    await Bun.sleep(1.5 * ms)
    await call("takeBack")
    said = await running
    if (!said.includes("0 of 5 waited") && /^\d of 5 waited, 0 wrong\n$/.test(said)) break
  }
  check("held", said, "5 of 5 waited, 0 wrong\n")
}

try {
  await fresh()
  await sh(`mkdir -p ${PATH}; echo here >${PATH}/a; sync`)
  for (let round = 0; round < Number(rounds) && wrong.length === 0; round++) for (const run of [hidden, doubted, ended, held]) await run()
  await fresh()
  check("afterwards", await sh(`cat ${PATH}/a`), "here\n")
} catch (error) {
  wrong.push(String(error).slice(0, 2000))
}
console.log(engine, lab.version, "a watch without its disk:", wrong.length === 0 ? "ok" : wrong.join("\n"), "longest without a turn of the page, ms:", JSON.stringify(longest))
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(wrong.length)
