/**
 * What a program had is garbage once it has ended, however it was entered and however it ended. The kernel keeps only the shared
 * memory of a program with threads, and counts it. See `abi/entrance.test.ts` for how threads are entered.
 */
import { afterAll, beforeAll, expect } from "bun:test"
import { Guest } from "../../../kernel/abi/wire.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { guests } from "../../../kernel/worker/program.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32, Op } from "../../../kernel/worker/wasm-code.ts"
import { collectGarbage, collectInImmediate } from "../../collect-garbage.ts"
import { RetentionProbe } from "../../precise-retainers.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { build, call, constant, DROP, type Import, type Shape } from "./module.ts"

const I32_STORE = 0x36
const KEEP_NONE = { slots: 0, pages: 0, grown: 0 }
const NAP_MS = 30
const [MEBIBYTE_PAGES, HANG_MS] = [16, 60_000] as const

const sleep: Import = {
  module: "runtime_proc",
  name: "clock_nanosleep",
  params: [I32, I32, I32, I32],
  results: [I32],
}
/** Zero seconds, and the nanoseconds behind them. */
const [TIME, NANOSECONDS] = [0, 8] as const
const nap = constant(NANOSECONDS).concat(
  constant(NAP_MS * 1e6),
  [I32_STORE, 2, 0],
  constant(1),
  constant(0),
  constant(TIME),
  constant(0),
  call(0),
  DROP,
)
const PROGRAMS: Readonly<Record<string, Shape>> = {
  ends: { functions: [{ code: [], export: "_start" }], pages: MEBIBYTE_PAGES },
  breaks: { functions: [{ code: [Op.UNREACHABLE], export: "_start" }], pages: MEBIBYTE_PAGES },
  naps: {
    imports: [sleep],
    functions: [{ code: nap, export: "_start" }],
  },
}
interface Case {
  readonly script: string
  readonly out?: string
  readonly isBroken?: boolean
}
const CASES: Readonly<Record<string, Case>> = {
  "that a shell waits for": { script: "/work/ends && echo a", out: "a\n" },
  "that a shell becomes": { script: "exec /work/ends" },
  "that waited": { script: "exec /work/naps" },
  "that broke down at once": { script: "exec /work/breaks", isBroken: true },
  "that was killed while it waited": { script: "sleep 100 & kill $!; wait" },
  "that was killed while it computed": { script: "(while :; do :; done) & kill $!; wait" },
  "that ended in a handler": {
    script: "trap 'echo a; exec /work/ends' USR1; kill -USR1 $$; echo b",
    out: "a\n",
  },
  "in a pipeline and in forks": {
    script: "(:; (:; echo a)) | cat | cat; echo $(echo $(echo b))",
    out: "a\nb\n",
  },
}

let probes: RetentionProbe[] = []
/** The memory of each program that runs. */
class SeenGuest extends Guest {
  override bind(...args: Parameters<Guest["bind"]>): void {
    super.bind(...args)
    probes.push(new RetentionProbe(args[0]))
  }
}
const { make } = guests
beforeAll(() => void (guests.make = () => new SeenGuest()))
afterAll(() => void (guests.make = make))

let started: Promise<SuspendHost> | undefined
async function boot(): Promise<SuspendHost> {
  const host = await bootReleased({ kept: KEEP_NONE, diagnostic: () => {} })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, shape] of Object.entries(PROGRAMS))
    root.put(`/work/${name}`, build(shape), 0o755)
  return host
}
for (const [which, { script, out = "", isBroken = false }] of Object.entries(CASES))
  testReleased(
    `nothing keeps the memory of a program ${which}`,
    async () => {
      const host = await (started ??= boot())
      probes = []
      const ended = await sh(host, script)
      const seen = probes
      expect([ended.out, ended.status !== 0]).toEqual([out, isBroken])
      expect(seen.length).toBeGreaterThan(0)
      if (await collectGarbage(() => seen.every((probe) => probe.collected()))) return
      const kept = seen.filter((probe) => !probe.collected())
      const path = await kept[0]?.preciseRetainerPath()
      await collectInImmediate()
      const freed = kept.filter((probe) => probe.collected()).length
      throw new Error(
        `${kept.length} of ${seen.length} are still there: ${path}. Another collection from setImmediate freed ${freed}`,
      )
    },
    HANG_MS,
  )
