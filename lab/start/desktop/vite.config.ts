/**
 * Waffle OS's real page on this prototype. Usage: LAB_PACKED=DIR vite build --config THIS --outDir OUT, in a checkout of Waffle OS.
 * Its own build gives everything but the plugins about the runtime and the programs of a release.
 */
import { resolve } from "node:path"
import type { Plugin, UserConfig } from "vite"
import { gentle, isGentle, RENDERER } from "../shaders.ts"
import { ahead } from "./names.ts"

const ROOT = process.cwd()
const PACKED = process.env.LAB_PACKED!
const LEFT_OUT = new Set(["waffle-program-image", "waffle-update-recovery", "lab-listen-briefly"])
const { default: own } = (await import(resolve(ROOT, "vite.config.ts"))) as { default: UserConfig }
const session = resolve(import.meta.dirname, "session.ts")

const PLAIN = "plain"
/**
 * For measuring only: the console's terminal, which nobody sees at the start, draws without the GPU. In WebKit each further
 * WebGL context of a page costs 200 ms.
 */
function plainConsole(id: string, code: string): string | undefined {
  const [old, now] = id.endsWith("/src/ui/terminals.ts") ? ["const console = await openTerminal(mount, {", "const console = await openTerminal(mount, { plain: true,"]
    : id.endsWith("/src/terminal/terminal.ts") ? ["const terminal = await Terminal.create({", "const terminal = await Terminal.create({ ...(callbacks.plain && { rendererMode: 'canvas2d-pixels' }),"]
    : []
  if (!old || !now) return undefined
  if (!code.includes(old)) throw new Error(`${id} has changed`)
  return code.replace(old, now)
}

const lab: Plugin = {
  name: "lab-session",
  enforce: "pre",
  resolveId(id, from) {
    if (id === "packed-programs") return `${PACKED}/packed.json`
    if (id === "../session/browser" && from?.includes("/src/")) return session
    return undefined
  },
  transform(code, id) {
    if (isGentle && RENDERER.test(id)) return gentle(id, code)
    if (process.env.LAB_CONSOLE === PLAIN) return plainConsole(id, code)
    return undefined
  },
}
export default {
  root: ROOT,
  resolve: { alias: [{ find: /^waffle-os\/(.*)$/, replacement: `${ROOT}/src/$1.ts` }] },
  build: { ...own.build, emptyOutDir: true },
  plugins: [lab, ...own.plugins!.flat().filter((plugin) => !LEFT_OUT.has((plugin as Plugin | undefined)?.name ?? "")), ahead()],
} satisfies UserConfig
