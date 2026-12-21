import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../../core/rights.js"
import { EPOLL_EVENT_DATA_OFFSET, EpollCtlOp } from "../../core/wasi/event-fd-constants.js"
import { Int32ArrayConstructor, atomicsStore } from "../../proc/intrinsics/core.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import type { VfsGuestClient } from "./guest-client.js"
import type { TerminalReply } from "./guest-client-encoding.js"
import {
  eventNotifyCapacity,
  EVENT_NOTIFY_SLOT_UNASSIGNED,
  VfsOpcode,
  WORD_WATCH_KICK_ARMED,
} from "./lane-layout.js"

const EMPTY = new Uint8Array(0)
const TIMER_SETTIME_BYTES = 32

/** Per-lane event-notify slot view, watch-kick arming, and monotonic wait-token allocation. */
export class GuestEventNotify {
  private readonly capacity: number
  private slot: number
  private cachedWord: Int32Array | undefined
  private nextToken = 1

  constructor(
    private readonly sab: SharedArrayBuffer | undefined,
    initialSlot: number | undefined,
  ) {
    this.capacity = sab === undefined ? 0 : eventNotifyCapacity(sab)
    this.slot = initialSlot ?? EVENT_NOTIFY_SLOT_UNASSIGNED
  }

  word(querySlot: () => number): Int32Array | undefined {
    if (this.cachedWord) return this.cachedWord
    if (!this.sab || this.capacity === 0) return undefined
    if (this.slot === EVENT_NOTIFY_SLOT_UNASSIGNED) {
      const assigned = querySlot()
      if (assigned >= 0 && assigned < this.capacity) this.slot = assigned
    }
    if (this.slot < 0 || this.slot >= this.capacity) return undefined
    this.cachedWord = new Int32ArrayConstructor(
      this.sab,
      this.slot * Int32Array.BYTES_PER_ELEMENT,
      1,
    )
    return this.cachedWord
  }

  armWatchKick(ctrl: Int32Array): void {
    atomicsStore(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED)
  }

  nextWaitToken(): number {
    const token = this.nextToken
    this.nextToken = token >= 0x7fff_ffff ? 1 : token + 1
    return token
  }
}

function withSingleRight(
  client: VfsGuestClient,
  fd: number,
  right: bigint,
  run: () => TerminalReply,
): TerminalReply {
  if (client.holdsDescriptor(fd)) return run()
  return client.withGrantRights([{ fd, right, anyOf: false }], run)
}

export function guestEventfdCreateSync(
  client: VfsGuestClient,
  initval: number,
  flags: number,
): TerminalReply {
  return client.invokeSync(
    VfsOpcode.EVENTFD_CREATE,
    flags >>> 0,
    BigInt(initval >>> 0),
    0n,
    0n,
    EMPTY,
  )
}

export interface WatchedEventTarget {
  readonly fd: number
  readonly expectedIncarnation: number
  readonly watchToken: number
}

function watchedArgs(t: WatchedEventTarget): readonly [bigint, bigint, bigint] {
  return [BigInt(t.fd), BigInt(t.expectedIncarnation >>> 0), BigInt(t.watchToken >>> 0)]
}

export function guestEventfdReadSync(client: VfsGuestClient, t: WatchedEventTarget): TerminalReply {
  const [a0, a1, a2] = watchedArgs(t)
  return withSingleRight(client, t.fd, RIGHT_FD_READ, () =>
    client.invokeSync(VfsOpcode.EVENTFD_READ, 0, a0, a1, a2, EMPTY),
  )
}

export function guestEventfdWriteSync(
  client: VfsGuestClient,
  fd: number,
  value: bigint,
  expectedIncarnation: number,
  watchToken: number,
): TerminalReply {
  const packed = (BigInt(expectedIncarnation >>> 0) << 32n) | BigInt(watchToken >>> 0)
  return withSingleRight(client, fd, RIGHT_FD_WRITE, () =>
    client.invokeSync(VfsOpcode.EVENTFD_WRITE, 0, BigInt(fd), value, packed, EMPTY),
  )
}

export function guestTimerfdCreateSync(
  client: VfsGuestClient,
  clockId: number,
  flags: number,
): TerminalReply {
  return client.invokeSync(
    VfsOpcode.TIMERFD_CREATE,
    flags >>> 0,
    BigInt(clockId | 0),
    0n,
    0n,
    EMPTY,
  )
}

export function guestTimerfdSettimeSync(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation: number,
  flags: number,
  intervalSec: bigint,
  intervalNsec: number,
  valueSec: bigint,
  valueNsec: number,
): TerminalReply {
  const payload = new Uint8Array(TIMER_SETTIME_BYTES)
  const dv = new DataView(payload.buffer)
  dv.setBigInt64(0, intervalSec, true)
  dv.setBigInt64(8, BigInt(intervalNsec), true)
  dv.setBigInt64(16, valueSec, true)
  dv.setBigInt64(24, BigInt(valueNsec), true)
  return withSingleRight(client, fd, RIGHT_FD_FDSTAT_SET_FLAGS, () =>
    client.invokeSync(
      VfsOpcode.TIMERFD_SETTIME,
      flags >>> 0,
      BigInt(fd),
      BigInt(expectedIncarnation >>> 0),
      0n,
      payload,
    ),
  )
}

