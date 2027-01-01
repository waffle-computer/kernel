/** Programs in many Workers read files that come late, while files are replaced, downloads fail and Workers are ended. */
import { countsOf } from "../../packages/waffle/tests/kernel/audit/counts.ts"
import type { Result } from "../combined/driver.ts"
import { HOME } from "../../packages/waffle/kernel/tables/layout.ts"
import { Errno } from "../../packages/waffle/kernel/tables/files.ts"
import type { System } from "../combined/page.ts"
import { auditStore } from "../../packages/waffle/tests/kernel/page-locks.ts"
import { pause, type Shelf } from "./cases.ts"
import { auditLive, auditSystem } from "../../packages/waffle/tests/kernel/audit/kernel.ts"

const PATHS = 6
const READERS = 6
const HANG_MS = 15_000
const DELAY_MS = 25
const REST_MS = 60
const BUSY_MS = 5
/** Of ten files, so many cannot be brought. */
const FAILING = 2
const PAGE = 4096
const KILLED = 137
const VOLUME = "/work/v"
/** What the volume may have: two of the files in it. Each is more than the smallest cache that this runs with. */
const VOLUME_PAGES = 4096
const LARGE_MIB = 5
const decoder = new TextDecoder()

const pick = (below: number): number => Math.floor(Math.random() * below)
/** Every line names the file, so a mixture of two shows. */
function textOf(id: number): Uint8Array {
  const count = 1 + ((id * 37) % 11) * (PAGE / 32) * (id % 5 === 0 ? 60 : 1)
  return new TextEncoder().encode(Array.from({ length: count }, (_, at) => `file ${id} `.padEnd(20, ".") + String(at).padStart(11, ".") + "\n").join(""))
}

