import { WORD_BYTES } from "../../../tables/layout.ts"
import { type KernelLayout, begin } from "../../../tables/memory.ts"
export const newMemory = (at: KernelLayout): SharedArrayBuffer => begin(new SharedArrayBuffer(at.base * WORD_BYTES + at.bytes))
