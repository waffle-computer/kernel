import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BroadcastChannel } from "node:worker_threads"
import { Errno, type Runtime } from "@waffle-os/runtime"
import {
  anonymousPipeOutput,
  HostCwd,
  hostProbeChannel,
  type HostCwdCase,
  type NodeHostLibcFixture,
} from "./cases.js"

const cwd = "/work"
const decoder = new TextDecoder()

/** The preload in the filesystem thread answers after the runtime's readiness barrier. */
async function driverLoaded(): Promise<boolean> {
  const channel = new BroadcastChannel(hostProbeChannel)
  try {
    const answer = Promise.withResolvers<boolean>()
    const timeout = setTimeout(() => answer.reject(new Error("No filesystem thread reply")), 30_000)
    channel.onmessage = (event) => answer.resolve(event.data as boolean)
    channel.postMessage(null)
    return await answer.promise.finally(() => clearTimeout(timeout))
  } finally {
    channel.close()
  }
}

async function withDirectory(
  runtime: Runtime,
  run: (dir: string) => Promise<void>,
  observe = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "host-mount-"))
  try {
    await runtime.filesystem.ready()
    if (observe) assert.equal(await driverLoaded(), false)
    const spec = { at: cwd, type: "host", hostPath: dir } as const
    if (process.platform !== "linux") {
      await assert.rejects(runtime.mounts.mount(spec), { errno: Errno.ENOTSUP })
      return
    }
    const mount = await runtime.mounts.mount(spec)
    if (observe) assert.equal(await driverLoaded(), true)
    assert.equal(mount.type, spec.type)
    assert.ok(!JSON.stringify(runtime.mounts.list()).includes(dir))
    await run(dir)
    await runtime.filesystem.drain()
    await runtime.mounts.unmount(mount.id)
    assert.ok(!runtime.mounts.list().some((entry) => entry.id === mount.id))
  } finally {
    try {
      await runtime.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

/** Require a second commit after delivery on the same watch, then let normal unmount prove release. */
async function watchHostWrites(runtime: Runtime, dir: string): Promise<void> {
  const fs = runtime.filesystem
  const changed = Promise.withResolvers<bigint>()
  const renamed = Promise.withResolvers<bigint>()
  const failure = Promise.withResolvers<Error>()
  const delivered = async (pending: Promise<bigint>) => {
    const result = await Promise.race([pending, failure.promise])
    if (result instanceof Error) throw result
    return result
  }
  const watch = fs.watch(cwd, {
    onBatch(batch) {
      if (batch.kind !== "events") return failure.resolve(new Error(`Unexpected ${batch.kind}`))
      for (const event of batch.events) {
        if (event.type === "change" && event.name === "visible") changed.resolve(event.id)
        if (event.type === "rename" && event.name === "moved") renamed.resolve(event.id)
      }
    },
    onError: failure.resolve,
    onClose: () => failure.resolve(new Error("Watch closed before delivery")),
  })
  const timeout = setTimeout(() => failure.resolve(new Error("Host watch did not deliver")), 20_000)
  try {
    // The watch request enters the worker before this drain on the same connection.
    await fs.drain()
    await fs.writeFile(cwd + "/visible", "from the kernel")
    const first = await delivered(changed.promise)
    assert.equal(await readFile(join(dir, "visible"), "utf8"), "from the kernel")
    await fs.move(cwd + "/visible", cwd + "/moved")
    assert.ok((await delivered(renamed.promise)) > first)
    assert.equal(await readFile(join(dir, "moved"), "utf8"), "from the kernel")
  } finally {
    clearTimeout(timeout)
    watch.close()
    await watch.closed
  }
}

export async function hostMount(runtime: Runtime, program: Uint8Array): Promise<string[]> {
  await withDirectory(
    runtime,
    async (dir) => {
      await writeFile(join(dir, "raw"), program, { mode: 0o755 })
      assert.deepEqual(await runtime.filesystem.readFile(cwd + "/raw"), program)
      await watchHostWrites(runtime, dir)
      const result = await runtime.run(cwd + "/raw", [], { cwd })
      assert.equal(result.exit?.code, 130)
      assert.equal(result.stderr.bytes.length, 0)
    },
    true,
  )
  return []
}

export function hostFixtureName(id: HostCwdCase) {
  if (id === HostCwd.Wiring) return "libc-posix-wiring"
  if (id === HostCwd.Descriptors) return "libc-descriptor-io"
  return "libc-pipe-fstat"
}

function expectedOutput(id: HostCwdCase, fixture: NodeHostLibcFixture) {
  if (id === HostCwd.Pipe) return anonymousPipeOutput(fixture.expected)
  // Host directory policy. Native Linux permits mkfifo here.
  if (id === HostCwd.Fifo) return "host mkfifo EPERM\n"
  return fixture.expected
}

async function checkHostFile(id: HostCwdCase, dir: string) {
  if (id === HostCwd.Fifo) {
    assert.deepEqual(await readdir(dir), ["opened-relative"])
    return
  }
  if (id === HostCwd.Pipe) {
    assert.equal(await readFile(join(dir, "opened-relative"), "utf8"), "child")
    return
  }
  if (id === HostCwd.Wiring) {
    assert.equal(await readFile(join(dir, "posix-wiring.d/tree/a/one"), "utf8"), "one\n")
    return
  }
  assert.equal(await readFile(join(dir, "dir/file"), "utf8"), "nested")
}

export async function runHostFixture(
  runtime: Runtime,
  fixture: NodeHostLibcFixture,
  id: HostCwdCase,
  deadlineMs: number,
): Promise<string[]> {
  await withDirectory(runtime, async (dir) => {
    const args = id === HostCwd.Pipe || id === HostCwd.Fifo ? [id] : []
    const result = await runtime.run("/" + fixture.name, args, { cwd, deadlineMs })
    assert.equal(result.exit?.code, 0)
    assert.equal(decoder.decode(result.stderr.bytes), "")
    assert.equal(decoder.decode(result.stdout.bytes), expectedOutput(id, fixture))
    await checkHostFile(id, dir)
  })
  return []
}
