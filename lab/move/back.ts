/**
 * One saved volume, and both kernels on it in turn: main's process kernel on the step-2 file store, the new kernel, and
 * main's again, as when the switch is taken back. Then once more forward. After each move programs of all kinds have to
 * work, and everything that was saved before has to be there byte for byte.
 * Usage: bun back.ts build DIST, with `MAIN_ROOT` as `packages/waffle` of what `back-main.sh` makes.
 * Then: bun back.ts ENGINE DIST OUT.jsonl marked|image, which says how main's kernel gets its programs, see `Placement`. They come from `LAB_PROGRAMS`.
 */
import { appendFile, cp } from "node:fs/promises"
import { buildInto } from "../combined/browsers.ts"
import { PROGRAMS } from "../combined/places.ts"
import { buildBrowserBundle } from "../home/scoreboard/lib/waffle-bundle.ts"
import type { Engine } from "../home/browsers.ts"
import type { Ran } from "../programs/machine.ts"
import { System } from "../programs/site.ts"
import { markerOf, Placement } from "./back-names.ts"
import type { Late } from "./back-page.ts"
import { openBoth, type Both } from "./back-site.ts"

const HERE = import.meta.dir
const MAIN_WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]

async function buildMain(dist: string, mainRoot = process.env.MAIN_ROOT!): Promise<void> {
  // The step-2 store in main's checkout is a copy of this folder, and the page must have the same.
  await Bun.write(`${dist}/page.js`, await buildBrowserBundle(`${HERE}/back-main-page.ts`, mainRoot))
  for (const name of MAIN_WORKERS) {
    const worker = await buildBrowserBundle(`${mainRoot}/browser/${name}.ts`, mainRoot)
    for (const path of [`${name}.ts`, `browser/${name}.ts`]) await Bun.write(`${dist}/${path}`, worker)
  }
  await cp(`${mainRoot}/interrupt/wafflify.wasm`, `${dist}/wafflify.wasm`)
}
async function buildNew(dist: string): Promise<void> {
  // With terminals, because the pipes with names are there too.
  await buildInto(dist, [], `${HERE}/../terminals`)
  const page = await Bun.build({ entrypoints: [`${HERE}/back-lab-page.ts`], outdir: dist, naming: "page.js", target: "browser", format: "esm" })
  if (!page.success) throw new AggregateError(page.logs)
}
if (process.argv[2] === "build") {
  const [to] = process.argv.slice(3) as [string]
  await Promise.all([buildMain(`${to}/${System.MAIN}`), buildNew(`${to}/${System.NEW}`)])
  await cp(`${to}/${System.NEW}/disk-worker.js`, `${to}/${System.MAIN}/disk-worker.js`)
  process.exit(0)
}

/** The new release has another version of this program. Its bytes are those of `NEWER`. */
const UPDATED = "which"
const NEWER = "head"
const [engine, dist, out, placement] = process.argv.slice(2) as [Engine, string, string, Placement]
const site: Both = await openBoth(engine, dist, { [`${UPDATED}.wasm`]: `${NEWER}.wasm` })
let bad = 0
let total = 0
async function check(name: string, isRight: boolean, more: unknown = ""): Promise<void> {
  total++
  bad += Number(!isRight)
  await appendFile(out, `${JSON.stringify({ engine, version: site.version, placement, name, right: isRight, ...(isRight ? {} : { more }) })}\n`)
  if (!isRight) console.log(engine, placement, "WRONG", name, JSON.stringify(more)?.slice(0, 900))
}
const run = (script: string): Promise<Ran> => site.call<Ran>("run", script)
async function expectOut(name: string, script: string, expected: string): Promise<void> {
  const ran = await run(script).catch((error: unknown): Ran => ({ out: "", err: String(error), status: -1, ms: 0 }))
  await check(name, ran.out === expected && ran.status === 0, ran)
}
const hashOf = async (id: string, more = ""): Promise<string> => new Bun.CryptoHasher("sha256").update(await Bun.file(`${PROGRAMS}/${id}.wasm`).bytes()).update(more).digest("hex")
const lateOf = async (id: string, mode: number): Promise<Late> => ({ sha256: await hashOf(id), size: Bun.file(`${PROGRAMS}/${id}.wasm`).size, mode })

const RELEASED = await hashOf(UPDATED)
const NEWEST = await hashOf(NEWER)
const isMarked = placement === Placement.MARKED
/** The new kernel changes only the programs that it has put there itself. In the folder of an image that is up to whoever made it. */
const AFTER_SWITCH = isMarked ? NEWEST : RELEASED
const BEFORE_SWITCH = isMarked ? new Bun.CryptoHasher("sha256").update(markerOf(`/usr/bin/${UPDATED}`)).digest("hex") : RELEASED

