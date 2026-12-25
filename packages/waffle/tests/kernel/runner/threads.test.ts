import { afterEach, expect, test } from "bun:test"
import { describeThreads } from "./threads.ts"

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
