/**
 * A `/tmp` that is larger than the page cache, in one engine, while a second program works on saved files.
 * Usage: bun large.ts ENGINE [MIB...]
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"

const [engine = "chromium", ...sizes] = process.argv.slice(2) as [Engine, ...string[]]
const LIMIT_MS = 120_000
const M = "/work/m"
const lab = await openLab(engine, { entries: import.meta.dir, guests: ["late"] })
const sh = (script: string): Promise<Result> => lab.call("sh", script)
let bad = 0
function say(isRight: boolean, ...what: readonly unknown[]): void {
  if (!isRight) bad++
  console.log(isRight ? "ok" : "BAD", engine, ...what)
}
const numbers = (): Promise<{ readonly commits: number }> => lab.call("numbers")

/** One file, alone and with somebody beside it, and what the disk did for that. */
async function large(mib: number, isAlone: boolean): Promise<void> {
  const before = await numbers()
  const other = isAlone ? undefined : sh("late busy /work/own 600000 /work/stop")
  const { out, err, status } = await sh(`late big ${M}/a ${mib} 2; rm ${M}/a; ls ${M}`)
  if (other) await sh("echo >/work/stop")
  const second = await other
  await sh("rm -rf /work/stop /work/own")
  const after = await numbers()
  say(status === 0 && err === "" && (second?.status ?? 0) === 0, `${mib} MiB ${isAlone ? "alone" : "beside another"}`, out.trim(), err, second ? second.out.trim() : "", `commits ${after.commits - before.commits}`)
}

async function all(): Promise<void> {
  await lab.call("boot", { volume: "large" })
  await sh(`mkdir -p ${M}`)
  await lab.call("mount", M)
  for (const mib of sizes.length > 0 ? sizes.map(Number) : [8, 64, 500]) {
    await large(mib, true)
    await large(mib, false)
  }
  // It has 512 MB, and not more.
  const { out, err, status } = await sh(`late big ${M}/a 520 1; late stat ${M}/a; rm ${M}/a; echo fits >${M}/b; cat ${M}/b`)
  say(status === 0 && err === `${M}/a: No space left on device\n` && out.endsWith("\nfits\n"), "a full one", JSON.stringify(out), JSON.stringify(err))
  const wrong = await lab.call<string[]>("audit")
  say(wrong.length === 0, "tables", wrong.join("\n"))
}
const hang = Bun.sleep(LIMIT_MS).then(() => { throw new Error("HANG") })
try {
  await Promise.race([all(), hang])
} catch (error) {
  say(false, String(error).slice(0, 2000), await Promise.race([lab.call("describe").catch(String), Bun.sleep(2000)]))
} finally {
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad)