export async function lateStorm(system: System, shelf: Shelf, seconds: number) {
  const failures: string[] = []
  const counts = { reads: 0, whole: 0, refused: 0, ended: 0, replaced: 0, kills: 0, mounts: 0, busy: 0, asked: 0, aborted: 0 }
  const end = performance.now() + seconds * 1000
  const goesOn = (): boolean => performance.now() < end && failures.length === 0
  await system.call("sh", ["rm -rf /work/*; mkdir -p /work/s /work/v; late nap 1; cat /dev/null"])
  shelf.clear()
  // With the core in Rust the page keeps such a file as a process of its own. It has that from the first one on.
  const first = "/work/s/first"
  await shelf.file(first, "first\n")
  const { out } = await system.call<Result>("sh", [`cat ${first}; rm ${first}`])
  if (out !== "first\n") failures.push(`the first file: ${JSON.stringify(out)}`)
  shelf.clear()
  shelf.delayMs = DELAY_MS
  const before = countsOf(system.kernel)
  const pathOf = (at: number): string => `/work/s/${at}`
  const place = async (at: number): Promise<void> => {
    // A name of its own: the command that moves the last one may have been ended.
    const fresh = `/work/s/new${shelf.nextId}`
    // The shelf numbers its files, and the text goes by the number.
    const id = await shelf.file(fresh, textOf(shelf.nextId))
    if (pick(10) < FAILING) shelf.bytes.set(id, Errno.IO)
    await shell(HOME, `late mv ${fresh} ${pathOf(at)}`)
  }
  const shell = (number: number, script: string): Promise<Result | undefined> =>
    Promise.race([system.call<Result>("sh", [script], undefined, number), pause(HANG_MS).then(() => { throw new Error(`hang in ${script}`) })])
  for (let at = 0; at < PATHS; at++) await place(at)

  const replacing = async (): Promise<void> => {
    while (goesOn()) {
      await pause(pick(REST_MS))
      await place(pick(PATHS))
      counts.replaced++
    }
  }
  /** The last end of each Worker. */
  const ending = new Map<number, Promise<unknown>>()
  const killing = async (): Promise<void> => {
    while (goesOn()) {
      await pause(pick(REST_MS))
      const numbers = Array.from(system.remotes.keys()).filter((number) => number !== HOME)
      const number = numbers[pick(numbers.length)]
      if (number === undefined) continue
      counts.kills++
      const isGone = system.kill(number, pick(2) === 0)
      ending.set(number, isGone)
      await isGone
      for (const wrong of await auditLive(system.kernel)) failures.push(`after kill ${counts.kills}: ${wrong}`)
      if (!system.remotes.has(number)) await system.start(number)
    }
  }
  /** Another volume comes and goes, whoever mounts it. */
  const mounting = async (): Promise<void> => {
    for (let round = 0; goesOn(); round++) {
      const numbers = Array.from(system.remotes).filter(([, { works }]) => works).map(([number]) => number)
      const number = numbers[pick(numbers.length)]!
      try {
        await mountOnce(number, `round ${round}`)
      } catch (error) {
        if (String(error).includes("hang")) failures.push(String(error), system.whereabouts())
        else counts.ended++
        // Until it is gone, it can still do what it was asked, such as take away the volume that the next round mounts.
        await ending.get(number)
      }
    }
  }
  /** Take away the last one. When its shell was ended, what that had started in other Workers may still run for a moment. */
  const unmount = async (number: number): Promise<void> => {
    for (const began = performance.now(); performance.now() - began < HANG_MS; await pause(BUSY_MS)) {
      if ((await system.call<number>("unmount", [VOLUME], undefined, number)) !== -Errno.BUSY) return
      counts.busy++
    }
    throw new Error("hang: the volume stays busy")
  }
  /**
   * The Worker that asked for the last script may have been ended while its shell ran in another one. That goes on, and
   * writes to the new volume once it is there. So each round has a directory of its own.
   */
  const mountOnce = async (number: number, text: string): Promise<void> => {
    const own = `${VOLUME}/${text.replace(" ", "-")}`
    await unmount(number)
    const errno = await system.call<number>("mount", [VOLUME, { pages: VOLUME_PAGES }], undefined, number)
    if (errno < 0) return void failures.push(`mount: ${errno}`)
    const got = await shell(number, `mkdir -p ${own}/a/b; echo ${text} >${own}/a/b/c; cat ${own}/a/b/c; cp /usr/bin/clear ${own}/big; late mv ${own}/a /work/a; rm ${own}/big; late big ${own}/large ${LARGE_MIB} 1 >/dev/null || echo wrong`)
    if (got!.out !== `${text}\nCross-device link\n` && !got!.err.includes("Killed") && got!.status !== KILLED) failures.push(`in the volume: ${JSON.stringify(got)}`)
    counts.mounts++
  }
  const reading = async (): Promise<void> => {
    while (goesOn()) {
      const path = pathOf(pick(PATHS))
      const numbers = Array.from(system.remotes).filter(([, { works }]) => works).map(([number]) => number)
      const number = numbers[pick(numbers.length)]!
      try {
        const got = await shell(number, `cat ${path}`)
        judge(path, got!)
      } catch (error) {
        if (String(error).includes("hang")) failures.push(String(error), system.whereabouts())
        else counts.ended++
      }
    }
  }
  function judge(path: string, { out, err, status }: Result): void {
    counts.reads++
    // The Worker of `cat` was ended, not that of the shell.
    if (status === KILLED) return void counts.ended++
    if (out === "" && err.includes("I/O error")) return void counts.refused++
    const id = Number(/^file (\d+) /.exec(out)?.[1])
    if (status === 0 && out === decoder.decode(textOf(id))) return void counts.whole++
    const numbers = out.split("\n").slice(0, -1).map((line) => Number(/\d+$/.exec(line)?.[0]))
    const jumps = numbers.flatMap((n, at) => (at > 0 && n !== numbers[at - 1]! + 1 ? [`${numbers[at - 1]}>${n} at byte ${at * 32}`] : []))
    failures.push(`GAPS ${jumps.slice(0, 5).join(", ")}, last ${numbers.at(-1)}, wanted ${decoder.decode(textOf(id)).length} bytes`)
    failures.push(`${path}: status ${status}, ${out.length} bytes that begin with ${JSON.stringify(out.slice(0, 40))}, ${JSON.stringify(err)}`)
  }
  await Promise.all(Array.from({ length: READERS }, reading).concat(replacing(), killing(), mounting())).catch((error: unknown) => failures.push(String((error as Error).stack ?? error)))
  counts.asked = shelf.asked.length
  counts.aborted = shelf.aborted.length
  for (let i = 0; i < 300 && (countsOf(system.kernel).processes > before.processes || system.pending.running > 0); i++) await pause(10)
  if (system.pending.running > 0) failures.push(`${system.pending.running} downloads that nobody waits for`)
  // Whatever happened, a file that is still pending can be had.
  for (const [id, bytes] of shelf.bytes) if (typeof bytes === "number") shelf.bytes.set(id, textOf(id))
  for (let at = 0; at < PATHS && failures.length === 0; at++) judge(pathOf(at), (await shell(HOME, `cat ${pathOf(at)}`))!)
  const errno = await system.call<number>("unmount", [VOLUME])
  if (errno < 0 && errno !== -Errno.INVAL) failures.push(`unmount at the end: ${errno}`)
  await shell(HOME, "rm -rf /work/*")
  const after = countsOf(system.kernel)
  if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`left behind ${JSON.stringify(after)}, before ${JSON.stringify(before)}`)
  failures.push(...(await auditSystem(system)), ...(await auditStore(system.files)))
  return { ...counts, failures: failures.slice(0, 12) }
}
