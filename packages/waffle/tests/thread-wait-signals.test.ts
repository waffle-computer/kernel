import { afterEach, beforeEach, expect, test } from "bun:test"
import { waitAttachment, DetachWitness } from "../browser/process-broker/threads/attachments.js"
import { MAIN_THREAD } from "../browser/process-broker/threads/main-revocation.js"
import { signalResults } from "./fixtures/signal-results.js"
import { CopyWord, NO_COPY, WriterState, parkLaneStopAck } from "../core/control/park-lane.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad, controlStore } from "../proc/control.js"
import { jobStopToken, requestSignal, wakeParkWord } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { ATTEMPT } from "./fixtures/thread-copy.js"
import { successorPath } from "./fixtures/thread-exec.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  DONE,
  GO,
  READY,
  SIGINFO,
  PATHS,
  bytes,
  answer,
  awaitWord,
  keep,
  loaded,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

const winch = Signal.SIGWINCH
const calls = answer(0)
const handlerTid = answer(1)
const mainTid = answer(2)
const atReturn = answer(3)
const status = answer(4)
const killResult = answer(5)
const timed = answer(6)
const TIMED_OUT = 2
const word = (address: number) => launch.images.word(address)
const imports = `
  (import "runtime_proc" "thread_id" (func $task (result i32)))
  (import "runtime_proc" "getpid" (func $pid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))`
const handler = (signal: number, body = "") => `
  (func (export "__waffle_signal_dispatch") (result i32)
    (if (i32.ne (call $claim_signal (i32.const ${SIGINFO})) (i32.const ${signal}))
      (then unreachable))
    ${keep(1, "(call $task)")}
    (drop (i32.atomic.rmw.add (i32.const ${calls}) (i32.const 1)))
    ${body}
    (i32.const ${DispatchFlags.RAN}))`

/** The peer cannot complete the join until the page has observed the handler receipt. */
async function parkedPair(sender = false, signal: number = winch) {
  const source = await threaded(
    [
      `(drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))`,
      keep(2, "(call $task)"),
      spawnThread(),
      keep(4, `(memory.atomic.wait32 (i32.const ${DONE}) (i32.const 0) (i64.const -1))`),
      keep(3, loaded(calls)),
      // The peer is unfinished. Rechecking with an expired deadline still times out.
      keep(6, `(memory.atomic.wait32 (i32.const ${DONE}) (i32.const 0) (i64.const 1))`),
      awaitWord(DONE),
    ].join("\n"),
    [
      sender ? awaitWord(GO) : "",
      sender ? keep(5, `(call $kill (call $pid) (i32.const ${signal}))`) : "",
      awaitWord(READY),
    ].join("\n"),
    imports,
    handler(signal),
  )
  const command = await launch.start(source)
  await eventually(() => launch.waitOf(launch.main!)?.address, DONE)
  await eventually(() => launch.waitOf(launch.sibling!)?.address, sender ? GO : READY)
  return command
}

async function finish(command: Awaited<ReturnType<typeof parkedPair>>) {
  await eventually(() => word(atReturn), 1)
  expect(word(handlerTid)).toBe(word(mainTid))
  expect(word(mainTid)).toBeGreaterThan(0)
  expect(word(status)).toBe(0)
  await eventually(() => word(timed), TIMED_OUT)
  expect(word(DONE)).toBe(0)
  launch.images.signal(READY)
  expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  expect(word(calls)).toBe(1)
  expect(word(killResult)).toBe(0)
  for (const backing of launch.program.backings()) {
    expect(backing.fence).toBe("passed")
    expect(backing.aliases).toMatchObject({ reserved: 0, retained: 0, transferred: 0 })
  }
}

test(
  "a sibling's process kill dispatches on the joining main before wait returns",
  async () => {
    const command = await parkedPair(true)
    launch.images.signal(GO)
    await eventually(() => launch.waitOf(launch.sibling!)?.address, READY)
    await finish(command)
  },
  TEST_CAP_MS,
)

