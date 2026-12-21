import { EBUSY, EIO } from "../../core/control/errno.js"
import { ProcessError, Signal } from "../types.js"
import type { TtyDiscipline } from "./discipline.js"
import { TtyRole, type TtyTableWriter } from "./table.js"
import type { TtyControllerHost, TtyTransferRecord } from "./controller.js"

function fail(errno: number, message: string): ProcessError {
  return new ProcessError(errno, message)
}

interface HostMasterPair {
  readonly slot: number
  readonly generation: number
  readonly slaveEndpointId: number
  readonly discipline: TtyDiscipline
  openable: boolean
  pendingHostAttach: boolean
  sid: number
  foregroundPgid: number
  transferHolds: number
}

export interface HostMasterAccess {
  readonly host: TtyControllerHost
  readonly writer: TtyTableWriter
  readonly slots: readonly (HostMasterPair | undefined)[]
  readonly transfers: Map<number, TtyTransferRecord>
  requireHostMaster(masterEndpointId: number): {
    readonly pair: HostMasterPair
    readonly role: TtyRole
  }
  nextTransferId(): number
  retainSlaveRef(pair: HostMasterPair): void
  publish(pair: HostMasterPair): void
  detachSession(pair: HostMasterPair): void
  attachSession(pair: HostMasterPair, sid: number, pgid: number): void
}

export function resizeHostMasterPair(
  access: HostMasterAccess,
  masterEndpointId: number,
  cols: number,
  rows: number,
): void {
  const entry = access.requireHostMaster(masterEndpointId)
  if (entry.role !== TtyRole.MASTER || !entry.pair.discipline.masterOpen) {
    throw fail(EIO, "host terminal is closed")
  }
  const changed = entry.pair.discipline.setWinsize({ rows, cols, xpixel: 0, ypixel: 0 })
  if (changed && entry.pair.sid > 0 && entry.pair.foregroundPgid > 0) {
    access.host.signalGroup(entry.pair.sid, entry.pair.foregroundPgid, Signal.SIGWINCH)
  }
  access.writer.notifySlot(entry.pair.slot)
}

export function retainHostSlaveTransferPair(
  access: HostMasterAccess,
  masterEndpointId: number,
): TtyTransferRecord {
  const entry = access.requireHostMaster(masterEndpointId)
  if (entry.role !== TtyRole.MASTER || !entry.pair.openable || !entry.pair.discipline.masterOpen) {
    throw fail(EIO, "host terminal is closed")
  }
  const transferId = access.nextTransferId()
  entry.pair.transferHolds++
  access.retainSlaveRef(entry.pair)
  const record: TtyTransferRecord = {
    transferId,
    slot: entry.pair.slot,
    generation: entry.pair.generation,
    endpointId: entry.pair.slaveEndpointId,
    role: TtyRole.SLAVE,
  }
  access.transfers.set(transferId, record)
  access.publish(entry.pair)
  return record
}

export function reserveHostSessionAttachPair(
  access: HostMasterAccess,
  masterEndpointId: number,
): { readonly slot: number; readonly generation: number } {
  const entry = access.requireHostMaster(masterEndpointId)
  const pair = entry.pair
  if (entry.role !== TtyRole.MASTER || !pair.openable || !pair.discipline.masterOpen) {
    throw fail(EIO, "host terminal is closed")
  }
  if (pair.sid !== 0) {
    const stillLive =
      access.host.hasLiveGroupInSession(pair.sid, pair.sid) ||
      (pair.foregroundPgid > 0 && access.host.hasLiveGroupInSession(pair.sid, pair.foregroundPgid))
    if (stillLive) throw fail(EBUSY, "terminal already has an active controlling session")
    access.detachSession(pair)
  }
  if (pair.pendingHostAttach) {
    throw fail(EBUSY, "terminal already has an active controlling session")
  }
  pair.pendingHostAttach = true
  return { slot: pair.slot, generation: pair.generation }
}

export function attachSessionControllingTtyPair(
  access: HostMasterAccess,
  slot: number,
  generation: number,
  sessionId: number,
): boolean {
  const pair = slot >= 0 && slot < access.slots.length ? access.slots[slot] : undefined
  if (!pair || pair.generation !== generation || !pair.openable || !pair.discipline.masterOpen) {
    return false
  }
  pair.pendingHostAttach = false
  if (pair.sid !== 0) {
    const stillLive =
      access.host.hasLiveGroupInSession(pair.sid, pair.sid) ||
      (pair.foregroundPgid > 0 && access.host.hasLiveGroupInSession(pair.sid, pair.foregroundPgid))
    if (stillLive) return false
    access.detachSession(pair)
  }
  access.attachSession(pair, sessionId, sessionId)
  access.publish(pair)
  return true
}
