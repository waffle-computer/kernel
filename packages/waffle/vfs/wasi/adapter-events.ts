import { EBADF } from "../../core/control/errno.js"
import { rethrowStackExhaustion } from "../../core/control/stack-exhaustion.js"
import type {
  DescriptorControl,
  EpollWaitPollResult,
  EventFdCreated,
  EventFdFileSystem,
  EventFdPollResult,
  EventFdValueResult,
  FileHandle,
  SignalfdInfoResult,
  TimerfdSpecResult,
} from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { DescriptorSlotChanged } from "../../core/relay/endpoint.js"
import { atomicsStore } from "../../proc/intrinsics/core.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import { Errno, isVfsErrnoError } from "../errno.js"
import type { SlotDescription } from "../kernel/ofd.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import {
  guestEpollCreateSync,
  guestEpollCtlSync,
  guestEpollNotifySignalSync,
  guestEpollWaitPollSync,
  guestEventFdPollSync,
  guestEventFdUnwatchSync,
  guestEventfdCreateSync,
  guestEventfdReadSync,
  guestEventfdWriteSync,
  guestSignalfdInfoSync,
  guestSignalfdOpenSync,
  guestTimerfdCreateSync,
  guestTimerfdGettimeSync,
  guestTimerfdReadSync,
  guestTimerfdSettimeSync,
} from "../transport/guest-client-events.js"
import { WORD_WATCH_KICK_ARMED } from "../transport/lane-layout.js"
import { decodeSlotDescription, decodeSlotReply } from "../transport/slot-description.js"
import { posixToWasiErrno } from "./errno-map.js"

const TIMER_SPEC_BYTES = 32
const SIGNALFD_META_BYTES = 16

export interface EventAdapterHost {
  inspectOpen(
    handle: FileHandle,
  ): { readonly fd: number; readonly slotIncarnation?: number } | undefined
  registerOpen(
    fd: number,
    kind: typeof NodeKinds.FIFO,
    links: number,
    incarnation: number,
    description: SlotDescription,
  ): FileHandle
  readonly descriptorControl: DescriptorControl
}

function mapErrno(err: unknown): number {
  if (isVfsErrnoError(err)) return posixToWasiErrno(err.errno)
  throw err
}

function decodeItimerspecReply(payload: Uint8Array): TimerfdSpecResult {
  const dv = new DataView(payload.buffer, payload.byteOffset, TIMER_SPEC_BYTES)
  return {
    errno: 0,
    intervalSec: dv.getBigInt64(0, true),
    intervalNsec: Number(dv.getBigInt64(8, true)),
    valueSec: dv.getBigInt64(16, true),
    valueNsec: Number(dv.getBigInt64(24, true)),
  }
}

function decodeSignalfdMeta(payload: Uint8Array): {
  readonly ofdId: bigint
  readonly mask: bigint
} {
  const dv = new DataView(payload.buffer, payload.byteOffset, SIGNALFD_META_BYTES)
  return {
    ofdId: dv.getBigUint64(0, true),
    mask: dv.getBigUint64(8, true),
  }
}

function createdFromDescription(
  host: EventAdapterHost,
  fd: number,
  description: SlotDescription,
): EventFdCreated {
  const handle = host.registerOpen(fd, NodeKinds.FIFO, 1, description.slotIncarnation, description)
  const binding = host.descriptorControl.inspectHandle(handle)!
  return { handle, fd, binding }
}

