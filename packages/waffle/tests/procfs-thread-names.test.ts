import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { DriverKind } from "../vfs/types.js"
import { Gate, LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  BUFFER,
  GO,
  MAIN_READY,
  PATHS,
  READY,
  ROOT_FD,
  THREAD_COUNT,
  THREAD_FD,
  THREAD_IOV,
  answer,
  awaitWord,
  bytes,
  iovec,
  keep,
  loaded,
  set,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { compileInlineCProbe } from "./linux-parity-libc-build.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

const CREATOR = 0
const CHILD = 1
const FIRST_SPAWN = 2
const SECOND_SPAWN = 3
const PATH_LENGTH = 4
const RENAME = 128
const RETURN = 132
const read = (slot: number) => launch.images.word(answer(slot))

const rename = (name: string) => `
  ${bytes(BUFFER, name)}
  ${iovec(THREAD_IOV, BUFFER, name.length)}
  (if (call $fd_write ${loaded(THREAD_FD)} (i32.const ${THREAD_IOV})
    (i32.const 1) (i32.const ${THREAD_COUNT})) (then unreachable))`

// The secondary names itself and creates a third image before reporting THREAD_STARTED.
const init = `
  (func $init
    (if (i32.eqz ${loaded(MAIN_READY)}) (then (return)))
    (if ${loaded(READY)} (then ${keep(CHILD, "(call $task)")} (return)))
    ${keep(CREATOR, "(call $task)")} ${set(READY)} ${awaitWord(RENAME)}
    (if (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATHS})
      ${loaded(answer(PATH_LENGTH))} (i32.const 0) (i64.const ${RIGHT_FD_WRITE})
      (i64.const 0) (i32.const 0) (i32.const ${THREAD_FD})) (then unreachable))
    ${rename("creator")}
    ${keep(SECOND_SPAWN, "(call $thread_spawn (i32.const 1))")}
    ${rename("changed")}
    (drop (call $fd_close ${loaded(THREAD_FD)})))
  (start $init)`

test(
  "a nested spawn inherits its actual creator's name before either entry point runs",
  async () => {
    const source = await threaded(
      `${set(MAIN_READY)} ${keep(FIRST_SPAWN, "(call $thread_spawn (i32.const 0))")}
       ${set(GO)} ${awaitWord(RETURN)}`,
      awaitWord(RETURN),
      '(import "runtime_proc" "thread_id" (func $task (result i32)))',
      init,
    )
    const command = await launch.start(source, Gate.ATTACH)
    await eventually(() => launch.permit, PermitState.GRANTED)
    const fs = launch.program.runtime.filesystem
    const pid = launch.main!.runtimeProcess!.pid
    const creator = Atomics.load(
      new Int32Array(launch.sibling!.parkLane!),
      ParkLaneWord.SECONDARY_TASK,
    )
    const task = `/proc/${pid}/task`
    const list = await fs.lookup(task)
    if (list?.kind !== "dir") throw new Error("missing task directory")
    expect(Array.from(list.children.keys())).toEqual([String(pid)])
    expect(await fs.readText(`/proc/${pid}/status`)).toContain("Threads:\t1\n")
    expect(await fs.lookup(`/proc/${creator}`)).toBeUndefined()
    expect(await fs.lookup(`${task}/${creator}`)).toBeUndefined()
    launch.release()
    await eventually(() => launch.images.word(READY), 1)
    expect(read(CREATOR)).toBe(creator)
    expect(await fs.readText(`/proc/${creator}/comm`)).toBe("threaded\n")
    const path = new TextEncoder().encode(`proc/${creator}/comm`)
    new Uint8Array(launch.images.memory.buffer).set(path, PATHS)
    launch.images.signal(answer(PATH_LENGTH), path.length)
    launch.images.signal(RENAME)
    await eventually(() => launch.images.word(GO), 1)
    const child = read(CHILD)
    expect(read(FIRST_SPAWN)).toBeGreaterThan(0)
    expect(read(SECOND_SPAWN)).toBeGreaterThan(0)
    expect(await fs.readText(`/proc/${pid}/comm`)).toBe("threaded\n")
    expect(await fs.readText(`${task}/${creator}/comm`)).toBe("changed\n")
    expect(await fs.readText(`/proc/${child}/comm`)).toBe("creator\n")
    expect(await fs.readText(`${task}/${child}/stat`)).toStartWith(`${child} (creator) `)
    expect(await fs.readText(`/proc/${child}/status`)).toStartWith("Name:\tcreator\n")
    launch.images.signal(RETURN)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

const CAN_COMPILE_LIBC = Boolean(process.env.WASI_SDK_PATH)
const THREAD_NAMES = "/bin/libc-thread-names"
const DECODER = new TextDecoder()
/** Compiling the guest on first use shares the hang cap with its run. */
const LIBC_CAP_MS = 180_000

/** Run the compiled libc naming guest in `mode`, after `prepare` has shaped the filesystem. */
async function runThreadNames(
  wasm: Uint8Array<ArrayBuffer>,
  mode: string,
  prepare: (runtime: Runtime) => Promise<void>,
): Promise<string> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
  })
  try {
    // Installing waits for the filesystem, so the mount table is current when `prepare` reads it.
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "libc-thread-names",
        programs: [{ path: THREAD_NAMES, source: async () => wasm }],
      }),
    ])
    await prepare(runtime)
    const result = await runtime.run(THREAD_NAMES, [mode], { deadlineMs: 60_000 })
    expect(DECODER.decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    return DECODER.decode(result.stdout.bytes)
  } finally {
    await runtime.dispose()
  }
}

/** Replace procfs with an empty world-writable tmpfs, so a guest can plant its own comm. */
async function withoutProcfs(runtime: Runtime): Promise<void> {
  const procfs = runtime.mounts.list().find(({ type }) => type === DriverKind.PROCFS)
  if (!procfs) throw new Error("the default layout has no procfs")
  await runtime.mounts.unmount(procfs.id)
  await runtime.mounts.mount({ at: "/proc", type: DriverKind.TMPFS, rootMode: 0o1777 })
}

describe.skipIf(!CAN_COMPILE_LIBC)("libc pthread_setname_np and pthread_getname_np", () => {
  let wasm: Promise<Uint8Array<ArrayBuffer>> | undefined
  const guest = () => {
    wasm ??= compileInlineCProbe(
      "libc-thread-names",
      readFileSync(new URL("./fixtures/libc-thread-names.c", import.meta.url), "utf8"),
      "wasm32-wasip1-threads",
    )
    return wasm
  }

  test(
    "names reach procfs from any directory and close every descriptor they open",
    async () => {
      expect(await runThreadNames(await guest(), "procfs", async () => {})).toBe(
        "procfs names agree with comm and close every descriptor\n",
      )
    },
    LIBC_CAP_MS,
  )

  test(
    "without procfs a missing comm, a planted file, a FIFO and symbolic links are refused",
    async () => {
      expect(await runThreadNames(await guest(), "no-procfs", withoutProcfs)).toBe(
        "missing procfs, planted file, FIFO and symbolic links refused\n",
      )
    },
    LIBC_CAP_MS,
  )
})
