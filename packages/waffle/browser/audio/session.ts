import { AUDIO_LIMITS, type AudioGrant, type AudioGrantOptions } from "./protocol.js"

export interface ValidatedGrantOptions {
  readonly playback: boolean
  readonly capture: boolean
  readonly maxPlaybackStreams: number
  readonly maxCaptureStreams: number
  readonly slotBytes: number
}

function validateBooleanFlag(value: unknown, field: string): boolean {
  if (value === undefined) return false
  if (typeof value !== "boolean") {
    throw new TypeError(`Audio grant option '${field}' must be a boolean`)
  }
  return value
}

function validateStreamCount(
  enabled: boolean,
  requested: number | undefined,
  defaultCount: number,
  maxPerGrant: number,
  field: string,
): number {
  if (!enabled) {
    if (requested !== undefined && requested !== 0) {
      throw new RangeError(`Audio grant option '${field}' must be 0 when capability is disabled`)
    }
    return 0
  }
  if (requested === undefined) return defaultCount
  if (!Number.isInteger(requested) || requested < 1 || requested > maxPerGrant) {
    throw new RangeError(`Audio grant option '${field}' must be an integer in 1..${maxPerGrant}`)
  }
  return requested
}

function validateSlotBytes(requested: number | undefined): number {
  if (requested === undefined) return AUDIO_LIMITS.defaultSlotBytes
  if (
    !Number.isInteger(requested) ||
    requested < AUDIO_LIMITS.minSlotBytes ||
    requested > AUDIO_LIMITS.maxSlotBytes ||
    requested % AUDIO_LIMITS.slotBytesAlign !== 0
  ) {
    throw new RangeError(
      `Audio grant slotBytes must be a ${AUDIO_LIMITS.slotBytesAlign}-byte multiple in ${AUDIO_LIMITS.minSlotBytes}..${AUDIO_LIMITS.maxSlotBytes}`,
    )
  }
  return requested
}

export function validateGrantOptions(options: AudioGrantOptions): ValidatedGrantOptions {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Audio grant options must be an object")
  }
  const playback = validateBooleanFlag(options.playback, "playback")
  const capture = validateBooleanFlag(options.capture, "capture")
  if (!playback && !capture) {
    throw new TypeError("Audio grant must enable playback, capture, or both")
  }
  const maxPlaybackStreams = validateStreamCount(
    playback,
    options.maxPlaybackStreams,
    AUDIO_LIMITS.defaultMaxPlaybackStreams,
    AUDIO_LIMITS.maxPlaybackStreamsPerGrant,
    "maxPlaybackStreams",
  )
  const maxCaptureStreams = validateStreamCount(
    capture,
    options.maxCaptureStreams,
    AUDIO_LIMITS.defaultMaxCaptureStreams,
    AUDIO_LIMITS.maxCaptureStreamsPerGrant,
    "maxCaptureStreams",
  )
  const slotBytes = validateSlotBytes(options.slotBytes)
  return { playback, capture, maxPlaybackStreams, maxCaptureStreams, slotBytes }
}

export function createSessionWith<TGrant extends AudioGrant>(
  checkLive: () => void,
  rawOptions: AudioGrantOptions,
  mint: (opts: AudioGrantOptions, onRevoke: () => void) => TGrant,
  onOpen?: (grant: TGrant) => void,
): {
  readonly options: AudioGrantOptions
  mintGrant(imageId: number | symbol): TGrant
  dispose(): void
} {
  checkLive()
  const frozenOptions = Object.freeze(validateGrantOptions(rawOptions))
  const issued = new Map<number | symbol, TGrant>()
  let sessionDisposed = false
  return {
    options: frozenOptions,
    mintGrant(imageId: number | symbol): TGrant {
      if (sessionDisposed) {
        throw new Error("Audio session is disposed")
      }
      checkLive()
      const existing = issued.get(imageId)
      if (existing) return existing
      let mintedRef: TGrant | undefined
      const removeIssued = (): void => {
        if (mintedRef && issued.get(imageId) === mintedRef) {
          issued.delete(imageId)
        }
      }
      const minted = mint(frozenOptions, removeIssued)
      mintedRef = minted
      issued.set(imageId, minted)
      void minted.retired().then(removeIssued)
      try {
        onOpen?.(minted)
      } catch (error) {
        minted.dispose()
        throw error
      }
      return minted
    },
    dispose(): void {
      if (sessionDisposed) return
      sessionDisposed = true
      for (const grant of Array.from(issued.values())) {
        grant.dispose()
      }
      issued.clear()
    },
  }
}