/** Another name for a program of the newer release. After the way back it is the only one. */
const NEWEST_LINK = "unread-newest"
/** Path, kind, time and target of all that is saved, the size of files, and the hash of what somebody has read already. */
const LISTING = `cd /work && find . -not -name ${NEWEST_LINK} -not -name named -printf '%p %y %T@ %l\n' | sort && find . -type f -printf '%p %s\n' | sort && find . -type f -not -path './late/unread*' -print0 | sort -z | xargs -0 sha256sum`
async function listing(): Promise<readonly string[]> {
  const { out: text, err, status } = await run(LISTING)
  if (status !== 0) throw new Error(`the listing: ${status} ${err}`)
  const lines = text.split("\n")
  const paths = Array.from(new Set(lines.map((line) => /^(\.\S*) [dfl] /.exec(line)?.[1]).filter((path) => path !== undefined)), (path) => `/work${path.slice(1)}`)
  const modes = await site.call<number[]>("modes", paths)
  return lines.concat(paths.map((path, i) => `${path} mode ${modes[i]!.toString(8)}`))
}
let saved: readonly string[] | undefined
async function compare(stage: string): Promise<void> {
  if (!saved) return
  const now = await listing().catch((error: unknown) => [String(error)])
  const [before, after] = [new Set(saved), new Set(now)]
  const lost = saved.filter((line) => !after.has(line))
  const added = now.filter((line) => !before.has(line))
  await check(`${stage}: ${saved.length} lines about saved files`, lost.length + added.length === 0, { lost: lost.slice(0, 8), added: added.slice(0, 8) })
}

const AUTHOR = ["AUTHOR", "COMMITTER"].map((who) => `GIT_${who}_NAME=t GIT_${who}_EMAIL=t@example.com`).join(" ")
let round = 0
/** What a user does after each move. Everything it leaves behind stays, and the next kernel has to find it. */
async function work(stage: string): Promise<void> {
  round++
  await expectOut(`${stage}: /bin/sh`, `/bin/sh -c 'echo from $0; ls /bin/sh' me`, "from me\n/bin/sh\n")
  await expectOut(`${stage}: a pipe`, "seq 1 5000 | sort -rn | head -n 1", "5000\n")
  const make = round === 1 ? "git init -q -b main . && " : ""
  const lines = [`mkdir -p /work/repo && cd /work/repo && ${make}seq 1 ${round * 1000} > numbers-${round}`, "git add -A", `${AUTHOR} git commit -qm 'commit ${round}'`, "git log --oneline | wc -l | tr -d ' '", "git status --porcelain", "git fsck --full --no-progress"]
  await expectOut(`${stage}: a git commit`, lines.join(" && "), `${round}\n`)
  await expectOut(`${stage}: a copy`, `cd /work && cp /usr/bin/rg rg-${round} && cmp /usr/bin/rg rg-${round} && seq 1 ${9000 + round} > in-${round} && cp in-${round} out-${round} && cmp in-${round} out-${round} && cp -s in-${round} link-${round} && echo same`, "same\n")
}
const sumOf = (path: string): string => `sha256sum ${path} | cut -d ' ' -f 1`
const LATE = "/work/late"
const OPEN_TO_ALL = 0o666
const MORE = "more"
/** Files whose contents come later: one that nobody reads before the last move, one for the next kernel, and one that a program changes at once. */
async function leaveLate(stage: string): Promise<void> {
  await expectOut(`${stage}: a place for late files`, `mkdir -p ${LATE} && echo made`, "made\n")
  for (const name of ["unread", "for-next", "changed"]) await site.call("late", `${LATE}/${name}-${round}`, await lateOf("jq", OPEN_TO_ALL))
  await expectOut(`${stage}: a late file that a program changes`, `printf ${MORE} >> ${LATE}/changed-${round} && ${sumOf(`${LATE}/changed-${round}`)}`, `${await hashOf("jq", MORE)}\n`)
  await expectOut(`${stage}: late files have their size`, `cd ${LATE} && find unread-${round} for-next-${round} -printf '%s\n'`, `${Bun.file(`${PROGRAMS}/jq.wasm`).size}\n`.repeat(2))
  const modes = await site.call<number[]>("modes", ["unread", "for-next"].map((name) => `${LATE}/${name}-${round}`))
  await check(`${stage}: late files have their mode`, modes.every((mode) => mode === OPEN_TO_ALL), modes)
}
/** A pipe with a name that the new kernel has made. The kernels tell programs different kinds for it, so it is not in the listing. */
const usePipe = (stage: string): Promise<void> => expectOut(`${stage}: a pipe with a name`, "echo through > /work/named & cat /work/named", "through\n")
/** Changes to a program: one that only the new release has, and one of the user. */
const OWN = "sum"
const OWN_BYTES = "cksum"
async function programs(stage: string, which: string, hasOwn: boolean): Promise<void> {
  await expectOut(`${stage}: ${UPDATED} is the one of this release`, sumOf(`/usr/bin/${UPDATED}`), `${which}\n`)
  // Today's `bash-web` and `bun-wasm` stop when a user has replaced a program. So there is nothing to try.
  if (!isMarked) await expectOut(`${stage}: ${OWN} is ${hasOwn ? "the user's" : "the release's"}`, sumOf(`/usr/bin/${OWN}`), `${await hashOf(hasOwn ? OWN_BYTES : OWN)}\n`)
}
const EXECUTABLE = 0o755
/** Contents that no server has: an error, and neither zeros nor a wait without end. */
async function nobody(stage: string): Promise<void> {
  if (round === 1) await site.call("late", `${LATE}/unread-nobody`, { sha256: "ab".repeat(32), size: 5, mode: OPEN_TO_ALL })
  const { out: text, status, err } = await run(`cat ${LATE}/unread-nobody`)
  await check(`${stage}: contents that nobody has`, text === "" && status === 1 && /I\/O error|Input\/output error/.test(err), { text, status, err })
}

