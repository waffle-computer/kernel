import { testReservations } from "./fixtures/shared-memory-platform.js"
import { afterEach, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { checkedProcessCwd, ProcessErrno, type SpawnRequest } from "../proc/types.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { noDescriptors as codec } from "./owner-page-helpers.js"
import { createOwnerHarness } from "./owner-harness.js"
import { revokeVfsIdentity as revokeFilesystem } from "../vfs/runtime-bridge.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { noRootRecord } from "./fixtures/unused-process-filesystem.js"
import { SignalClaim } from "../proc/signals.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
function fixture(cwd = "/tmp/spec") {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const supervisor = new ProcessSupervisor({ registry, launch: () => ({ terminate() {} }) })
  cleanups.push(() => supervisor.dispose())
  const options = { cwd }
  const pid = supervisor.createRoot(options)
  return { supervisor, options, pid }
}
function request(cwd: string): SpawnRequest {
  return { executable: "fixture", argv: [], env: { PWD: "/different" }, cwd, job: 0, fds: [] }
}
test("cwd reports the exact UTF-8 root snapshot without reading PWD", () => {
  const f = fixture("/tmp/日本/🧇//./spec")
  f.options.cwd = "/changed"
  expect(f.supervisor.cwd(f.pid)).toBe("/tmp/日本/🧇//./spec")
})
for (const cwd of ["", "relative", "/bad\0path", "/bad\ud800", "/bad\udc00", null])
  test(`invalid process cwd is rejected before root/child admission: ${JSON.stringify(cwd)}`, async () => {
    expect(() => checkedProcessCwd(cwd)).toThrow()
    if (typeof cwd !== "string") return
    const f = fixture()
    expect(() => f.supervisor.createRoot({ cwd })).toThrow()
    expect(() => createWorkerProcessTransport({ cwd })).toThrow()
    const registry = new ExecutableRegistry()
    registry.register("fixture", { module, adapter: "fixture" })
    const owned = ownedSupervisor({ registry, launch: () => ({ terminate() {} }) })
    cleanups.push(() => owned.dispose())
    await expect(owned.publish(request(cwd))).rejects.toMatchObject({ errno: ProcessErrno.INVAL })
    expect(Array.from(owned.supervisor.table.values(), (record) => record.pid)).toEqual([
      owned.root,
    ])
  })
test("root cwd defaults explicitly to /", () => {
  const f = fixture()
  expect(f.supervisor.cwd(f.supervisor.createRoot())).toBe("/")
  expect(createWorkerProcessTransport().cwd).toBe("/")
})
test("shared worker root and spawned child retain their own cwd through broker admission", async () => {
  const f = fixture()
  const transport = createWorkerProcessTransport({ pid: 100, job: 100, cwd: "/root/🧇" })
  const state = workerProcessState(transport)
  f.supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    cwd: transport.cwd,
    observation: transport,
    ...state.signals,
  })
  const descriptors = new DescriptorTable()
  cleanups.push(() => descriptors.dispose())
  const broker = new WorkerProcessBroker({ supervisor: async () => f.supervisor, codec })
  broker.adoptRoot(transport)
  cleanups.push(() => broker.dispose())
  const owner = createOwnerHarness({ broker, root: transport })
  cleanups.push(() => owner.dispose())
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    codec,
    postMessage() {},
    processOwner: owner.channel(transport),
  })
  expect(client.cwd(client.pid)).toBe("/root/🧇")
  expect(() => client.cwd(f.pid)).toThrow(/querying process/)
  const spec = request("/worker/child")
  const pending = publishHostSpawn(client, client.pid, spec)
  // The request is snapshotted before the first await.
  spec.cwd = "/mutated"
  const pid = await pending
  await owner.admitted(pid)
  const notice = owner.payloads.get(pid)!
  expect(notice.transport.cwd).toBe("/worker/child")
  await f.supervisor.start(pid)
  const child = new WorkerProcessClient({
    transport: notice.transport as WorkerProcessTransport,
    descriptors,
    codec,
    postMessage() {},
  })
  expect(child.cwd(pid)).toBe("/worker/child")
  expect(f.supervisor.cwd(pid)).toBe("/worker/child")
  expect(() => child.cwd(client.pid)).toThrow(/querying process/)
  f.supervisor.exit(pid, 0)
  await f.supervisor.waitForExit(client.pid, pid)
  f.supervisor.reap(client.pid, pid)
  const next = await publishHostSpawn(client, client.pid, request("/replacement"))
  await owner.admitted(next)
  const replacementNotice = owner.payloads.get(next)!
  await f.supervisor.start(next)
  expect(replacementNotice.transport.slot).toBe(notice.transport.slot)
  const replacement = new WorkerProcessClient({
    transport: replacementNotice.transport as WorkerProcessTransport,
    descriptors,
    codec,
    postMessage() {},
  })
  expect(replacement.cwd(next)).toBe("/replacement")
  expect(() => child.cwd(pid)).toThrow()
  client.exit({ kind: "exited", code: 0 })
  expect(() => client.cwd(client.pid)).toThrow(/exited/)
  expect(replacement.cwd(next)).toBe("/replacement")
})

test("browser root adoption preserves explicit cwd across lazy activation", async () => {
  const f = fixture()
  const identities = f.supervisor.table.identities
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table: f.supervisor.table,
    registry: new ExecutableRegistry(),
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      connect(): never {
        throw new Error("cwd must not connect to a filesystem")
      },
      revoke: revokeFilesystem,
      reap: revokeFilesystem,
      async quiesce() {},
    },
    launch: () => ({ terminate() {} }),
  })
  cleanups.push(() => broker.dispose())
  const transport = createWorkerProcessTransport({
    identity: identities.buffer,
    pid: identities.pid(),
    job: identities.job(),
    cwd: "/shell/root",
  })
  transport.data = { filesystem: createFilesystemIdentity() }
  await broker.adoptRuntimeRoot(transport, { memory: [] })
  const supervisor = await broker.ready()
  expect(supervisor.cwd(transport.pid)).toBe("/shell/root")
  const nativeRoot = { cwd: "/external/root" }
  const pid = broker.reserveRoot(nativeRoot)
  nativeRoot.cwd = "/changed"
  expect(supervisor.cwd(pid)).toBe("/external/root")
})
