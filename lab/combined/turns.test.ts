/** Who runs first when several programs of one Worker could go on. */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { boot } from "./check.ts"
import { sh } from "./driver.ts"
import { Spread } from "./host.ts"
import { ProcState, P } from "./kernel/layout.ts"
import type { SuspendHost } from "./suspend-host.ts"

/** So long that no command here needs a whole one. */
const SLICE_MS = 200
/** The job first runs in the shell's place. When that takes longer than a turn, the shell and the job are both due in the next one. */
const LENT_SLICE_MS = SLICE_MS * 1.25
const ENDLESS = "(while :; do :; done) &"

/** The time that this process has computed. While it waits for a core on a busy computer, no slice is used up. */
const computed = (): number => {
  const { user, system } = process.cpuUsage()
  return (user + system) / 1000
}
const clock = spyOn(performance, "now")
beforeAll(() => void clock.mockImplementation(computed))
afterAll(() => clock.mockRestore())

/** How long each background program has run, whenever the script writes something. */
async function jobTimes(host: SuspendHost, script: string): Promise<number[]> {
  const { kernel } = host
  const times: number[] = []
  const stdout = (): void => {
    for (let slot = 0; slot < kernel.at.processes; slot++) {
      if (kernel.proc(slot, P.State) === ProcState.Running && kernel.isBackground(slot)) times.push(kernel.proc(slot, P.Cpu))
    }
  }
  const { status } = await sh(host, script, { stdout, atOnce: true })
  expect(status).toBe(0)
  return times
}

for (const [what, command] of [["one command", "clear >o"], ["a pipeline", "echo a | cat | cat >o"], ["a subshell", "(clear) >o"], ["$(…)", "o=$(clear)"]] as const) {
  test(`${what} beside a job that computes is through before the job has its next turn`, async () => {
    const host = await boot(undefined, { spread: Spread.BUSY, sliceMs: SLICE_MS, lentSliceMs: LENT_SLICE_MS })
    const [before, after, ...more] = await jobTimes(host, `${command}; ${ENDLESS} echo; ${command}; echo; kill $!; wait $! || :`)
    expect(more).toEqual([])
    expect(after).toBe(before!)
  })
}
test("a job that computes has its turns although others never stop", async () => {
  const host = await boot(undefined, { spread: Spread.BUSY, sliceMs: 1 })
  const [before, after] = await jobTimes(host, `${ENDLESS} echo; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo; kill $!; wait $! || :`)
  expect(after).toBeGreaterThan(before!)
})
