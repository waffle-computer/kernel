import { afterEach, expect, test } from "bun:test"
import { EFAULT, EINVAL, ENOSYS } from "../core/control/errno.js"
import type { CpuClock } from "../core/control/cpu-clock.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { directoryState, reserveDirectorySpawn } from "../proc/directory.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { claimOutcome, markStarted, publishWaitStopEvent } from "../proc/outcome.js"
import { serveChildConfirmed } from "../proc/owner/sigchld.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessErrno, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { WorkerProcessClient } from "../proc/worker-client.js"
import { MICROS_PER_TICK } from "../core/control/clock-ticks.js"
import { chargeTicks, creditChildTicks, usedTicks } from "./fixtures/cpu-time.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { ownedSupervisor } from "./support/owned-supervisor.js"
import { TestVfs } from "./vfs-test-fs.js"

const OUT = 64
const USAGE_BYTES = 32
const USAGE_OFFSET = 24
const FILL = 0xaa
const FILL_U64 = 0xaaaa_aaaa_aaaa_aaaan
const NS_PER_TICK = 10_000_000n

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const step of cleanups.splice(0).toReversed()) step()
})

function harness(clock?: Partial<CpuClock>, threadExit?: () => number) {
  const env = makeS2a2OwnerEnv({ capacity: 16 })
  const state = directoryState(env.image.handle)
  const descriptors = new DescriptorTable()
  cleanups.push(() => descriptors.dispose())
  const unused = (): never => {
    throw new Error("unused")
  }
  const client = new WorkerProcessClient({
    transport: env.root,
    descriptors,
    codec: { export: unused, import: unused, discard() {} },
    postMessage() {},
  })
  if (threadExit) client.threadExit = threadExit
  const memory = new WebAssembly.Memory({ initial: 1 })
  const abi = new ProcessABI({
    processIdentity: state.processIdentity,
    memory,
    descriptors,
    fs: new TestVfs(),
    pid: env.root.pid,
    signals: state.signals,
    service: client,
    cpuClock: () =>
      clock && {
        processTime: unused,
        threadTime: unused,
        childrenTime: unused,
        settle: unused,
        ...clock,
      },
  })
  const view = () => new DataView(memory.buffer)
  return {
    env,
    abi,
    memory,
    view,
    spawn() {
      const handle = reserveDirectorySpawn(
        env.image.handle,
        env.identities.pid(),
        state.job,
        env.root.pid,
        state.jobSlot,
        false,
        "independent",
        "process",
      )
      markStarted(directoryState(handle).signals.outcome)
      return handle
    },
    exit(handle: ReturnType<typeof reserveDirectorySpawn>) {
      claimOutcome(directoryState(handle).signals.outcome, { kind: "exited", code: 0 })
      serveChildConfirmed(env.image.root, handle.slot, handle.pid)
    },
    wait(options: number, pid = 0) {
      new Uint8Array(memory.buffer, OUT, USAGE_BYTES).fill(FILL)
      const selector = pid === 0 ? WaitIdType.P_ALL : WaitIdType.P_PID
      const result = abi.imports.waitid!(selector, pid, options | WaitIdOptions.WNOHANG, OUT)
      return {
        result,
        pid: view().getInt32(OUT, true),
        code: view().getInt32(OUT + 4, true),
        used: view().getBigUint64(OUT + USAGE_OFFSET, true),
      }
    },
  }
}

test("WUSAGE reports a child's time and its waited children's, and only then writes 32 bytes", () => {
  const { env, spawn, exit, wait } = harness()
  const child = spawn()
  chargeTicks(child, 31)
  creditChildTicks(child, 17)
  const exited = WaitIdOptions.WEXITED
  expect(wait(exited | WaitIdOptions.WUSAGE)).toMatchObject({ result: 0, pid: 0, used: 0n })
  exit(child)
  const peek = exited | WaitIdOptions.WNOWAIT
  expect(wait(peek)).toMatchObject({ pid: child.pid, used: FILL_U64 })
  expect(wait(peek | WaitIdOptions.WUSAGE)).toMatchObject({
    pid: child.pid,
    used: 48n * NS_PER_TICK,
  })
  expect(usedTicks(env.root).children).toBe(0)
  expect(wait(exited | WaitIdOptions.WUSAGE)).toMatchObject({
    result: 0,
    pid: child.pid,
    code: SigchldCode.CLD_EXITED,
    used: 48n * NS_PER_TICK,
  })
  expect(usedTicks(env.root).children).toBe(48)
  expect(wait(exited | WaitIdOptions.WUSAGE).result).toBe(-ProcessErrno.CHILD)
  expect(usedTicks(env.root).children).toBe(48)
})

