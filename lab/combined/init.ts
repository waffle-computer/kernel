/** Process number 1, orphans, a signal to everybody and the end of the whole system, in one engine. Usage: bun init.ts ENGINE [WAY...] */
import type { Launch, Result } from "./driver.ts"
import { type Engine, openLab } from "./browsers.ts"
import type { End, Outcome } from "./over.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
/** Main's own test of process number 1, as it is, and one that ends the system. */
const [MAINS, POWER] = ["pid1-boot-guest", "power"] as const
const guests: readonly string[] = [MAINS, POWER]
const FOUR = { workers: 4, warm: 4 }
const WAYS: Readonly<Record<string, object>> = {
  usual: {},
  stages: { ...FOUR, host: { spread: "stages" } },
  opfs: { ...FOUR, volume: "init", host: { spread: "busy" } },
  park: { workers: 24, warm: 6, wait: "park", host: { spread: "none" } },
}
const HANG_MS = 20_000
const ROUNDS = 8
const BUSY = "while :; do :; done"
const STARTS = "while :; do /usr/bin/echo x >/dev/null; done"
const ended = (code: number, signal = 0): Outcome => ({ kind: "init-exited", exit: signal ? { kind: "signaled", code: signal, status: 128 + signal } : { kind: "exited", code, status: code } })
const powered = (action: "reboot" | "poweroff" | "halt"): Outcome => ({ kind: "power-action", action })

const lab = await openLab(engine, { guests })
let way = ""
let bad = 0
/** When the last step ended. A step that takes longer than `HANG_MS` hangs. */
let since = performance.now()
function tell(name: string, got: unknown, wanted: unknown): void {
  const ok = Bun.deepEquals(got, wanted)
  if (!ok) bad++
  console.log(ok ? "ok  " : "FAIL", engine, way, `${(performance.now() - since).toFixed(0)} ms`, name, ok ? "" : `${JSON.stringify(got)} instead of ${JSON.stringify(wanted)}`)
  since = performance.now()
}
/** Runs `first` as process number 1 until the system is over. `meanwhile` may do something to it. */
async function until(name: string, first: string | readonly string[], outcome: Outcome, out = "", meanwhile?: () => Promise<unknown>): Promise<void> {
  await lab.call("boot", { ...WAYS[way], guests: guests.concat("guest", "files", "proc") })
  // It stands for the console, for which this part of the lab has no device.
  await lab.call("put", "/dev/console", [], 0o666)
  const over = lab.call<End>("over")
  const [script, more]: [string, Partial<Launch>] = typeof first === "string" ? [first, { isFirst: true }] : ["", { isFirst: true, argv: first }]
  // With its Worker, the answer is gone too.
  const running: Promise<Pick<Result, "out" | "err">> = lab.call<Result>("sh", script, more).catch((error: Error) => ({ out, err: error.message }))
  await meanwhile?.()
  const [result, end] = await Promise.all([running, over])
  tell(name, { out: result.out, end, wrong: await lab.call("pageAudit") }, { out, end: { outcome, left: 0 }, wrong: [] })
  if (result.err && !meanwhile) tell(`${name}: no errors`, result.err, "")
}
async function check(): Promise<void> {
  await lab.reload()
  await lab.call("boot", { ...WAYS[way], guests })
  const { out, err } = await lab.call<Result>("sh", `${MAINS} library`)
  tell("without a process number 1, main's test finds no such calls", out + err, "library-mode: ok\n")
  await until("main's test runs as process number 1 and turns the system off", [`/usr/bin/${MAINS}`], powered("poweroff"))
  for (const action of ["reboot", "poweroff", "halt"] as const) await until(`${action} by a grandchild, while others compute and wait`, `(${BUSY}) & cat /dev/zero >/dev/null & cat | cat & (${POWER} ${action}); echo never`, powered(action))
  await until("process number 1 leaves its children behind", `(${BUSY}) & (cat /dev/zero >/dev/null) & exit 3`, ended(3))
  await until("a signal to everybody", `(${BUSY}) & cat /dev/zero >/dev/null & dash -c 'kill -s KILL -- -1; echo answered $?'; wait; echo alive; ${POWER} poweroff`, powered("poweroff"), "answered 0\nalive\n")
  await until("the Worker of process number 1 is ended", `(${BUSY}) & (${STARTS}) & cat /dev/zero >/dev/null`, ended(0, 9), "", async () => {
    await Bun.sleep(300)
    await lab.call("kill", await lab.call<number>("workerOf", 1), true)
  })
  // The end comes at another moment each time. Without JSPI a shell may get no turn while its children start programs, also in a
  // system without a process number 1, so it could not ask for the end.
  for (let round = 0; round < (way === "park" ? 0 : ROUNDS); round++) await until(`others start programs meanwhile, ${round}`, `(${STARTS}) & (${STARTS}) & (${STARTS} | cat) & i=0; while [ $i -lt ${round * 5} ]; do /usr/bin/echo >/dev/null; i=$((i+1)); done; ${POWER} halt`, powered("halt"))
  if (way !== "opfs") return
  await until("a file is written and the system starts again", `echo kept >/work/kept; ${POWER} reboot`, powered("reboot"))
  await lab.reload()
  await lab.call("boot", { ...WAYS[way], guests })
  tell("the file is there after the restart", (await lab.call<Result>("sh", "cat /work/kept")).out, "kept\n")
}
for (way of Object.keys(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  since = performance.now()
  const { promise: hang, reject } = Promise.withResolvers<never>()
  const watch = setInterval(async () => {
    if (performance.now() - since < HANG_MS) return
    clearInterval(watch)
    reject(new Error(`HANG ${await Promise.race([lab.call("whereabouts").then(JSON.stringify), Bun.sleep(1000)]).catch(String)}`))
  }, 500)
  await Promise.race([check(), hang]).catch((error: unknown) => tell("runs to its end", String(error).slice(0, 3000), ""))
  clearInterval(watch)
}
await lab.close()
process.exit(bad ? 1 : 0)
