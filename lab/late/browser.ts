/** Files that come late, in one engine: every case, and Workers ended at random moments. Usage: bun browser.ts ENGINE [SECONDS] [WAY...] */
import { type Engine, type Lab, openLab } from "../combined/browsers.ts"

const [engine = "chromium", seconds = "10", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
const HANG_MS = 60_000
const WAYS: Readonly<Record<string, object>> = {
  usual: {},
  opfs: { volume: "late1" },
  stages: { workers: 4, warm: 4, volume: "late2", host: { spread: "stages" } },
  /** A cache of 2 MB, so that pages come and go all the time. */
  tight: { workers: 4, warm: 4, volume: "late4", pages: 512, rows: 1024, host: { spread: "stages" } },
  /** Without JSPI, or as if there were none. */
  park: { workers: 24, warm: 8, wait: "park", volume: "late3", host: { spread: "stages" } },
}
interface Cases { readonly total: number; readonly bad: readonly unknown[] }
interface Storm { readonly failures: readonly string[] }

/** What a mount hid is there after the page was loaded anew, and what was in the mounted one is not. */
async function reopen(lab: Lab, options: object): Promise<number> {
  const sh = async (script: string): Promise<string> => (await lab.call<{ out: string }>("sh", script)).out
  await sh("mkdir -p /work/saved/m; echo old >/work/saved/m/a")
  await lab.call("mount", "/work/saved/m")
  await sh("echo new >/work/saved/m/b; echo two >/work/saved/c; late save /work/saved/c")
  await lab.reload()
  await lab.call("boot", options)
  const got = await sh("cd /work/saved; ls m; cat m/a c; ls /dev/null; cat /proc/self/comm; rm -rf /work/saved")
  const isRight = got === "a\nold\ntwo\n/dev/null\ncat\n"
  console.log(engine, "saved with a mount in it", isRight ? "ok" : JSON.stringify(got))
  return isRight ? 0 : 1
}

let bad = 0
for (const [way, options] of Object.entries(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  const lab = await openLab(engine, { entries: import.meta.dir, guests: ["late"] })
  const hang = Bun.sleep(HANG_MS + Number(seconds) * 1000).then(() => { throw new Error("HANG") })
  try {
    await Promise.race([lab.call("boot", options), hang])
    for (const which of ["cases", "volumes"]) {
      const cases = await Promise.race([lab.call<Cases>(which), hang])
      bad += cases.bad.length
      console.log(engine, lab.version, way, which, `${cases.total - cases.bad.length} of ${cases.total} right`, cases.bad.length > 0 ? JSON.stringify(cases.bad, null, 1).slice(0, 4000) : "")
    }
    if (way === "opfs") bad += await reopen(lab, options)
    if (Number(seconds) === 0) continue
    // Workers that rest are kept, so that there is something to end.
    await lab.reload()
    await Promise.race([lab.call("boot", { workers: 5, warm: 5, host: { spread: "stages" }, ...options, ...(way === "usual" && { restMs: 1e6 }) }), hang])
    const storm = await Promise.race([lab.call<Storm>("storm", Number(seconds)), hang])
    bad += storm.failures.length
    console.log(engine, way, "storm", JSON.stringify(storm).slice(0, 4000))
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 2000))
  } finally {
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
process.exit(bad)