test("a stopped child reports its time so far and is not credited", () => {
  const { env, spawn, wait } = harness()
  const child = spawn()
  chargeTicks(child, 9)
  publishWaitStopEvent(directoryState(child).signals.outcome, Signal.SIGSTOP)
  expect(wait(WaitIdOptions.WSTOPPED | WaitIdOptions.WUSAGE)).toMatchObject({
    pid: child.pid,
    code: SigchldCode.CLD_STOPPED,
    used: 9n * NS_PER_TICK,
  })
  expect(usedTicks(env.root).children).toBe(0)
})

test("each collected child brings its own usage", () => {
  const { spawn, exit, wait } = harness()
  const [first, second] = [spawn(), spawn()]
  chargeTicks(first, 3)
  chargeTicks(second, 5)
  exit(first)
  exit(second)
  const options = WaitIdOptions.WEXITED | WaitIdOptions.WUSAGE
  expect(wait(options, second.pid)).toMatchObject({ pid: second.pid, used: 5n * NS_PER_TICK })
  expect(wait(options, first.pid)).toMatchObject({ pid: first.pid, used: 3n * NS_PER_TICK })
})

test("a supervisor's wait reports exactly the time it credits, however late it is charged", async () => {
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  const registry = new ExecutableRegistry()
  registry.register("child", { module, adapter: "preview1" })
  const owned = ownedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  cleanups.push(owned.dispose)
  const { supervisor, root, transport } = owned
  // This check runs before the broker's, so it charges after the wait saw the exit and before the
  // child is collected.
  supervisor.registerChildAccess((pid, consume) => {
    if (consume) chargeTicks(transport(pid), 40)
    return 0
  })
  const spec = { executable: "child", argv: [], env: {}, cwd: "/", job: 0, fds: [] }
  const pid = await owned.spawn(spec)
  chargeTicks(transport(pid), 30)
  supervisor.exit(pid, 0)
  await supervisor.waitForExit(root, pid)
  const options = WaitIdOptions.WEXITED | WaitIdOptions.WUSAGE
  expect(supervisor.waitid(root, WaitIdType.P_PID, pid, options)).toMatchObject({
    pid,
    cpuMicros: 70 * MICROS_PER_TICK,
  })
  expect(usedTicks(transport(root)).children).toBe(70)
})

test("a WUSAGE result that does not fit fails without collecting the child", () => {
  const { abi, memory, spawn, exit, wait } = harness()
  const child = spawn()
  exit(child)
  const options = WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG
  const end = memory.buffer.byteLength - 20
  const waitid = abi.imports.waitid!
  expect(waitid(WaitIdType.P_ALL, 0, options | WaitIdOptions.WUSAGE, end)).toBe(-EFAULT)
  expect(wait(WaitIdOptions.WEXITED).pid).toBe(child.pid)
  expect(waitid(WaitIdType.P_ALL, 0, options | 0x04000000, OUT)).toBe(-EINVAL)
})

test("children_cpu_time writes nanoseconds, and nothing on an error", () => {
  const { abi, memory, view } = harness({ childrenTime: () => 1_234_567 })
  expect(abi.imports.children_cpu_time!(OUT)).toBe(0)
  expect(view().getBigUint64(OUT, true)).toBe(1_234_567_000n)
  expect(abi.imports.children_cpu_time!(memory.buffer.byteLength - 4)).toBe(EFAULT)
  const idle = harness()
  new Uint8Array(idle.memory.buffer, OUT, 8).fill(FILL)
  expect(idle.abi.imports.children_cpu_time!(OUT)).toBe(ENOSYS)
  expect(idle.view().getBigUint64(OUT, true)).toBe(FILL_U64)
})

test("a thread's time is charged before it announces its exit, whatever the reply's timing", () => {
  const order: string[] = []
  const clock = { settle: () => void order.push("settle") }
  const { abi } = harness(clock, () => {
    order.push("exit")
    return 0
  })
  expect(abi.imports.thread_exit!()).toBe(0)
  expect(order).toEqual(["settle", "exit"])
})