export function createVfsEventAdapter(
  client: VfsGuestClient,
  host: EventAdapterHost,
): EventFdFileSystem {
  const blockingTargets = new Map<
    FileHandle,
    { readonly fd: number; readonly slotIncarnation?: number }
  >()
  const resolveOpen = (handle: FileHandle) =>
    blockingTargets.get(handle) ?? host.inspectOpen(handle)
  /**
   * The WASI errno of a refused request on `fd`. A call that named `fd` in its grant scope starts
   * again on the replacement; the others get `ESTALE` and look the descriptor up themselves.
   */
  const refusal = (fd: number, errno: number): number => {
    if (errno === Errno.ESTALE && client.holdsDescriptor(fd)) throw new DescriptorSlotChanged()
    return posixToWasiErrno(errno)
  }

  return {
    eventNotifyWord: () =>
      client.eventNotify.word(() => {
        const reply = guestEventFdUnwatchSync(client, 0)
        return reply.errno === 0 ? Number(reply.res) : -1
      }),

    armWatchKick: () => {
      client.eventNotify.armWatchKick(client.view.ctrl)
      return () => {
        atomicsStore(client.view.ctrl, WORD_WATCH_KICK_ARMED, KickFlag.DISARMED)
      }
    },

    nextWaitToken: () => client.eventNotify.nextWaitToken(),

    eventfdCreate: (initval, flags): EventFdCreated | number => {
      try {
        const reply = guestEventfdCreateSync(client, initval, flags)
        if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
        const fd = Number(reply.res)
        return createdFromDescription(host, fd, decodeSlotReply(fd, reply))
      } catch (err) {
        return mapErrno(err)
      }
    },

    eventfdRead: (handle, watchToken): EventFdValueResult => {
      const info = resolveOpen(handle)
      if (!info) return { errno: EBADF, value: 0n }
      try {
        const reply = guestEventfdReadSync(client, {
          fd: info.fd,
          expectedIncarnation: info.slotIncarnation ?? 0,
          watchToken,
        })
        if (reply.errno !== 0) return { errno: refusal(info.fd, reply.errno), value: 0n }
        return { errno: 0, value: BigInt.asUintN(64, reply.res) }
      } catch (err) {
        return { errno: mapErrno(err), value: 0n }
      }
    },

    eventfdWrite: (handle, value, watchToken): number => {
      const info = resolveOpen(handle)
      if (!info) return EBADF
      try {
        const reply = guestEventfdWriteSync(
          client,
          info.fd,
          value,
          info.slotIncarnation ?? 0,
          watchToken,
        )
        return reply.errno === 0 ? 0 : refusal(info.fd, reply.errno)
      } catch (err) {
        return mapErrno(err)
      }
    },

    timerfdCreate: (clockId, flags): EventFdCreated | number => {
      try {
        const reply = guestTimerfdCreateSync(client, clockId, flags)
        if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
        const fd = Number(reply.res)
        return createdFromDescription(host, fd, decodeSlotReply(fd, reply))
      } catch (err) {
        return mapErrno(err)
      }
    },

    timerfdSettime: (
      handle,
      flags,
      intervalSec,
      intervalNsec,
      valueSec,
      valueNsec,
    ): TimerfdSpecResult => {
      const info = resolveOpen(handle)
      if (!info) {
        return { errno: EBADF, intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 }
      }
      try {
        const reply = guestTimerfdSettimeSync(
          client,
          info.fd,
          info.slotIncarnation ?? 0,
          flags,
          intervalSec,
          intervalNsec,
          valueSec,
          valueNsec,
        )
        if (reply.errno !== 0) {
          return {
            errno: posixToWasiErrno(reply.errno),
            intervalSec: 0n,
            intervalNsec: 0,
            valueSec: 0n,
            valueNsec: 0,
          }
        }
        return decodeItimerspecReply(reply.payload)
      } catch (err) {
        return {
          errno: mapErrno(err),
          intervalSec: 0n,
          intervalNsec: 0,
          valueSec: 0n,
          valueNsec: 0,
        }
      }
    },

    timerfdGettime: (handle): TimerfdSpecResult => {
      const info = resolveOpen(handle)
      if (!info) {
        return { errno: EBADF, intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 }
      }
      try {
        const reply = guestTimerfdGettimeSync(client, info.fd, info.slotIncarnation ?? 0)
        if (reply.errno !== 0) {
          return {
            errno: posixToWasiErrno(reply.errno),
            intervalSec: 0n,
            intervalNsec: 0,
            valueSec: 0n,
            valueNsec: 0,
          }
        }
        return decodeItimerspecReply(reply.payload)
      } catch (err) {
        return {
          errno: mapErrno(err),
          intervalSec: 0n,
          intervalNsec: 0,
          valueSec: 0n,
          valueNsec: 0,
        }
      }
    },

    timerfdRead: (handle, watchToken): EventFdValueResult => {
      const info = resolveOpen(handle)
      if (!info) return { errno: EBADF, value: 0n }
      try {
        const reply = guestTimerfdReadSync(client, {
          fd: info.fd,
          expectedIncarnation: info.slotIncarnation ?? 0,
          watchToken,
        })
        if (reply.errno !== 0) return { errno: refusal(info.fd, reply.errno), value: 0n }
        return { errno: 0, value: BigInt.asUintN(64, reply.res) }
      } catch (err) {
        return { errno: mapErrno(err), value: 0n }
      }
    },

    signalfdOpen: (handle, mask, flags) => {
      const info = handle === undefined ? undefined : resolveOpen(handle)
      if (handle !== undefined && !info) return EBADF
      try {
        const reply = guestSignalfdOpenSync(
          client,
          info ? info.fd : -1,
          info?.slotIncarnation ?? 0,
          mask,
          flags,
        )
        if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
        const meta = decodeSignalfdMeta(reply.payload)
        if (handle !== undefined) return meta
        const fd = Number(reply.res)
        const description = decodeSlotDescription(fd, reply.payload.subarray(SIGNALFD_META_BYTES))
        const created = createdFromDescription(host, fd, description)
        return { ...created, ...meta }
      } catch (err) {
        return mapErrno(err)
      }
    },

    signalfdInfo: (handle, watchToken): SignalfdInfoResult => {
      const info = resolveOpen(handle)
      if (!info) return { errno: EBADF, ofdId: 0n, mask: 0n }
      try {
        const reply = guestSignalfdInfoSync(client, {
          fd: info.fd,
          expectedIncarnation: info.slotIncarnation ?? 0,
          watchToken,
        })
        if (reply.errno !== 0) return { errno: refusal(info.fd, reply.errno), ofdId: 0n, mask: 0n }
        const meta = decodeSignalfdMeta(reply.payload)
        return {
          errno: 0,
          ofdId: meta.ofdId,
          mask: meta.mask,
          maskEpoch: Number(BigInt.asUintN(32, reply.res)),
        }
      } catch (err) {
        return { errno: mapErrno(err), ofdId: 0n, mask: 0n }
      }
    },

    eventFdPoll: (handle, watchToken, callerFlags = 0): EventFdPollResult => {
      const info = resolveOpen(handle)
      if (!info) return { errno: EBADF, events: 0 }
      try {
        const reply = guestEventFdPollSync(
          client,
          {
            fd: info.fd,
            expectedIncarnation: info.slotIncarnation ?? 0,
            watchToken,
          },
          callerFlags,
        )
        if (reply.errno !== 0) return { errno: refusal(info.fd, reply.errno), events: 0 }
        if (reply.payload.byteLength >= SIGNALFD_META_BYTES) {
          const meta = decodeSignalfdMeta(reply.payload)
          return {
            errno: 0,
            events: 0,
            ofdId: meta.ofdId,
            mask: meta.mask,
            maskEpoch: Number(BigInt.asUintN(32, reply.res)),
          }
        }
        return { errno: 0, events: Number(reply.res) }
      } catch (err) {
        return { errno: mapErrno(err), events: 0 }
      }
    },

    eventFdUnwatch: (watchToken): void => {
      try {
        guestEventFdUnwatchSync(client, watchToken)
      } catch (error) {
        rethrowStackExhaustion(error)
        // Best-effort cleanup if the lane detached or owner was lost.
      }
    },

    epollCreate: (flags): EventFdCreated | number => {
      try {
        const reply = guestEpollCreateSync(client, flags)
        if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
        const fd = Number(reply.res)
        return createdFromDescription(host, fd, decodeSlotReply(fd, reply))
      } catch (err) {
        return mapErrno(err)
      }
    },

    epollCtl: (epfd, epIncarnation, op, targetFd, targetIncarnation, events, data): number => {
      try {
        const reply = guestEpollCtlSync(
          client,
          epfd,
          epIncarnation,
          op,
          targetFd,
          targetIncarnation,
          events,
          data,
        )
        return reply.errno === 0 ? 0 : posixToWasiErrno(reply.errno)
      } catch (err) {
        return mapErrno(err)
      }
    },

    epollWaitPoll: (
      epfd,
      epIncarnation,
      maxevents,
      watchToken,
      callerFlags,
    ): EpollWaitPollResult => {
      try {
        const reply = guestEpollWaitPollSync(
          client,
          epfd,
          epIncarnation,
          maxevents,
          watchToken,
          callerFlags,
        )
        if (reply.errno !== 0) {
          return { errno: posixToWasiErrno(reply.errno), count: 0, payload: new Uint8Array(0) }
        }
        return { errno: 0, count: Number(reply.res), payload: reply.payload }
      } catch (err) {
        return { errno: mapErrno(err), count: 0, payload: new Uint8Array(0) }
      }
    },

    epollNotifySignal: (signo): void => {
      try {
        guestEpollNotifySignalSync(client, signo)
      } catch (error) {
        rethrowStackExhaustion(error)
        // Best-effort notification if lane detached or owner lost.
      }
    },

    withBlockingOp: <T>(handle: FileHandle, right: bigint, run: () => T): T => {
      const info = resolveOpen(handle)
      if (!info) return run()
      const prev = blockingTargets.get(handle)
      blockingTargets.set(handle, info)
      try {
        if (client.holdsDescriptor(info.fd)) return run()
        return host.descriptorControl.withGrantRights([{ handle, right }], run)
      } finally {
        if (prev === undefined) blockingTargets.delete(handle)
        else blockingTargets.set(handle, prev)
      }
    },
  }
}
