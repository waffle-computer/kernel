/** One Worker, several suspended Wasm stacks, and one set of imports. */
import { expect, test } from "bun:test"
import { Jspi } from "../../../kernel/abi/placement.ts"
import { mappedWorker } from "../../../kernel/mapped.ts"
import { exchangeLoader } from "../../../kernel/shared-memory/exchange/loader.ts"
import { newWaiter } from "../../../kernel/abi/suspend.ts"
import { registerName } from "../../../kernel/worker/prepare/registers.ts"
import { I32, Kind, Op } from "../../../kernel/worker/wasm-code.ts"
import { WasmValType } from "../../../memory/wasm-format.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { call, constant, global, I64, type Shape, wide } from "./module.ts"
import {
  add,
  BEGUN,
  DONE,
  exit,
  EXIT,
  read,
  SPAWN,
  spawnOrExit,
  SUM,
  threaded,
  waitUntil,
  wake,
} from "./threaded.ts"

const COUNT = 3
const STACK = 0
const TLS = 1
const ARGUMENT = [Op.LOCAL_GET, 1]
const FIRST = 42
const ID = { module: "runtime_proc", name: "thread_id", params: [], results: [I32] }
const MAP = {
  module: "runtime_fs",
  name: "mmap_shared",
  params: [I32, I32, I64, I32, I32, I32, I32, I32, I32, I32, I32],
  results: [I32],
}
const threadId = call(2)
const check = (index: number, value: readonly number[]): number[] =>
  add(SUM, [Op.GLOBAL_GET, index].concat(value, Op.I32_NE))

/** Count mismatches. Leave the caller's public ID on its stack across the wait and ask again
 * afterwards. All three threads must have set both globals before any one can check them. */
function stacks(more: Partial<Shape> = {}) {
  const begin = Array.from({ length: COUNT }, (_, i) => spawnOrExit(i + 1)).flat()
  const main = begin.concat(waitUntil(DONE, COUNT, 0), exit(read(SUM)))
  const meet = add(BEGUN, constant(1)).concat(wake(BEGUN), waitUntil(BEGUN, COUNT, 0))
  const thread = check(STACK, constant(FIRST)).concat(
    check(TLS, constant(0)),
    ARGUMENT,
    Op.GLOBAL_SET,
    STACK,
    ARGUMENT,
    Op.GLOBAL_SET,
    TLS,
    add(SUM, threadId.concat(meet, threadId, Op.I32_NE)),
    check(STACK, ARGUMENT),
    check(TLS, ARGUMENT),
    add(DONE, constant(1)),
    wake(DONE),
  )
  return threaded({
    main,
    thread,
    imports: [EXIT, SPAWN, ID],
    globals: [global(FIRST), global(0)],
    ...more,
  })
}

const withLong = {
  globals: [global(FIRST), global(0), [I64, 1].concat(wide(0n), Op.END)],
}
const separate = {
  globals: [global(FIRST), global(0), [WasmValType.F32, 1, Op.F32_CONST, 0, 0, 0, 0, Op.END]],
}
const collision: Partial<Shape> = { exports: [[registerName(0), Kind.GLOBAL, TLS]] }
for (const [name, shape, instances] of [
  ["several stacks share one set of globals", {}, 1],
  [
    "each thread that can map files has its own entry",
    { imports: [EXIT, SPAWN, ID, MAP] },
    COUNT + 1,
  ],
  ["64-bit integer globals also round-trip", withLong, 1],
  ["a floating-point global keeps its exact bits in a separate instance", separate, COUNT + 1],
  ["guest-chosen export names never select the globals", collision, COUNT + 1],
] as const) {
  testReleased(name, async () => {
    const host = await bootReleased({
      meteredCalls: 1,
      mappings: (worker) => mappedWorker(worker.core, worker, exchangeLoader()),
    })
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/stacks", stacks(shape), 0o755)
    const { made } = host.shared.counts
    expect((await sh(host, "/work/stacks")).status).toBe(0)
    expect(host.shared.counts.made - made).toBe(instances)
  })
}

test("a rejected suspension restores the caller before the exception escapes", async () => {
  const waiter = newWaiter(Jspi.Suspending)
  const wait = Jspi.promising(waiter.wait)
  const first = Promise.withResolvers<number>()
  const second = Promise.withResolvers<number>()
  const entered: number[] = []
  waiter.handOver(
    () => entered.push(1),
    () => first.promise,
  )
  const one = wait()
  waiter.handOver(
    () => entered.push(2),
    () => second.promise,
  )
  const two = wait()
  const error = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])
  first.reject(error)
  await expect(one).rejects.toBe(error)
  expect(entered).toEqual([1])
  second.resolve(FIRST)
  expect(await two).toBe(FIRST)
  expect(entered).toEqual([1, 2])
})

test("an interrupted handover does not restore its owner on an unrelated wait", async () => {
  const waiter = newWaiter(Jspi.Suspending)
  const wait = Jspi.promising(waiter.wait)
  let returned = false
  waiter.handOver(
    () => {
      returned = true
    },
    () => 0,
  )
  waiter.handOver(undefined, async () => FIRST)
  expect(await wait()).toBe(FIRST)
  expect(returned).toBe(false)
})
