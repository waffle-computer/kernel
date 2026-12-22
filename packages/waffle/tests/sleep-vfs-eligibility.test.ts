import { afterEach, expect, test } from "bun:test"
import { deviceEndpointId, DeviceEndpoint, SlotKind } from "../core/slot-kind.js"
import { Errno } from "../vfs/errno.js"
import { UNRESTRICTED_GRANT } from "../vfs/kernel/grant.js"
import { CanonicalOfd, OfdResourceKind } from "../vfs/kernel/ofd.js"
import { dispatchAuthorityFrame } from "../vfs/transport/authority-lane.js"
import { idleLane } from "../vfs/transport/dispatcher-state.js"
import { AuthorityOpcode, VfsOpcode, createLaneView } from "../vfs/transport/lane-layout.js"
import { createKernelEnv, makeLaneSab } from "./helpers/authority-kernel-env.js"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const contextKey = 27
const check = AuthorityOpcode.CHECK_SLEEP_ELIGIBLE
const caller = { contextKey, uid: 0, gid: 0, umask: 0o022 }

async function fixture() {
  const env = await createKernelEnv({
    endpointHolds: {
      holdsEndpoints: () => true,
      ended() {},
      retire: async () => {},
      inherit: async () => undefined,
    },
  })
  cleanups.push(env.dispose)
  const guest = env.attachGuest(caller)
  const view = createLaneView(2, makeLaneSab(1))
  const state = idleLane(view, undefined, (req) => env.spawns.handle(req, view.laneId), 0, 0n)
  const eligible = () =>
    dispatchAuthorityFrame(
      state,
      {
        opcode: check,
        flags: 0,
        arg0: BigInt(contextKey),
        arg1: 0n,
        arg2: 0n,
        frameLen: 0,
        payload: view.payload,
      },
      (res, bytes) => expect([res, bytes]).toEqual([0n, 0]),
    )
  return { env, eligible, guest, fds: env.processTable.requireProcess(contextKey).fds }
}

test("only authority lanes can check admission and TTY slots need actual terminal holds", async () => {
  const { fds, eligible, guest } = await fixture()
  const denied = await guest.client.invokeAsync(check, 0, BigInt(contextKey), 0n, 0n)
  expect(denied.errno).toBe(Errno.EBADF)
  const tty = {
    kind: SlotKind.TTY,
    endpointId: 123,
    secondary: true,
    grant: UNRESTRICTED_GRANT,
    cloexec: false,
  }
  const bare = fds.installEndpoint(tty)
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  fds.close(bare)
  const held = fds.installEndpoint({
    ...tty,
    terminal: { endpointId: tty.endpointId, installer: contextKey },
  })
  const alias = await guest.client.dup(held)
  fds.close(held)
  await eligible()
  expect(fds.describe(alias).relay).toBe(true)
})

test("open socket, pending slot, host stream, pipe, watch and shared producer each bar sleep", async () => {
  const { env, fds, eligible, guest } = await fixture()
  const endpoint = { secondary: false, cloexec: false, grant: UNRESTRICTED_GRANT }
  fds.installEndpoint({
    ...endpoint,
    kind: SlotKind.DEVICE,
    endpointId: deviceEndpointId(DeviceEndpoint.NULL),
  })
  await eligible()
  const reservation = fds.reserveSlot()
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  reservation.release()
  const socket = fds.install(
    new CanonicalOfd({ kind: OfdResourceKind.SOCKET_END, endpointId: 11, datagram: false }),
  )
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  fds.close(socket)
  const stream = fds.installEndpoint({
    ...endpoint,
    kind: SlotKind.DEVICE,
    endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM),
  })
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  fds.close(stream)
  const pipe = fds.installEndpoint({ ...endpoint, kind: SlotKind.PIPE, endpointId: 0 })
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  fds.close(pipe)
  const fd = await guest.client.open("/tracked", { access: "readwrite", create: true })
  const watch = await guest.client.invokeAsync(VfsOpcode.WATCH_OPEN, 0, BigInt(fd), 0n, 0n)
  expect(watch.errno).toBe(0)
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
  await guest.client.invokeAsync(VfsOpcode.WATCH_CLOSE, 0, watch.res, 0n, 0n)
  await eligible()
  env.dispatcher.sharedMappings.bindProducerMemoryForTest(
    contextKey,
    new WebAssembly.Memory({ initial: 1 }),
  )
  await expect(eligible()).rejects.toMatchObject({ errno: Errno.EAGAIN })
})
