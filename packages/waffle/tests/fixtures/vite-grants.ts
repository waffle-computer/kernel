// Drive the connection protocol from the test side of the private handoff.
// The consumer itself imports only the published runtime and Worker entries.
import type { AudioGrant, MediaGrant } from "../../index.js"
import { claimAudioGrant } from "../../browser/audio/owner.js"
import { claimMediaGrant } from "../../browser/media/owner.js"
import {
  AudioDirection,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioOpenStatus,
  AudioSlotState,
} from "../../browser/audio/protocol.js"
import { OpenControl, OpenStatus } from "../../browser/display/protocol.js"
import { MediaMessageType } from "../../browser/media/protocol.js"

async function expectOpen(
  words: Int32Array,
  index: number,
  pending: number,
  ready: number,
  label: string,
) {
  const deadline = performance.now() + 30_000
  while (Atomics.load(words, index) === pending) {
    if (performance.now() >= deadline) throw new Error(`${label} open did not settle`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const status = Atomics.load(words, index)
  if (status !== ready) throw new Error(`${label} open failed with status ${status}`)
  return status
}

/** @browserEntry Loaded from the Vite consumer after both services activate. */
export async function openGrants(audio: AudioGrant, media: MediaGrant) {
  const playback = claimAudioGrant(audio)
  const codecs = claimMediaGrant(media)
  const header = new Int32Array(playback.connection.slots[0]!.buffer)
  const { shared, port } = codecs.connection
  const control = new Int32Array(shared.control)
  try {
    Atomics.store(header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
    Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    playback.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    port.postMessage({ type: MediaMessageType.OPEN, id: shared.id })
    const audioOpenStatus = await expectOpen(
      header,
      AudioHeaderWord.OPEN_STATUS,
      AudioOpenStatus.PENDING,
      AudioOpenStatus.READY,
      "Audio",
    )
    const mediaOpenStatus = await expectOpen(
      control,
      OpenControl.status,
      OpenStatus.pending,
      OpenStatus.open,
      "Media",
    )
    return { audioOpenStatus, mediaOpenStatus }
  } finally {
    audio.dispose()
    media.dispose()
    await Promise.all([audio.retired(), media.retired()])
    playback.connection.port.close()
    port.close()
    playback.settleCharges({ everPosted: true, guestProven: true })
    codecs.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  }
}
