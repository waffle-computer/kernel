import { expect, spyOn } from "bun:test"
import { SharedFilesystem } from "../../browser/shared-fs.js"
import type { Runtime } from "../../runtime.js"
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.js"

/** Hold the first lease until both other launches have joined its revision producer. */
export async function launchThreadedRevision(
  runtime: Runtime,
  path: string,
  args: readonly string[],
  expected: string,
  cancel: boolean,
) {
  const entered = Promise.withResolvers<void>()
  const joined = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const read = SharedFilesystem.prototype.readExecutableLease
  const reads = spyOn(SharedFilesystem.prototype, "readExecutableLease").mockImplementation(
    async function (this: SharedFilesystem, id, max) {
      entered.resolve()
      await release.promise
      return read.call(this, id, max)
    },
  )
  let joins = 0
  const measure = performance.measure.bind(performance)
  const events = spyOn(performance, "measure").mockImplementation((name, options) => {
    if (
      name === "waffle:program:cache" &&
      typeof options === "object" &&
      options.detail?.result === "join"
    ) {
      if (++joins === 2) joined.resolve()
    }
    return measure(name, options)
  })
  const launch = () => runtime.spawn(path, args, { deadlineMs: SUBPROCESS_TEST_MS })
  const timer = setTimeout(() => release.resolve(), SUBPROCESS_TEST_MS)
  const commands: ReturnType<typeof launch>[] = []
  try {
    const first = launch()
    commands.push(first)
    await Promise.race([entered.promise, first.result])
    expect(reads).toHaveBeenCalledTimes(1)
    commands.push(launch(), launch())
    await Promise.race([joined.promise, first.result])
    expect(joins).toBe(2)
    if (cancel) await first.kill()
    release.resolve()
    const results = await Promise.all(commands.map((command) => command.result))
    if (cancel) expect(results.shift()?.stopRequested).toBe("kill")
    for (const result of results) {
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
      expect(new TextDecoder().decode(result.stdout.bytes)).toBe(expected)
    }
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    clearTimeout(timer)
    release.resolve()
    events.mockRestore()
    reads.mockRestore()
    await Promise.allSettled(commands.map((command) => command.result))
  }
}
