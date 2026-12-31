/** Windows and the graphics card, and pixels that the page copies out of a program's shared memory. */
import type { GraphicsSession } from "../../../browser/display/owner.ts"
import type { Runtime } from "../../../runtime.ts"
import type { Image } from "../../graphics/messages.ts"
import type { Program } from "../own/process.ts"
import { loading } from "../runtime-files.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { Page } from "./page.ts"
import { layoutOf } from "./pixels/layout.ts"
import { pixelsFor } from "./pixels/registry.ts"
import type { OpenDisplay } from "./windows/open.ts"

export type WindowsApi = Pick<Runtime, "display">
export type PixelsApi = Pick<
  RuntimeFilesystem,
  "openReadFileHandle" | "closeReadFileHandle" | "readRects" | "createReadRectsPort"
>

/** The option `graphics` of a command. */
export interface GraphicsPrograms {
  /** Throws for a session of another display, and for one that has ended. */
  check(session: GraphicsSession): void
  allow(session: GraphicsSession, program: Program): void
  /** Whether the program that has connected to a service of the page still runs, and may use the graphics card. */
  isEligible(peer: Image): boolean
}
export interface Windows {
  readonly api: WindowsApi
  readonly programs: GraphicsPrograms
}
type LoadDisplay = () => Promise<Pick<typeof import("./windows/open.ts"), "openDisplay">>
const loadDisplay: LoadDisplay = () => import("./windows/open.ts")

export function windowsOf(page: Page, load: LoadDisplay = loadDisplay): Windows {
  const { ending } = page
  let opened: OpenDisplay | undefined
  const open = async (): Promise<OpenDisplay> => {
    if (!("document" in globalThis)) throw new TypeError("Only a page has a display")
    ending.mustGoOn()
    if (opened) return opened
    const { openDisplay } = await loading((get) => get(load, import.meta.url), ending)
    ending.mustGoOn()
    // Another call may have been faster.
    return (opened ??= openDisplay(page))
  }
  return {
    api: { display: async () => (await open()).display },
    programs: {
      check(session) {
        // A page that has opened no display has no session of it either.
        if (!opened) throw new Error("Foreign graphics session")
        opened.check(session)
      },
      allow: (session, program) => opened?.allow(session, program),
      // A page that has opened no display has given no program the right to it.
      isEligible: (peer) => opened?.isEligible(peer) ?? false,
    },
  }
}
export function pixelsOf(page: Page, pixels = pixelsFor(page)): PixelsApi {
  return {
    openReadFileHandle: async (path) => (await pixels.load()).openReadFileHandle(path),
    // A page that has loaded nothing has no file open either.
    closeReadFileHandle: async (handle) => pixels.loaded?.closeReadFileHandle(handle),
    readRects: async (request) => {
      page.ending.mustGoOn()
      // This copies the request before anything waits. The caller may change it right after the call.
      const layout = layoutOf(request)
      const reads = pixels.loaded ?? (await pixels.load())
      return reads.readLayout(layout)
    },
    createReadRectsPort: async () => (await pixels.load()).createReadRectsPort(),
  }
}