for (const resume of [Signal.SIGCONT, Signal.SIGKILL]) {
  test(
    `a stopped main defers a handled command signal until resume by ${resume}`,
    async () => {
      const command = await parkedPair()
      await command.signal(Signal.SIGSTOP)
      const token = jobStopToken(controlLoad(launch.signals.jobStop!, 0))
      expect(token).toBeGreaterThan(0)
      await command.signal(winch)
      const ack = parkLaneStopAck(launch.main!.parkLane!)
      await eventually(() => Atomics.load(ack, 0), token)
      expect(launch.waitOf(launch.main!)).toBeNull()
      expect(word(calls)).toBe(0)
      await command.signal(resume)
      if (resume === Signal.SIGKILL) {
        expect((await launch.program.settled(command)).exit).toMatchObject({
          kind: "signaled",
          code: resume,
        })
        expect(word(calls)).toBe(0)
        return
      }
      await finish(command)
    },
    TEST_CAP_MS,
  )
}

test(
  "a refused fatal job revocation preserves both the failure and a joining main's delivery",
  async () => {
    const signal = Signal.SIGUSR1
    const command = await parkedPair(false, signal)
    const main = launch.main!
    const root = main.runtimeProcess!
    const fixture = signalResults(root)
    const { dispatch, hooks, job } = fixture
    const failed = root.pid + 1
    const refusal = new Error("fatal member refused revocation")
    const lane = main.parkLane!
    const provider = waitAttachment(lane, () => launch.images.memory.buffer, hooks.report)
    provider.attach(MAIN_THREAD, { noMoreAccess() {} })
    hooks.publish = async () => {
      requestSignal({ ...launch.signals, park: new Int32Array(lane, 0, 1) }, signal)
      controlStore(launch.signals.interrupt, 0, 0)
      return { found: true, delivered: true, pids: [failed, root.pid], fatalPids: [failed] }
    }
    hooks.revoke = () => {
      throw refusal
    }
    hooks.wake = (pid) => {
      if (pid === failed) throw new Error("optional wake failure")
      if (pid === root.pid) provider.wakeSignal()
    }
    hooks.report = () => {
      throw new Error("optional reporter failure")
    }
    try {
      await expect(dispatch.killJob(job, signal)).rejects.toBe(refusal)
      expect(fixture.attempted).toEqual([failed])
      expect(fixture.failures).toHaveLength(1)
      expect(hooks.held).toBe(false)
      await finish(command)
    } finally {
      provider.detach(MAIN_THREAD, DetachWitness.STOPPED)
      fixture.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "a secondary exec retires a waiting handler and only the new main takes the next signal",
  async () => {
    const install = `(drop (call $signal (i32.const ${winch}) (i32.const ${RuntimeSignalMode.HANDLE})))`
    const request = JSON.stringify({
      executable: successorPath,
      argv: [successorPath],
      env: {},
      cwd: "/",
      exactDescriptors: true,
    })
    const source = await threaded(
      [install, spawnThread(), awaitWord(DONE)].join("\n"),
      [
        awaitWord(GO),
        bytes(PATHS, request),
        `(call $proc_exit (call $exec (i32.const ${PATHS}) (i32.const ${request.length})))`,
      ].join("\n"),
      imports,
      handler(winch, awaitWord(READY)),
    )
    const successor = await threaded(
      [install, awaitWord(READY)].join("\n"),
      "",
      imports,
      handler(winch),
    )
    const command = await launch.start(source, undefined, [
      { path: successorPath, source: async () => successor },
    ])
    const old = launch.main!
    await eventually(() => launch.waitOf(old)?.address, DONE)
    await command.signal(winch)
    await eventually(() => launch.waitOf(old)?.address, READY)
    expect(word(calls)).toBe(1)
    launch.images.signal(GO)
    await eventually(
      () => launch.main !== old && launch.waitOf(launch.main!)?.address === READY,
      true,
    )
    const replacement = launch.main!
    expect(replacement.sharedMemory).not.toBe(old.sharedMemory)
    const fresh = new Int32Array(replacement.sharedMemory!.buffer)
    const index = calls / Int32Array.BYTES_PER_ELEMENT
    expect(Atomics.load(fresh, index)).toBe(0)
    await command.signal(winch)
    await eventually(() => Atomics.load(fresh, index), 1)
    expect(Atomics.load(new Int32Array(old.sharedMemory!.buffer), index)).toBe(1)
    Atomics.store(fresh, READY / Int32Array.BYTES_PER_ELEMENT, 1)
    Atomics.notify(fresh, READY / Int32Array.BYTES_PER_ELEMENT)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(launch.program.backings()).toHaveLength(2)
    for (const backing of launch.program.backings()) {
      expect(backing.fence).toBe("passed")
      expect(backing.aliases).toMatchObject({ reserved: 0, retained: 0, transferred: 0 })
    }
  },
  TEST_CAP_MS,
)

test(
  "a copy-paused main acknowledges a new job stop and dispatches only after both releases",
  async () => {
    const command = await parkedPair()
    const main = launch.main!
    const writer = new Int32Array(main.copyControl!)
    const park = new Int32Array(main.parkLane!, 0, 1)
    const ack = parkLaneStopAck(main.parkLane!)
    await eventually(() => Atomics.load(writer, CopyWord.WRITER), WriterState.QUIET)
    Atomics.store(writer, CopyWord.REQUEST, ATTEMPT)
    try {
      await command.signal(winch)
      await eventually(() => Atomics.notify(park, 0), 1)
      await command.signal(Signal.SIGSTOP)
      const token = jobStopToken(controlLoad(launch.signals.jobStop!, 0))
      await eventually(() => Atomics.load(ack, 0), token)
      await command.signal(Signal.SIGCONT)
      await eventually(() => Atomics.load(ack, 0), 0)
      await eventually(() => Atomics.notify(park, 0), 1)
      expect(Atomics.load(writer, CopyWord.REQUEST)).toBe(ATTEMPT)
      expect(word(calls)).toBe(0)
      expect(word(atReturn)).toBe(0)
    } finally {
      Atomics.store(writer, CopyWord.REQUEST, NO_COPY)
      wakeParkWord(park)
    }
    await finish(command)
  },
  TEST_CAP_MS,
)

test(
  "a late futex wake cannot reenter a growing Wasm thread during the copy",
  async () => {
    const source = await threaded(
      [spawnThread(), awaitWord(DONE)].join("\n"),
      [
        keep(0, `(memory.atomic.wait32 (i32.const ${GO}) (i32.const 0) (i64.const -1))`),
        keep(1, "(memory.grow (i32.const 1))"),
      ].join("\n"),
    )
    const command = await launch.start(source)
    const sibling = launch.sibling!
    const writer = new Int32Array(sibling.copyControl!)
    const park = new Int32Array(sibling.parkLane!, 0, 1)
    await eventually(() => launch.waitOf(sibling)?.address, GO)
    await eventually(() => Atomics.load(writer, CopyWord.WRITER), WriterState.QUIET)
    const bytes = launch.images.memory.buffer.byteLength
    Atomics.store(writer, CopyWord.REQUEST, ATTEMPT)
    try {
      await eventually(() => launch.images.wake32(GO), 1)
      await eventually(() => Atomics.notify(park, 0), 1)
      expect(launch.images.memory.buffer.byteLength).toBe(bytes)
      expect(word(answer(1))).toBe(0)
      expect(word(DONE)).toBe(0)
    } finally {
      Atomics.store(writer, CopyWord.REQUEST, NO_COPY)
      wakeParkWord(park)
    }
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(word(answer(0))).toBe(0)
    expect(word(answer(1))).toBe(2)
    expect(launch.images.memory.buffer.byteLength).toBeGreaterThan(bytes)
  },
  TEST_CAP_MS,
)