export function guestTimerfdGettimeSync(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation: number,
): TerminalReply {
  return withSingleRight(client, fd, RIGHT_FD_READ, () =>
    client.invokeSync(
      VfsOpcode.TIMERFD_GETTIME,
      0,
      BigInt(fd),
      BigInt(expectedIncarnation >>> 0),
      0n,
      EMPTY,
    ),
  )
}

export function guestTimerfdReadSync(client: VfsGuestClient, t: WatchedEventTarget): TerminalReply {
  const [a0, a1, a2] = watchedArgs(t)
  return withSingleRight(client, t.fd, RIGHT_FD_READ, () =>
    client.invokeSync(VfsOpcode.TIMERFD_READ, 0, a0, a1, a2, EMPTY),
  )
}

export function guestSignalfdOpenSync(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation: number,
  mask: bigint,
  flags: number,
): TerminalReply {
  const run = () =>
    client.invokeSync(
      VfsOpcode.SIGNALFD_OPEN,
      flags >>> 0,
      BigInt(fd),
      mask,
      BigInt(expectedIncarnation >>> 0),
      EMPTY,
    )
  if (fd < 0) return run()
  return withSingleRight(client, fd, RIGHT_FD_FDSTAT_SET_FLAGS, run)
}

export function guestSignalfdInfoSync(
  client: VfsGuestClient,
  t: WatchedEventTarget,
): TerminalReply {
  const [a0, a1, a2] = watchedArgs(t)
  return withSingleRight(client, t.fd, RIGHT_FD_READ, () =>
    client.invokeSync(VfsOpcode.SIGNALFD_INFO, 0, a0, a1, a2, EMPTY),
  )
}

export function guestEventFdPollSync(
  client: VfsGuestClient,
  t: WatchedEventTarget,
  callerFlags = 0,
): TerminalReply {
  const [a0, a1, a2] = watchedArgs(t)
  return withSingleRight(client, t.fd, RIGHT_POLL_FD_READWRITE, () =>
    client.invokeSync(VfsOpcode.EVENT_FD_POLL, callerFlags >>> 0, a0, a1, a2, EMPTY),
  )
}

export function guestEventFdUnwatchSync(client: VfsGuestClient, watchToken: number): TerminalReply {
  return client.invokeSync(VfsOpcode.EVENT_FD_UNWATCH, 0, BigInt(watchToken >>> 0), 0n, 0n, EMPTY)
}

export function guestEpollCreateSync(client: VfsGuestClient, flags: number): TerminalReply {
  return client.invokeSync(VfsOpcode.EPOLL_CREATE, flags >>> 0, 0n, 0n, 0n, EMPTY)
}

export function guestEpollCtlSync(
  client: VfsGuestClient,
  epfd: number,
  epIncarnation: number,
  op: number,
  targetFd: number,
  targetIncarnation: number,
  events: number,
  data: bigint,
): TerminalReply {
  const arg0 = (BigInt(epIncarnation >>> 0) << 32n) | BigInt(epfd >>> 0)
  const arg1 = (BigInt(targetIncarnation >>> 0) << 32n) | BigInt(targetFd >>> 0)
  const arg2 = BigInt(events >>> 0)
  const payload = op === EpollCtlOp.DEL ? EMPTY : new Uint8Array(EPOLL_EVENT_DATA_OFFSET)
  if (payload.byteLength === EPOLL_EVENT_DATA_OFFSET) {
    new DataView(payload.buffer).setBigUint64(0, BigInt.asUintN(64, data), true)
  }
  const targetRight = op === EpollCtlOp.ADD || op === EpollCtlOp.MOD ? RIGHT_POLL_FD_READWRITE : 0n
  const reqs =
    epfd === targetFd
      ? [{ fd: epfd, right: targetRight, anyOf: false }]
      : [
          { fd: epfd, right: 0n, anyOf: false },
          { fd: targetFd, right: targetRight, anyOf: false },
        ]
  return client.withGrantRights(reqs, () =>
    client.invokeSync(VfsOpcode.EPOLL_CTL, op | 0, arg0, arg1, arg2, payload),
  )
}

export function guestEpollWaitPollSync(
  client: VfsGuestClient,
  epfd: number,
  epIncarnation: number,
  maxevents: number,
  watchToken: number,
  callerFlags: number,
): TerminalReply {
  const arg1 = (BigInt(maxevents >>> 0) << 32n) | BigInt(epIncarnation >>> 0)
  return withSingleRight(client, epfd, RIGHT_POLL_FD_READWRITE, () =>
    client.invokeSync(
      VfsOpcode.EPOLL_WAIT_POLL,
      callerFlags >>> 0,
      BigInt(epfd >>> 0),
      arg1,
      BigInt(watchToken >>> 0),
      EMPTY,
    ),
  )
}

export function guestEpollNotifySignalSync(client: VfsGuestClient, signo: number): TerminalReply {
  return client.invokeSync(VfsOpcode.EPOLL_NOTIFY_SIGNAL, 0, BigInt(signo | 0), 0n, 0n, EMPTY)
}
