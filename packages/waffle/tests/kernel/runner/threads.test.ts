import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describeThreads, isCrashed } from "./threads.ts"

const children: Bun.Subprocess[] = []
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL")
  await Promise.all(children.splice(0).map(({ exited }) => exited))
})
function run(...command: string[]): number {
  const child = Bun.spawn(command, { stdout: "ignore" })
  children.push(child)
  return child.pid
}
/** Says how the first thread of `pid` is. */
const firstOf = async (pid: number): Promise<string> =>
  (await describeThreads([pid])).split("\n").find((line) => line.includes("first thread"))!

test.skipIf(process.platform !== "linux")(
  "a process that runs without end is told apart from one that waits",
  async () => {
    expect(await firstOf(run("sleep", "60"))).toMatch(/first thread sleep: S.*, ran 0 of 1000 ms/)
    expect(await firstOf(run("sh", "-c", "while :; do :; done"))).toMatch(
      /first thread sh: .*, ran [1-9]\d* of 1000 ms/,
    )
  },
)
test.skipIf(process.platform !== "linux")(
  "how much memory a process has is said beside it",
  async () => {
    const said = await describeThreads([run("sleep", "60")])
    const [, now, most] = /^process \d+: (\d+) MiB in memory, (\d+) at most$/m.exec(said) ?? []
    expect(Number(now)).toBeGreaterThan(0)
    expect(Number(most)).toBeGreaterThanOrEqual(Number(now))
  },
)
test.skipIf(process.platform !== "linux")(
  "a process that has ended meanwhile is no error",
  async () => {
    const pid = run("true")
    await children[0]!.exited
    expect(await describeThreads([pid])).toContain(`process ${pid}`)
  },
)

/** A crashed process as Linux shows it, and its threads. The one that writes the dump sleeps, and the others stand in their exit. */
const STATUS =
  "Name:\tWPEWebProcess\nVmHWM:\t  367616 kB\nVmRSS:\t  367616 kB\nCoreDumping:\t1\nThreads:\t2\n"
const IN_EXIT = ["I", "do_exit"] as const
const WRITES = ["S", "pipe_write"] as const
test("a process that has crashed says so, and no debugger waits for it", async () => {
  const processes = await mkdtemp(join(tmpdir(), "processes-"))
  const pid = 11
  const folder = join(processes, String(pid))
  try {
    for (const [i, [state, place]] of [IN_EXIT, WRITES].entries()) {
      const thread = join(folder, "task", String(pid + i))
      await mkdir(thread, { recursive: true })
      await writeFile(join(thread, "stat"), `${pid + i} (WPE) ${state} ${"0 ".repeat(20)}`)
      await writeFile(join(thread, "wchan"), place)
    }
    await writeFile(join(folder, "status"), STATUS)
    expect(await isCrashed(pid, processes)).toBe(true)
    expect(await describeThreads([pid], processes)).toBe(
      "process 11: 359 MiB in memory, 359 at most. It crashed and writes its dump",
    )
    await writeFile(join(folder, "status"), STATUS.replace("Dumping:\t1", "Dumping:\t0"))
    expect(await isCrashed(pid, processes)).toBe(false)
  } finally {
    await rm(processes, { recursive: true })
  }
})
