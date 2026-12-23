// Parsed but never executed. private-authority-compiler.test.ts appends its unsafe examples here.
import type { AudioPcmRing } from "../../browser/audio/ring.ts"
import { Int32ArrayConstructor } from "../../proc/intrinsics.ts"

/** @compileFixture Parsed by the authority guard, never called. */
export function sameRing(ring: AudioPcmRing): AudioPcmRing {
  return ring
}
/** @compileFixture Parsed by the authority guard, never called. */
export function capturedView(buffer: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(buffer)
}
