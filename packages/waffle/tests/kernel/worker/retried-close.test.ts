import { expect, test } from "bun:test"
import { Errno } from "../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../kernel/abi/child-status.ts"
import { pageOn } from "../apps/page.ts"
import { bootWith } from "../check.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { openFiles, sceneOf } from "../scene.ts"
import { build } from "./module.ts"

const inRust = test.skipIf(coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT)
const BAD = "/bad"
const GOOD = "/good"

async function overlap(afterRelease: boolean): Promise<readonly number[]> {
  const opened: number[] = []
  const shared: string[] = []
  const host = await bootWith([], () => "", undefined, {
    diagnostic: () => {},
    shareFile: ({ key }) => void shared.push(key),
  })
  const scene = await sceneOf(host)
  const page = await pageOn(host)
  scene.root.put(BAD, new Uint8Array([1]), 0o755)
  scene.root.put(GOOD, build({ functions: [{ code: [], export: "_start" }], pages: 1 }), 0o755)
  const before = openFiles(scene)
  const core = host.core!
  const open = core.openProgram.bind(core)
  core.openProgram = (...given) => {
    const file = open(...given)
    if (typeof file === "object") opened.push(file.handle)
    return file
  }
  let interrupted = false
  const close = core.forgetProgram.bind(core)
  const reap = core.reap.bind(core)
  const interrupt = (): never => {
    interrupted = true
    throw new RangeError("call stack exhausted")
  }
  core.forgetProgram = (...given) => {
    if (interrupted) return close(...given)
    if (!afterRelease) interrupt()
    // The close committed, but its caller hasn't heard yet.
    core.reap = () => {
      core.reap = reap
      interrupt()
    }
    return close(...given)
  }
  // The hint opens in a microtask between exec and the failed command's cleanup.
  const chdir = core.chdir.bind(core)
  let hint: Promise<void> | undefined
  core.chdir = (...given) => {
    const result = chdir(...given)
    if (result !== 0) return result
    core.chdir = chdir
    hint = Promise.resolve().then(() => host.compileAhead(GOOD))
    return result
  }
  const pid = page.start(BAD)
  expect(pid).toBeGreaterThan(0)
  const [over, status] = await page.ended()
  expect([over, startErrnoOf(status)]).toEqual([pid, Errno.NOMEM])
  if (!hint) throw new Error("the Rust chdir did not schedule the hint")
  await hint
  expect(interrupted).toBe(true)
  expect(opened).toHaveLength(2)
  for (const handle of opened) expect(handle).toBeGreaterThanOrEqual(0)
  expect(openFiles(scene)).toBe(before)
  expect(shared).toHaveLength(1)
  return opened
}

inRust("a failed start cannot close the file a hint has opened since", async () => {
  const [start, hint] = await overlap(true)
  expect(start).toBe(hint)
})

inRust("a start interrupted before the close still releases its own file", async () => {
  const [start, hint] = await overlap(false)
  expect(start).not.toBe(hint)
})
