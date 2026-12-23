/** Sound, and the browser's coders for sound and video. */
import type { Runtime } from "../../../runtime.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type SoundApi = Pick<Runtime, "audio" | "media">

export function soundOf(_page: Page): SoundApi {
  return { audio: notBuiltLater("audio"), media: notBuiltLater("media") }
}
