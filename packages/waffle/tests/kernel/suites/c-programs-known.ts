/** Why some of the C programs fail. The list only gets shorter: a run fails when one of these passes. */
import type { Kernel } from "../runner/names.ts"

export const KNOWN: Readonly<Record<Kernel, Readonly<Record<string, string>>>> = {
  today: {},
  new: {},
}
