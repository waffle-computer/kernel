import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  attachWakeLane,
  detachSleepContext,
  type DormantFilesystemIdentity,
} from "../browser/shared-fs-sleep.js"
import { ESRCH } from "../core/control/errno.js"
import { Errno } from "../vfs/errno.js"
import { isVfsIdentityRevoked, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"

/** Two lanes this far apart once shared one entry in a table of ended programs. */
const FORMER_OWNER_SLOTS = 4_095

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function filesystem(): Promise<SharedFilesystem> {
  const fs = new SharedFilesystem({ storage: "memory" })
  cleanups.push(() => fs.dispose())
  await fs.ready()
  return fs
}

/** Start a program whose lane and context the kernel has attached. */
async function started(fs: SharedFilesystem): Promise<VfsIdentity> {
  const identity = fs.createPrivateIdentity()
  fs.connect(identity).port.close()
  await fs.drain()
  return identity
}

/** Make the next lane the one that once shared an entry with `identity`. */
function meetNext(identity: VfsIdentity): void {
  const lanes = new Int32Array(identity.allocator)
  Atomics.store(lanes, IdentityCounter.NEXT_LANE_ID, identity.laneId + FORMER_OWNER_SLOTS)
}

function ownRevocation(identity: VfsIdentity): SharedArrayBuffer {
  return identity.revocations.at(-1)!
}

/** How a wake was refused. Bun's `rejects` never sees the reply of a real kernel Worker. */
function refusal(dormant: DormantFilesystemIdentity, wakeEpoch: number): Promise<unknown> {
  return attachWakeLane(dormant, wakeEpoch).then(
    () => undefined,
    (error: unknown) => error,
  )
}

test("sleep ends only the program's old lane, and a woken program has a lane and revocation of its own", async () => {
  const fs = await filesystem()
  const neighbour = await started(fs)
  meetNext(neighbour)
  const before = await started(fs)
  expect(before.laneId).toBe(neighbour.laneId + FORMER_OWNER_SLOTS)

  const dormant = await detachSleepContext(before, true)
  expect(isVfsIdentityRevoked(before)).toBe(true)
  expect(isVfsIdentityRevoked(neighbour)).toBe(false)

  meetNext(before)
  const { identity: woken } = await attachWakeLane(dormant, 1)
  expect(woken.contextKey).toBe(before.contextKey)
  expect(woken.laneId).toBe(before.laneId + FORMER_OWNER_SLOTS)
  expect(ownRevocation(woken)).not.toBe(ownRevocation(before))
  expect(isVfsIdentityRevoked(woken)).toBe(false)
  expect(isVfsIdentityRevoked(before)).toBe(true)

  // A late end of the old image, and a later program's end, both leave the woken one alone.
  fs.revoke(before)
  meetNext(woken)
  const later = await started(fs)
  await fs.reapProcess(later)
  fs.releaseLanes(later)
  expect(isVfsIdentityRevoked(later)).toBe(true)
  expect(isVfsIdentityRevoked(woken)).toBe(false)
  const connection = fs.connect(woken)
  const guest = new VfsGuestClient({ ...connection, doorbellPort: connection.port })
  try {
    const fd = await guest.open("/tmp/awake", { access: "readwrite", create: true })
    await guest.writev(fd, [new Uint8Array([1, 2, 3])])
    expect((await guest.readFile("/tmp/awake")).bytes).toEqual(new Uint8Array([1, 2, 3]))
  } finally {
    guest.close()
  }

  // Ending the woken program ends it, and nothing else.
  fs.revoke(woken)
  expect(isVfsIdentityRevoked(woken)).toBe(true)
  expect(isVfsIdentityRevoked(neighbour)).toBe(false)
})

test("a program that ended while asleep cannot wake", async () => {
  const fs = await filesystem()
  const program = await started(fs)
  const dormant = await detachSleepContext(program, true)
  await fs.exitSpawned(program.contextKey)
  for (const wakeEpoch of [1, 2]) {
    expect(await refusal(dormant, wakeEpoch)).toMatchObject({ errno: ESRCH })
  }
  expect(isVfsIdentityRevoked(program)).toBe(true)
  expect(fs.hasPrimaryLanes).toBe(false)
})

test("a program whose filesystem was revoked while it slept cannot wake", async () => {
  const fs = await filesystem()
  const program = await started(fs)
  const dormant = await detachSleepContext(program, true)
  await fs.dispose()
  for (const wakeEpoch of [1, 2]) {
    expect(await refusal(dormant, wakeEpoch)).toMatchObject({ errno: Errno.ECANCELED })
  }
  expect(fs.hasPrimaryLanes).toBe(false)
})
