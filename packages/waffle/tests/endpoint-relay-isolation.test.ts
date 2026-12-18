import { expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { descriptorSlotIncarnation } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeDirection } from "../core/slot-kind.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { FORK_TASK, withForkLane } from "./fixtures/continuation-stage.js"
import {
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayControl,
  RelayLaneOp,
  relayLanePreview1,
  type OpenResult,
} from "./fixtures/relay-lane-ops.js"
import {
  B_ROOT,
  LANES_ROOT,
  PIPE_PID,
  tryReadStream,
  TEST_CAP_MS,
  eventually,
  tryReadA,
  withRelayLanes,
  writeText,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

async function relayedWrites({ b, control }: RelayLanes, fd: number) {
  const before = Atomics.load(control, RelayControl.ENDPOINT_IO)
  for (const text of ["a", "b", "c"])
    expect(await b.run(RelayLaneOp.WRITE, fd, { text })).toEqual({ errno: SUCCESS, written: 1 })
  expect(Atomics.load(control, RelayControl.ENDPOINT_IO)).toBe(before + 3)
}

for (const pipeRoot of [B_ROOT, null]) {
  test(
    `a sibling cannot map a pipe from root ${pipeRoot ?? "unknown"}`,
    async () => {
      await withRelayLanes(
        async (lanes) => {
          const { write } = lanes.pipe()
          await relayedWrites(lanes, write)
          expect(lanes.cellRequests).toEqual([])
        },
        { pipeRoot },
      )
    },
    TEST_CAP_MS,
  )
}

test(
  "FIFO requests retain the kernel holder on every transfer",
  async () => {
    await withRelayLanes(
      async (lanes) => {
        expect(lanes.mkfifo("queue")).toBe(SUCCESS)
        const reader = await lanes.b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "queue",
          rights: PIPE_READ_RIGHTS,
          fdflags: FDFLAG_NONBLOCK,
        })
        expect(reader.errno).toBe(SUCCESS)
        const writer = await lanes.b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "queue",
          rights: PIPE_WRITE_RIGHTS,
          fdflags: FDFLAG_NONBLOCK,
        })
        expect(writer.errno).toBe(SUCCESS)
        await relayedWrites(lanes, writer.fd)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "SCM_RIGHTS retains the holder across installer exit and relays every received write",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity } = lanes
      const bridge = sharedFs.socketKernelBridge()
      const staged = await sharedFs.attachSpawned(identity, {
        contextKey: sharedFs.createIdentity().contextKey,
        cloned: false,
        task: FORK_TASK,
        parentContextKey: identity.contextKey,
        parentCaller: identity.caller,
        rootPid: LANES_ROOT,
      })
      staged.publish()
      const client = sharedFs.connect(staged.identity)
      const sender = createKernelLane({ client, dispose() {} }, relayLanePreview1())
      const { write, controller } = lanes.pipe({ pid: FORK_TASK.taskPid }, sender)
      const reader = controller.retain(PIPE_PID, PipeDirection.READ)
      const token = crypto.randomUUID()
      try {
        const source = await bridge.getProcessContext(client.contextKey)
        const slotIncarnation = descriptorSlotIncarnation(sender.wasi.descriptors.get(write)!)!
        await bridge.retainTransferFds({
          token,
          source: { context: source, slots: [{ fd: write, slotIncarnation }] },
        })
        sender.dispose()
        await sharedFs.reapProcess(staged.identity)
        controller.revoke(FORK_TASK.taskPid)
        const context = await bridge.getProcessContext(identity.contextKey)
        const received = await bridge.installReceivedFds({
          token,
          transaction: crypto.randomUUID(),
          capacity: 1,
          cloexec: false,
          context,
        })
        const pipe = new SharedPipe(controller.sharedHandle())
        expect(pipe.holderPresent(KERNEL_FIFO_HOLDER_PID, PipeDirection.WRITE)).toBe(true)
        await relayedWrites(lanes, received.slots[0]!.fd)
        await eventually(() => tryReadStream(reader), "abc")
      } finally {
        await bridge.releaseTransferFds(token)
        reader.close()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "discarding staged pipe maps before bootstrap releases every hold and mapping",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity, a, unmapped } = lanes
      const { read, write } = lanes.pipe()
      await withForkLane(sharedFs, identity, async (kernel, request) => {
        await kernel.stageContext({ ...request, sourceFds: [write] })
        const staged = await sharedFs.attachSpawned(identity, {
          ...request,
          contextKey: request.childContextKey,
          parentCaller: identity.caller,
          cloned: true,
          rootPid: LANES_ROOT,
        })
        expect(sharedFs.kernelPipeCount).toBe(1)
        await staged.rollback()
      })
      await eventually(() => sharedFs.kernelPipeCount, 0)
      const exec = await sharedFs.reserveSuccessor(identity, { fds: [write] })
      await exec.populate()
      expect(sharedFs.kernelPipeCount).toBe(1)
      await exec.rollback()
      await eventually(() => sharedFs.kernelPipeCount, 0)
      expect(unmapped).toEqual(lanes.mapped)
      expect(writeText(a, write, "x")).toBe(SUCCESS)
      expect(tryReadA(a, read)).toBe("x")
      expect(a.call("fd_close", write)).toBe(SUCCESS)
      await eventually(() => tryReadA(a, read), 0)
      expect(lanes.faults).toEqual([])
    })
  },
  TEST_CAP_MS,
)
