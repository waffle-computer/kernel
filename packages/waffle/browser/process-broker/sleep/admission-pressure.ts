import type { SleepControl } from "../../../core/control/sleep.js"
import type { ThreadImageClock } from "../threads/clock.js"

interface Candidate {
  readonly control: SleepControl
  readonly wakePark: () => void
  booting: boolean
  retryAfter: number
  token?: number
}

const MAX_WAVE = 3
const MAX_TOKEN = 0x7fff_ffff
const REFUSAL_COOLDOWN_MS = 1_000
const EVICTION_TIMEOUT_MS = 5_000

/** One wave per broker. A consumed token is not proof that its Worker released anything. */
export class AdmissionPressure {
  private readonly images = new Map<SleepControl, Candidate>()
  private readonly targets = new Set<Candidate>()
  private wave?: ReturnType<typeof Promise.withResolvers<void>>
  private cancelTimeout?: () => void
  private token = 0

  constructor(private readonly clock: ThreadImageClock) {}

  get count(): number {
    return this.images.size
  }

  get booting(): boolean {
    for (const image of this.images.values()) {
      if (image.booting) return true
    }
    return false
  }

  track(control: SleepControl, wakePark: () => void): void {
    if (this.images.has(control)) throw new Error("Sleep control already tracked")
    this.images.set(control, { control, wakePark, booting: true, retryAfter: 0 })
  }

  eligible(control: SleepControl): boolean {
    const image = this.images.get(control)
    if (!image?.booting) return false
    image.booting = false
    return true
  }

  refused(control: SleepControl, token: number): void {
    const image = this.images.get(control)
    if (!image || image.token !== token) return
    image.retryAfter = this.clock.now() + REFUSAL_COOLDOWN_MS
    this.finish(image)
  }

  untrack(control: SleepControl): boolean {
    const image = this.images.get(control)
    if (!image) return false
    this.images.delete(control)
    this.finish(image)
    return true
  }

  private finish(image: Candidate): void {
    if (image.token === undefined) return
    image.control.clear(image.token)
    image.token = undefined
    this.targets.delete(image)
    if (this.targets.size) return
    this.cancelTimeout?.()
    this.cancelTimeout = undefined
    this.wave?.resolve()
    this.wave = undefined
  }

  private waiting() {
    const now = this.clock.now()
    const eligible: { image: Candidate; since: bigint }[] = []
    for (const image of this.images.values()) {
      if (image.retryAfter > now || image.token !== undefined) continue
      const since = image.control.waitingSince()
      if (since === undefined) continue
      image.booting = false
      eligible.push({ image, since })
    }
    eligible.sort((a, b) => Number(a.since - b.since))
    return eligible
  }

  evict(count: number, signal?: AbortSignal): Promise<void> | undefined {
    const wave = this.begin(count)
    if (!wave || !signal) return wave
    return this.join(wave, signal)
  }

  /** Death cancels one admission without withdrawing another caller's eviction request. */
  private async join(wave: Promise<void>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const stopped = Promise.withResolvers<void>()
    const cancel = () => stopped.reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    try {
      await Promise.race([wave, stopped.promise])
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  private begin(count: number): Promise<void> | undefined {
    if (this.wave) return this.wave.promise
    if (!this.images.size) return
    for (const { image } of this.waiting()) {
      if (this.targets.size >= Math.min(count, MAX_WAVE)) break
      if (this.token === MAX_TOKEN) break
      if (!image.control.request(++this.token)) continue
      image.token = this.token
      this.targets.add(image)
    }
    if (!this.targets.size) return
    const wave = (this.wave = Promise.withResolvers<void>())
    this.cancelTimeout = this.clock.after(EVICTION_TIMEOUT_MS, () => this.expire())
    for (const target of this.targets) target.wakePark()
    return wave.promise
  }

  private expire(): void {
    for (const image of this.targets) this.refused(image.control, image.token!)
  }

  dispose(): void {
    this.expire()
    this.images.clear()
  }
}
