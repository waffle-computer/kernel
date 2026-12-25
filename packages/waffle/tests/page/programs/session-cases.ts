/**
 * The example `examples/program-session.ts`, which `docs/guides/configure-program-loading.md` tells apps to copy: one page that
 * opens, reloads and closes its runtime. It runs here as it is, on the real runtime.
 */
import {
  ProgramSession,
  type ProgramSessionSnapshot,
  type SessionResult,
} from "../../../examples/program-session.ts"
import type { ProgramPackage } from "../../../kernel/page/types/programs.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import { type PageCase, type Place, textOf } from "../../kernel/page/api/case.ts"

const MEMORY: RuntimeOptions = { filesystem: { storage: "memory" } }

/** A program whose first loads can fail, and that waits with each load and with its release until the case goes on. */
class Held {
  loads = 0
  readonly error = new Error("the program is not available")
  readonly asked = Promise.withResolvers<void>()
  readonly comes = Promise.withResolvers<void>()
  readonly released = Promise.withResolvers<void>()
  readonly mayGo = Promise.withResolvers<void>()
  readonly pkg: ProgramPackage
  constructor(name: string, failures = 0) {
    const source = async (): Promise<Uint8Array> => {
      const load = ++this.loads
      this.asked.resolve()
      await this.comes.promise
      if (load <= failures) throw this.error
      return new Uint8Array(await (await fetch("/tool.wasm")).arrayBuffer())
    }
    const dispose = (): Promise<void> => {
      this.released.resolve()
      return this.mayGo.promise
    }
    this.pkg = { name, programs: [{ path: `/usr/bin/${name}`, source }], dispose }
  }
  /** It holds up nobody any more. */
  letGo(): this {
    this.comes.resolve()
    this.mayGo.resolve()
    return this
  }
}
const free = (name: string, failures = 0): Held => new Held(name, failures).letGo()
const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => "it worked",
    (error: unknown) => error,
  )
/** What the page would show of its programs. */
function shown(view: ProgramSessionSnapshot): unknown {
  if (view.kind !== "active") return view.kind
  const { catalog, preparation } = view
  const programs =
    catalog.kind === "unknown"
      ? []
      : catalog.programs.map(({ name, state }) => `${name} ${state.kind}`)
  return [catalog.kind, programs, preparation.kind]
}
async function printed(runtime: Runtime, path: string): Promise<string> {
  const { exit, stdout } = await runtime.run(path)
  return textOf(stdout.bytes) || JSON.stringify(exit)
}
/** Opens the session again when `old` is loaded, for which `work` of the session waits, but before the session goes on with it. */
async function openedAsItIsDone(
  session: ProgramSession,
  old: Held,
  work: Promise<SessionResult>,
): Promise<unknown> {
  let isOver = false
  const end = work.finally(() => (isOver = true))
  await old.asked.promise
  const tool = session.runtime()!.programs.get("old")!
  // The same load, but with fewer steps behind it than the session has.
  const loaded = tool.preload()
  old.letGo()
  await loaded
  const seen: unknown[] = [tool.state.kind, isOver]
  const replacement = session.open(MEMORY)
  return seen.concat(await end, await replacement, [shown(session.snapshot())])
}
/** A session instead of the case's own runtime, because a page has one at a time. */
const withSession =
  (work: (session: ProgramSession) => Promise<unknown>) =>
  async ({ runtime }: Place): Promise<unknown> => {
    await runtime.dispose()
    const session = new ProgramSession()
    try {
      return await work(session)
    } finally {
      await session.close().catch(() => {})
    }
  }

