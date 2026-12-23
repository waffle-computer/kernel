/** Windows and the graphics card, and pixels that the page copies out of a program's shared memory. */
import type { Runtime } from "../../../runtime.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type WindowsApi = Pick<Runtime, "display">
export type PixelsApi = Pick<
  RuntimeFilesystem,
  "openReadFileHandle" | "closeReadFileHandle" | "readRects" | "createReadRectsPort"
>

export function windowsOf(_page: Page): WindowsApi {
  return { display: notBuiltLater("display") }
}
export function pixelsOf(_page: Page): PixelsApi {
  return {
    openReadFileHandle: notBuiltLater("filesystem.openReadFileHandle"),
    closeReadFileHandle: notBuiltLater("filesystem.closeReadFileHandle"),
    readRects: notBuiltLater("filesystem.readRects"),
    createReadRectsPort: notBuiltLater("filesystem.createReadRectsPort"),
  }
}
