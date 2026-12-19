import { RUNTIME_FD_BASE, type SourceSlot } from "../../../core/fd-numbering.js"
import { NodeKinds } from "../../../core/node-kinds.js"
import { arrayAppend, SetConstructor, setHas, setAdd } from "../../intrinsics.js"
import { ProcessErrno, ProcessError } from "../../types.js"
import type { OwnerRequestBody, OwnerWireBinding } from "../request-codec.js"
import { ResourceKind } from "../resource-kind.js"
import { isInteger, type Reader, type Writer } from "../wire-io.js"

const malformed = () => new ProcessError(ProcessErrno.INVAL, "Invalid threaded fork attachments")

function claimForkSlot(seen: Set<number>, slot: SourceSlot): void {
  if (slot.fd >= RUNTIME_FD_BASE || !slot.incarnation || setHas(seen, slot.fd)) throw malformed()
  setAdd(seen, slot.fd)
}

/** One group per attachment, in resource order. Only the kernel supplies grants and flags. */
export function writeForkSources(writer: Writer, request: OwnerRequestBody): void {
  const groups: SourceSlot[][] = []
  const seen = new SetConstructor<number>()
  for (let i = 0; i < request.resources.length; i++) arrayAppend(groups, [])
  for (let i = 0; i < request.bindings.length; i++) {
    const { fd, reference, sourceSlot } = request.bindings[i]!
    if (
      !sourceSlot ||
      sourceSlot.fd !== fd ||
      !isInteger(reference) ||
      reference < 0 ||
      reference >= groups.length
    )
      throw malformed()
    claimForkSlot(seen, sourceSlot)
    arrayAppend(groups[reference]!, sourceSlot)
  }
  writer.u32(groups.length)
  for (let i = 0; i < groups.length; i++) {
    const slots = groups[i]!
    if (!slots.length) throw malformed()
    writer.u32(slots.length)
    for (let j = 0; j < slots.length; j++) {
      writer.u32(slots[j]!.fd)
      writer.u32(slots[j]!.incarnation)
    }
  }
}

export function readForkSources(
  reader: Reader,
  readSpawnBody: (reader: Reader) => OwnerRequestBody,
): OwnerRequestBody {
  const seen = new SetConstructor<number>()
  const bindings: OwnerWireBinding[] = []
  const groups = reader.count(12)
  for (let reference = 0; reference < groups; reference++) {
    const count = reader.count(8)
    if (!count) throw malformed()
    for (let i = 0; i < count; i++) {
      const fd = reader.u32()
      const sourceSlot = { fd, incarnation: reader.u32() }
      claimForkSlot(seen, sourceSlot)
      arrayAppend(bindings, { fd, reference, sourceSlot, rightsBase: 0n, rightsInheriting: 0n })
    }
  }
  const body = readSpawnBody(reader)
  if (body.bindings.length || body.resources.length !== groups) throw malformed()
  for (const resource of body.resources) {
    if (resource.kind === ResourceKind.VFS && resource.resource !== NodeKinds.DIRECTORY)
      throw malformed()
    if (resource.kind === NodeKinds.SOCKET || resource.kind === ResourceKind.ENDPOINT)
      throw malformed()
  }
  return { ...body, bindings }
}