export const sessionCases: readonly PageCase[] = [
  {
    name: "a session whose start fails says so to its end, and its programs work all the same",
    right: [
      ["unknown", [], "idle"],
      true,
      ["failed", ["tool error"], "idle"],
      "/usr/bin/other\n",
      "completed",
      ["failed", ["tool loaded", "other loaded"], "loaded"],
      true,
      2,
    ],
    got: withSession(async (session) => {
      const tool = new Held("tool", 1)
      const opening = failureOf(session.open({ ...MEMORY, programs: { preload: [tool.pkg] } }))
      await tool.asked.promise
      const early = shown(session.snapshot())
      tool.letGo()
      const isSame = (await opening) === tool.error
      const failed = shown(session.snapshot())
      const runtime = session.runtime()!
      await runtime.programs.onDemand(free("other").pkg)
      const other = await printed(runtime, "/usr/bin/other")
      const again = await session.preload("tool")
      const last = session.snapshot()
      const isKept =
        last.kind === "active" &&
        last.catalog.kind === "failed" &&
        last.catalog.error === tool.error
      return [early, isSame, failed, other, again, shown(last), isKept, tool.loads]
    }),
  },
  {
    name: "a session's load that fails leaves the next one in the queue usable",
    right: [true, "completed", ["known", ["tool loaded"], "loaded"], 2, "/usr/bin/tool\n"],
    got: withSession(async (session) => {
      const tool = free("tool", 1)
      await session.open({ ...MEMORY, programs: { onDemand: [tool.pkg] } })
      const [first, second] = [failureOf(session.preload("tool")), session.preload("tool")]
      const seen = [(await first) === tool.error, await second, shown(session.snapshot())]
      return seen.concat(tool.loads, await printed(session.runtime()!, "/usr/bin/tool"))
    }),
  },
  {
    name: "a load that a session has not begun is over when it opens again or closes",
    right: ["superseded", ["known", [], "idle"], "superseded", "closed"],
    got: withSession(async (session) => {
      const seen: unknown[] = []
      for (const change of [() => session.open(MEMORY), () => session.close()]) {
        await session.open(MEMORY)
        const pending = session.preload()
        // It is out of the queue, but has asked for nothing yet.
        await Promise.resolve()
        const changed = change()
        seen.push(await pending)
        await changed
        seen.push(shown(session.snapshot()))
      }
      return seen
    }),
  },
  ...[0, 1].map((failures): PageCase => ({
    name: `a session that opens again waits for the old one's release, whose load then ${failures ? "fails" : "works"}`,
    right: [
      "opening",
      true,
      "superseded",
      "opening",
      "completed",
      "completed",
      ["known", ["next loaded"], "loaded"],
    ],
    got: withSession(async (session) => {
      const old = new Held("old", failures)
      const next = free("next")
      await session.open({ ...MEMORY, programs: { onDemand: [old.pkg] } })
      const loading = session.preload("old")
      await old.asked.promise
      const queued = session.preload(next.pkg)
      const opening = session.open(MEMORY)
      const seen: unknown[] = [shown(session.snapshot()), session.runtime() === undefined]
      old.comes.resolve()
      seen.push(await loading)
      await old.released.promise
      seen.push(shown(session.snapshot()))
      old.mayGo.resolve()
      return seen.concat(await opening, await queued, [shown(session.snapshot())])
    }),
  })),
  {
    name: "a session's start that is too late changes nothing in the one after it",
    right: Array.from({ length: 2 }, () => ["superseded", "completed", ["known", [], "idle"]]),
    got: withSession(async (session) => {
      const seen: unknown[] = []
      for (const failures of [0, 1]) {
        const old = new Held("old", failures)
        const opening = session.open({ ...MEMORY, programs: { preload: [old.pkg] } })
        await old.asked.promise
        const replacement = session.open(MEMORY)
        old.letGo()
        seen.push([await opening, await replacement, shown(session.snapshot())])
      }
      return seen
    }),
  },
  {
    name: "a load that is done just as its session opens again is superseded, not completed",
    right: ["loaded", false, "superseded", "completed", ["known", [], "idle"]],
    got: withSession(async (session) => {
      const old = new Held("old")
      await session.open({ ...MEMORY, programs: { onDemand: [old.pkg] } })
      return openedAsItIsDone(session, old, session.preload("old"))
    }),
  },
  {
    name: "a start that is done just as its session opens again is superseded, not completed",
    right: ["loaded", false, "superseded", "completed", ["known", [], "idle"]],
    got: withSession((session) => {
      const old = new Held("old")
      const opening = session.open({ ...MEMORY, programs: { preload: [old.pkg] } })
      return openedAsItIsDone(session, old, opening)
    }),
  },
  {
    name: "a session shows what others install, load and remove",
    right: [[], ["tool registered"], ["tool loaded"], []].map((programs) => [
      "known",
      programs,
      "idle",
    ]),
    got: withSession(async (session) => {
      await session.open(MEMORY)
      const { programs } = session.runtime()!
      const seen = [shown(session.snapshot())]
      const steps = [
        () => programs.onDemand(free("tool").pkg),
        () => programs.preload("tool"),
        () => programs.get("tool")!.remove(),
      ]
      for (const step of steps) {
        await step()
        seen.push(shown(session.snapshot()))
      }
      return seen
    }),
  },
  {
    name: "a session whose programs can't be installed says that, not that there are none",
    right: ["ProgramConflictError", ["failed", [], "idle"], "available"],
    got: withSession(async (session) => {
      // The system has a program of this name.
      const opening = session.open({ ...MEMORY, programs: { onDemand: [free("echo").pkg] } })
      const { name } = (await failureOf(opening)) as Error
      const { filesystem } = session.runtime()!
      await filesystem.writeFile("/tmp/still-working", "available")
      return [name, shown(session.snapshot()), await filesystem.readText("/tmp/still-working")]
    }),
  },
  {
    name: "whoever listened to an earlier start hears nothing of the end of its runtime",
    right: [true, true, 0, "ready"],
    got: withSession(async (session) => {
      const states: string[] = []
      const stages: string[] = []
      await session.open({
        filesystem: {
          storage: "memory",
          onStateChange: ({ status }) => void states.push(status),
        },
        onStartupStage: (stage) => void stages.push(stage),
      })
      const before = states.length + stages.length
      const heard = [states.length > 0, stages.includes("ready")]
      await session.open(MEMORY)
      const view = session.snapshot()
      const stage = view.kind === "active" && view.stage
      return [...heard, states.length + stages.length - before, stage]
    }),
  },
  {
    name: "a package that can't release what it has holds up the next session for good",
    right: [true, "failed", true, true, true, "superseded", true],
    got: withSession(async (session) => {
      const { pkg } = free("tool")
      const dispose = (): Promise<void> => Promise.reject(new Error("cannot release"))
      await session.open({ ...MEMORY, programs: { onDemand: [{ ...pkg, dispose }] } })
      const error = await failureOf(session.open(MEMORY))
      const isError = error instanceof Error
      const seen = [isError, shown(session.snapshot()), session.runtime() === undefined]
      seen.push((await failureOf(session.open(MEMORY))) === error)
      seen.push((await failureOf(session.close())) === error)
      const pending = session.preload().catch(String)
      await Promise.resolve()
      const closing = failureOf(session.close())
      return seen.concat(await pending, (await closing) === error)
    }),
  },
]
