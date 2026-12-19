import { afterEach, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { EINTR } from "../core/control/errno.js"
import { ExecutableRegistry, type ResolvedExecutable } from "../proc/registry.js"
import { Signal } from "../proc/types.js"
import { until } from "./fixtures/lazy-exec.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"

// The page's side of one `exec` call whose attempts are withdrawn, with every search for a program
// ending when the test says so.

const CALL = "main/1"
const FIRST = "/lazy/first"
const SECOND = "/lazy/second"
const run = async () => 0
const PROGRAM: ResolvedExecutable = {
  kind: "command",
  run,
  definition: { load: async () => run },
}

interface Search {
  readonly name: string
  readonly signal: AbortSignal
  finish(): void
}

class HeldRegistry extends ExecutableRegistry {
  readonly searches: Search[] = []
  override resolve(
    ...[name, , , , , , , options]: Parameters<ExecutableRegistry["resolve"]>
  ): Promise<ResolvedExecutable> {
    const { promise, resolve, reject } = Promise.withResolvers<ResolvedExecutable>()
    const signal = options!.signal!
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    this.searches.push({ name, signal, finish: () => resolve(PROGRAM) })
    return promise
  }
}

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0).toReversed()) step()
})

function pageWithCaller(options: Partial<Parameters<typeof ownedSupervisor>[0]> = {}) {
  const registry = new HeldRegistry()
  const owned = ownedSupervisor({ registry, launch: () => ({ terminate() {} }), ...options })
  cleanup.push(owned.dispose)
  const { supervisor, root } = owned
  /** The next attempt of the one call. */
  const attempt = (executable: string) => {
    const answer = Promise.withResolvers<number>()
    const descriptors = new DescriptorTable()
    cleanup.push(() => descriptors.dispose())
    let withdrawn = false
    supervisor.stageReplacement(root, Promise.resolve())
    supervisor.beginReplacement(root, {
      call: CALL,
      threadCpuMicros: 0,
      request: { executable, argv: [executable], env: {}, cwd: "/", fds: [] },
      descriptors,
      populate: async () => undefined,
      complete: answer.resolve,
      withdrawn: () => withdrawn,
      claim: () => !withdrawn,
      install: () => {},
      discard: () => {},
    })
    const search = registry.searches.at(-1)!
    expect(search.name).toBe(executable)
    return {
      search,
      /** A signal comes while the page still looks for the program. */
      withdraw: async () => {
        withdrawn = true
        await supervisor.withdrawReplacement(root)
        expect(await answer.promise).toBe(-EINTR)
      },
      /** The program is found, and a signal comes just before the commit. */
      findThenWithdraw: async () => {
        withdrawn = true
        search.finish()
        expect(await answer.promise).toBe(-EINTR)
      },
    }
  }
  return { supervisor, root, attempt }
}

/** The search for FIRST goes on although its call has found FIRST and now waits for SECOND. */
async function callThatMovedOn() {
  const page = pageWithCaller()
  const first = page.attempt(FIRST)
  await first.withdraw()
  const again = page.attempt(FIRST)
  await again.findThenWithdraw()
  const second = page.attempt(SECOND)
  await second.withdraw()
  expect([first.search.signal.aborted, second.search.signal.aborted]).toEqual([false, false])
  first.search.finish()
  // The end of the old search reaches the page in microtasks.
  await Bun.sleep(0)
  return { ...page, second: second.search }
}

test("a call still lets go of its download after an older search of it ended", async () => {
  const { supervisor, root, second } = await callThatMovedOn()
  supervisor.releaseExecCall(root, CALL)
  expect(second.signal.aborted).toBe(true)
})

test("so does a kill", async () => {
  const { supervisor, root, second } = await callThatMovedOn()
  supervisor.kill(root, Signal.SIGKILL)
  await until(() => second.signal.aborted, "the newer search to stop")
})

test("a withdrawn attempt does not take another exec's commit for its own", async () => {
  const memory = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const failures: unknown[] = []
  let sealed = false
  const { supervisor, root, attempt } = pageWithCaller({
    replacementFailed: (_pid, error) => void failures.push(error),
    reserveReplacement: () => ({
      preloaded: {
        ready: () => memory.promise,
        runs: () => true,
        stop: async () => memory.reject(new Error("stopped")),
      },
      release() {},
    }),
    commitReplacement: () => {
      started.resolve()
      return {
        rollback() {},
        seal: async () => {},
        stopSiblings: async () => {},
        sealed: () => sealed,
      }
    },
  })
  const { search, withdraw } = attempt(FIRST)
  search.finish()
  await started.promise
  await withdraw()
  // The handler calls `exec` or exits, which closes the image, and the call lets go of its Worker.
  sealed = true
  supervisor.releaseExecCall(root, CALL)
  await Bun.sleep(0)
  expect(failures).toEqual([])
  expect(supervisor.get(root)?.revoked).toBe(false)
})
