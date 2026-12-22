import { beforeAll, test } from "bun:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { untilObserved } from "../../packages/waffle/testing/page-wait.ts"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { ChargeState, type SharedGuestSnapshot } from "../../packages/waffle/memory/shared-guest.ts"
import { ProcessAdmissionStage } from "../../packages/waffle/proc/admission.ts"
import { Signal, ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { Errno } from "../../packages/waffle/vfs/errno.ts"
import { createRuntime, type Runtime } from "../../packages/waffle/runtime.ts"
import { installPrograms, defineProgramPackage } from "../../packages/waffle/programs/index.ts"
import { VfsReadRectsClient } from "../../packages/waffle/vfs/worker/read-rects-port.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { rewriteInterrupts } from "../../packages/waffle/interrupt/rewriter.ts"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import {
  DEFAULT_WASI_TARGET,
  WASI_TARGETS,
  readWasiLibcPin,
  resolveWasiSdk,
} from "../wasi-libc-install.ts"
import { output, root } from "./sources.ts"
import { build, command, type Command } from "./build.ts"
import { accept } from "./wire.ts"
import {
  roundtrip,
  registry,
  configure,
  createPool,
  checkCursor,
  checkFrames,
} from "./compositor.ts"

const env = { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" }
const deadlineMs = 30_000
const wafflify = await loadWafflify()

async function listen(runtime: Runtime) {
  const fs = runtime.filesystem
  await fs.mkdirp(env.XDG_RUNTIME_DIR)
  await fs.chmod(env.XDG_RUNTIME_DIR, 0o700)
  const dir = await fs.directoryHandle(env.XDG_RUNTIME_DIR)
  try {
    const network = await runtime.network()
    return await network.listenLocal({
      directory: dir.handle,
      name: env.WAYLAND_DISPLAY,
      credentials: { pid: 42, uid: 1000, gid: 1000 },
    })
  } finally {
    dir.release()
  }
}

async function serve(
  runtime: Runtime,
  listener: Awaited<ReturnType<typeof listen>>,
  name: Command,
) {
  const peer = await accept(listener)
  if (name === command.roundtrip) return roundtrip(peer)
  const cursor = name === command.cursor
  const { shm, compositor, shell } = await registry(peer, cursor)
  const window = cursor ? undefined : await configure(peer, compositor!, shell!)
  const port = new VfsReadRectsClient(await runtime.filesystem.createReadRectsPort())
  function checkPool(pool: Awaited<ReturnType<typeof createPool>>) {
    if (window) return checkFrames(peer, pool, port, window)
    return checkCursor(peer, pool, port)
  }
  try {
    const pool = await createPool(peer, shm)
    try {
      await checkPool(pool)
      assert.equal(peer.handles.length, 0)
    } finally {
      await listener.closeReadFileHandle(pool.handle)
    }
    await assert.rejects(
      port.readRects({
        handle: pool.handle,
        offset: 0,
        width: 1,
        height: 1,
        stride: 4,
        bytesPerPixel: 4,
        rects: [{ x: 0, y: 0, width: 1, height: 1 }],
      }),
      { errno: Errno.EBADF },
    )
  } finally {
    port.close()
  }
}

async function run(runtime: Runtime, path: string, expected: string) {
  const result = await runtime.run(path, [], { env, deadlineMs })
  const stderr = new TextDecoder().decode(result.stderr.bytes)
  assert.deepEqual(
    result.exit,
    { kind: ProcessExitKind.EXITED, code: 0, status: 0 },
    stderr + JSON.stringify(result.exit),
  )
  assert.equal(stderr, expected)
}

async function testCallbacks(runtime: Runtime, path: string) {
  await run(runtime, path, "")
  for (const mode of ["mutated", "null", "null-values", "null-slot", "unprepared"]) {
    const { exit } = await runtime.run(path, [mode], { deadlineMs })
    assert.equal(exit?.kind, ProcessExitKind.SIGNALED, mode)
    assert.equal(exit.code, Signal.SIGABRT, mode)
  }
}

async function testClient(runtime: Runtime, path: string, name: Command) {
  const listener = await listen(runtime)
  // Both upstream allocators fall back to a named temporary here if memfd fails.
  const changes: (string | null)[] = []
  const watch = runtime.filesystem.watch(env.XDG_RUNTIME_DIR, {
    onBatch: (batch) => {
      for (const event of batch.events) changes.push(event.name)
    },
    onError: (error) => changes.push(error.message),
  })
  try {
    await Promise.all([
      serve(runtime, listener, name),
      run(runtime, path, name === command.weston ? "simple-shm exiting\n" : ""),
    ])
    assert.deepEqual(changes, [])
  } finally {
    watch.close()
    listener.port.close()
    await listener.close()
  }
}

async function exercise(name: Command, bytes: Uint8Array<ArrayBuffer>) {
  const [memory] = parseModuleMemory(bytes)
  const profile =
    memory.kind === "private" ? InterruptProfile.Ordinary : InterruptProfile.Supervised
  assert.ok(WebAssembly.validate(rewriteInterrupts(bytes, { profile })))
  assert.ok(WebAssembly.validate(wafflify(bytes, profile).bytes))
  // Finalization can remove a retired backing before dispose() returns. Observe each launch
  // while the Worker holds its alias, then check teardown for every surviving backing.
  const launches: (SharedGuestSnapshot | undefined)[] = []
  const runtime = createRuntime({
    onProcessAdmission({ stage, pid, directory }) {
      if (stage !== ProcessAdmissionStage.LAUNCHED) return
      const { sharedGuests } = ledger.snapshot()
      launches.push(
        sharedGuests.find(({ owner }) => owner.pid === pid && owner.directory === directory),
      )
    },
  })
  const ledger = runtime.sharedMemory
  const earlier = new Set(ledger.snapshot().sharedGuests.map((backing) => backing.id))
  const path = "/bin/" + name
  try {
    await installPrograms(runtime, [
      defineProgramPackage({ name, programs: [{ path, source: async () => bytes }] }),
    ])
    if (name === command.callbacks) await testCallbacks(runtime, path)
    else if (name === command.keyboard) await run(runtime, path, "")
    else await testClient(runtime, path, name)
  } finally {
    await runtime.dispose()
  }
  assert.ok(launches.length > 0)
  for (const backing of launches) {
    if (memory.kind === "private") {
      assert.equal(backing, undefined)
      continue
    }
    assert.ok(backing && !earlier.has(backing.id), "expected a new shared guest backing at launch")
    assert.equal(backing.phase, ChargeState.Live)
    assert.ok(backing.aliases.transferred > 0)
  }
  // Private guest tickets settle on Bun's Worker close event, which can follow disposal.
  if (memory.kind === "private")
    await untilObserved(
      async () => ledger.snapshot().debtBytes === 0,
      "private guest memory release",
    )
  const snapshot = ledger.snapshot()
  assert.equal(snapshot.debtBytes, 0)
  assert.deepEqual(snapshot.contradictions, [])
  const sharedGuests = snapshot.sharedGuests.filter((backing) => !earlier.has(backing.id))
  for (const backing of sharedGuests) {
    assert.equal(backing.phase, ChargeState.AwaitingCollection)
    assert.deepEqual(backing.mappers, { active: 0, retained: 0 })
    assert.equal(backing.fence, "passed")
    assert.deepEqual(backing.aliases, { reserved: 0, transferred: 0, retained: 0 })
  }
}

let guests: Awaited<ReturnType<typeof build>>
beforeAll(async () => {
  guests = await build()
}, 300000)
test("wasm32-wasip1 archives and linked client use no atomics or shared memory", () => {
  const { sdk } = resolveWasiSdk(readWasiLibcPin(join(root, "packages/waffle")))
  const dir = join(output, DEFAULT_WASI_TARGET)
  const client = guests[WASI_TARGETS.indexOf(DEFAULT_WASI_TARGET)].roundtrip
  const [memory] = parseModuleMemory(client)
  assert.equal(memory.kind, "private")
  assert.equal(memory.origin, "defined")
  // Clang advertises -matomics even when a source uses no atomic instructions.
  const features = WebAssembly.Module.customSections(
    new WebAssembly.Module(client),
    "target_features",
  )
  assert.equal(features.length, 1)
  assert.doesNotMatch(new TextDecoder().decode(features[0]), /atomics/)
  for (const file of [
    "libwayland-client.a",
    "libwayland-cursor.a",
    "libffi.a",
    "libxkbcommon.a",
    "roundtrip.wasm",
  ]) {
    const code = execFileSync(
      join(sdk, "bin/llvm-objdump"),
      ["-d", "--no-show-raw-insn", join(dir, file)],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    )
    assert.match(code, /Disassembly of section CODE/, file)
    assert.doesNotMatch(code, /\batomic\.|<unknown>/, file)
  }
})

for (const [index, target] of WASI_TARGETS.entries()) {
  test(
    target + " completes a Wayland roundtrip with all four static libraries",
    () => exercise(command.roundtrip, guests[index].roundtrip),
    60000,
  )
  test(
    target + " translates shifted keys and composes UTF-8 with static xkbcommon",
    () => exercise(command.keyboard, guests[index].keyboard),
    60000,
  )
  test(
    target + " dispatches all listener arities",
    () => exercise(command.callbacks, guests[index].callbacks),
    60000,
  )
  test(
    target + " allocates a cursor with SIGALRM masked",
    () => exercise(command.cursor, guests[index].theme),
    60000,
  )
  test(
    target + " renders two frames from unchanged weston-simple-shm",
    () => exercise(command.weston, guests[index].shm),
    60000,
  )
}
