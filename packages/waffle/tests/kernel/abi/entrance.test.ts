/** The Worker's way into its programs holds none of them once it is in, or it would keep the memory of one that has ended. */
import { expect, test } from "bun:test"
import { Jspi, jspiEntrance } from "../../../kernel/abi/placement.ts"
import { I32, Op } from "../../../kernel/worker/wasm-code.ts"
import { collectGarbage } from "../../collect-garbage.ts"
import { RetentionProbe } from "../../precise-retainers.ts"
import { build, call, DROP } from "../worker/module.ts"

type Work = () => unknown
type Enter = (exports: WebAssembly.Exports) => () => Promise<unknown>

const ANSWER = 7
const [ARENA, NUMBER, ARGUMENT] = [64, 2, 3] as const
const PROGRAM = new WebAssembly.Module(
  build({
    imports: [{ module: "test", name: "work", params: [], results: [I32] }],
    functions: [
      { code: call(0).concat(DROP), export: "_start" },
      { results: [I32], code: call(0), export: "dispatch" },
      { params: [I32, I32], code: call(0).concat(DROP), export: "thread" },
      { params: [I32, I32, I32], code: call(0).concat(DROP), export: "again" },
    ],
  }),
)
const BROKEN = new WebAssembly.Module(
  build({
    imports: [{ module: "test", name: "work", params: [], results: [I32] }],
    functions: [{ code: [Op.UNREACHABLE], export: "_start" }],
  }),
)
/** One for all tests, as a Worker has it. One that nobody uses any more would be collected, with all that it holds. */
const entrance = jspiEntrance()
const WAYS: Readonly<Record<string, Enter>> = {
  program: ({ _start }) => entrance.start(_start),
  "signal handler": ({ dispatch }) => entrance.dispatch(dispatch),
  thread: ({ thread }) => entrance.thread(thread, NUMBER, ARGUMENT),
  "thread that goes on after a fork": ({ again }) =>
    entrance.thread(again, ARENA, NUMBER, ARGUMENT),
}
const WORK: Readonly<Record<string, Work>> = {
  "that never waits": () => ANSWER,
  "that waits": () => Bun.sleep(1).then(() => ANSWER),
}

/** A new instance whose functions do `work`, and what tells whether its memory is still there. */
function load(work: Work, module = PROGRAM) {
  const suspending = new Jspi.Suspending(work as () => Promise<number>)
  const { exports } = new WebAssembly.Instance(module, { test: { work: suspending } })
  return { exports, probe: new RetentionProbe(exports.memory as WebAssembly.Memory) }
}
async function expectGone(probe: RetentionProbe): Promise<void> {
  if (await collectGarbage(() => probe.collected())) return
  throw new Error(`the memory is still there: ${await probe.preciseRetainerPath()}`)
}

for (const [way, enter] of Object.entries(WAYS))
  for (const [how, work] of Object.entries(WORK))
    test(`a ${way} ${how} is not kept`, async () => {
      const once = async (): Promise<RetentionProbe> => {
        const { exports, probe } = load(work)
        await enter(exports)()
        return probe
      }
      await expectGone(await once())
      // It is of use for others.
      await enter(load(work).exports)()
    })
test("a program that breaks down at once is not kept", async () => {
  const once = async (): Promise<RetentionProbe> => {
    const { exports, probe } = load(() => ANSWER, BROKEN)
    const ended = entrance
      .start(exports._start)()
      .then(
        () => "",
        (error: unknown) => String(error),
      )
    expect(await ended).toContain("RuntimeError")
    return probe
  }
  await expectGone(await once())
})
test("a program is not kept when another one was entered on its stack, nor is that one", async () => {
  const order: string[] = []
  const once = async (): Promise<RetentionProbe[]> => {
    const inner = load(() => order.push("inner"))
    let within: Promise<unknown> | undefined
    const outer = load(() => {
      order.push("outer")
      within ??= entrance.start(inner.exports._start)()
      order.push("outer again")
      return ANSWER
    })
    await entrance.start(outer.exports._start)()
    await within
    return [outer.probe, inner.probe]
  }
  for (const probe of await once()) await expectGone(probe)
  expect(order).toEqual(["outer", "inner", "outer again"])
})