async function enter(stage: string, system: System): Promise<void> {
  await site.change(system)
  await site.call("boot", placement)
  await compare(stage)
}
async function leave(stage: string): Promise<void> {
  saved = await listing()
  const asked = await site.call<string[]>("asked")
  await appendFile(out, `${JSON.stringify({ engine, placement, stage, broughtByHash: asked.length })}\n`)
  await check(`${stage}: all is saved`, await site.call<boolean>("save"))
}

const STEP_2 = "step 2"
const SWITCH = "the switch"
const BACK = "back to step 2"
const AGAIN = "the switch again"
async function moves(): Promise<void> {
  await enter(STEP_2, System.MAIN)
  await work(STEP_2)
  await leaveLate(STEP_2)
  await nobody(STEP_2)
  await programs(STEP_2, BEFORE_SWITCH, false)
  await leave(STEP_2)

  await enter(SWITCH, System.NEW)
  await site.call("fifo", "/work/named")
  await usePipe(SWITCH)
  await programs(SWITCH, AFTER_SWITCH, false)
  await work(SWITCH)
  await leaveLate(SWITCH)
  await nobody(SWITCH)
  await expectOut(`${SWITCH}: a late file of ${STEP_2}`, sumOf(`${LATE}/for-next-1`), `${await hashOf("jq")}\n`)
  // Another name for a program that the older release does not have.
  await expectOut(`${SWITCH}: a link to a program`, `cp -l /usr/bin/${UPDATED} ${LATE}/${NEWEST_LINK} && echo linked`, "linked\n")
  if (!isMarked) await site.call("put", `/usr/bin/${OWN}`, `/programs/${OWN_BYTES}.wasm`, EXECUTABLE)
  await leave(SWITCH)

  await enter(BACK, System.MAIN)
  await work(BACK)
  await leaveLate(BACK)
  await nobody(BACK)
  await expectOut(`${BACK}: a late file of ${SWITCH}`, sumOf(`${LATE}/for-next-2`), `${await hashOf("jq")}\n`)
  await expectOut(`${BACK}: a program of the newer release under another name`, sumOf(`${LATE}/${NEWEST_LINK}`), `${AFTER_SWITCH}\n`)
  await usePipe(BACK)
  await programs(BACK, BEFORE_SWITCH, true)
  await leave(BACK)

  await enter(AGAIN, System.NEW)
  await work(AGAIN)
  await usePipe(AGAIN)
  await programs(AGAIN, AFTER_SWITCH, true)
  for (const number of [1, 2, 3]) await expectOut(`${AGAIN}: a late file that nobody has read since move ${number}`, sumOf(`${LATE}/unread-${number}`), `${await hashOf("jq")}\n`)
  await leave(AGAIN)
}
/** Only the way back, to show what a kernel says that knows nothing of files whose contents come later. */
async function onlyBack(): Promise<void> {
  await enter(SWITCH, System.NEW)
  await work(SWITCH)
  await leave(SWITCH)
  await enter(BACK, System.MAIN)
  await work(BACK)
  await expectOut(`${BACK}: cat`, "/usr/bin/cat /work/in-1 | wc -l", "9001\n")
}
const LIMIT_MS = 240_000
try {
  await Promise.race([process.env.LAB_ONLY_BACK ? onlyBack() : moves(), Bun.sleep(LIMIT_MS).then(() => Promise.reject(new Error("no end")))])
} catch (error) {
  await check("the moves end", false, String((error as Error).stack ?? error))
}
await appendFile(out, `${JSON.stringify({ engine, version: site.version, placement, total, bad })}\n`)
console.log(engine, placement, `${total - bad} of ${total} right`)
await Promise.race([site.close(), Bun.sleep(5000)])
process.exit(Number(bad > 0))
