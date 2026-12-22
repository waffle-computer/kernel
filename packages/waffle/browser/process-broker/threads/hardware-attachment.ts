import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import type { RuntimeChild } from "../image-records.js"
import { AttachmentName, DetachWitness, type ThreadAttachmentProvider } from "./attachments.js"

type ImageHardware = Pick<RuntimeChild, "audio" | "media">
type HardwareGrant = NonNullable<RuntimeChild["audio" | "media"]>
type HardwarePort = ReturnType<HardwareGrant["attachThread"]>

/** An image with either grant needs physical Worker exit for every thread. */
export function hasHardware(image: ImageHardware): boolean {
  return image.audio !== undefined || image.media !== undefined
}

/** Upgrade live image backings before the first external handoff. */
export function exposeHardware(child: ImageHardware): void {
  child.audio?.exposeCharges()
  child.media?.exposeCharges()
}

/**
 * The grant owns the backing and all its charges. Each thread borrows it over
 * a dedicated port. Main revocation joins only service retirement, so physical
 * Worker stops can proceed and supply the epoch's independent guest proof.
 */
export function hardwareAttachment(
  grant: HardwareGrant,
  report: (error: unknown) => void,
): ThreadAttachmentProvider<HardwareGrant["connection"]> {
  const audio = "settleCharges" in grant
  const ports = new Map<number, HardwarePort>()
  let unclaimed: MessagePort | undefined = grant.connection.port
  let everPosted = false
  let settled = false
  let retirement: Promise<void> | undefined

  function trackPort<T extends HardwarePort>(tid: number, threadPort: T): T {
    if (threadPort.port === unclaimed) unclaimed = undefined
    ports.set(tid, threadPort)
    return threadPort
  }

  function retire(): Promise<void> {
    if (retirement) return retirement
    grant.dispose()
    return (retirement = grant.retired())
  }

  function settle(guestProven: boolean): void {
    if (settled) return
    settled = true
    if (audio) grant.settleCharges({ everPosted, guestProven })
    else grant.settleGuestStop({ everPosted, guestProven, exposed: false })
  }

  return {
    name: audio ? AttachmentName.AUDIO : AttachmentName.MEDIA,
    attach({ tid }) {
      if (audio) {
        const { port } = trackPort(tid, grant.attachThread())
        return { ...grant.connection, port }
      }
      const { port, claimToken } = trackPort(tid, grant.attachThread())
      return { ...grant.connection, port, claimToken }
    },
    revoke({ tid }) {
      ports.get(tid)?.revoke()
      if (tid === MAIN_THREAD_ID) return retire()
    },
    detach({ tid }, witness) {
      const port = ports.get(tid)!
      ports.delete(tid)
      if (witness === DetachWitness.UNPOSTED) return port.closeUnposted()
      everPosted = true
      port.revoke()
      // An unproven mapping prevents epoch close. Record debt on the first such witness.
      if (witness !== DetachWitness.UNPROVEN) return
      settle(false)
      if (tid === MAIN_THREAD_ID) void retire().catch(report)
    },
    close() {
      // An earlier provider can refuse main before the grant's first attach.
      unclaimed?.close()
      if (!everPosted) {
        grant.dispose()
        return settle(true)
      }
      void retire()
        .then(
          () => settle(true),
          () => settle(false),
        )
        .catch(report)
    },
  }
}
