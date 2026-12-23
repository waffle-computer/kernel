/**
 * Names everything that the first prompt needs in the page itself, so that the browser asks for it in one round. A small
 * script does it: with links in the HTML, Chromium sometimes never runs the page's modules on a later visit.
 */
import type { Plugin } from "vite"

const LAZY = /^assets\/(?:canvas-rasterizer|fallback|gpu-frame|kernel|loader-internal|renderer|types|upload-ranges)-[\w-]{8}\.js$/
const DATA = /^assets\/(?:ghostty-vt|bridge|canvas-compose)-[\w-]{8}\.wasm$/
const FONT = /^assets\/jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/
/** Copied into the folder after the build. */
const OURS = ["assets/bash.wasm", "assets/init.wasm"]
const WORKERS = ["assets/worker.js", "assets/disk.js"]
const ENTRIES = /\/(?:src\/ui\/desktop|desktop\/session)\.ts$/

export function ahead(): Plugin {
  return {
    name: "lab-names-ahead",
    transformIndexHtml(_html, { bundle }) {
      if (!bundle) return []
      const scripts = new Set(Object.keys(bundle).filter((name) => LAZY.test(name)))
      const add = (name: string): void => {
        const chunk = bundle[name]
        if (chunk?.type !== "chunk" || scripts.has(name)) return
        scripts.add(name)
        chunk.imports.forEach(add)
      }
      for (const [name, item] of Object.entries(bundle)) if (item.type === "chunk" && ENTRIES.test(item.facadeModuleId ?? "")) add(name)
      const names = Object.keys(bundle)
      const links = Array.from(scripts, (name) => ["modulepreload", name, ""]).concat(
        WORKERS.map((name) => ["modulepreload", name, ""]),
        names.filter((name) => DATA.test(name)).concat(OURS).map((name) => ["preload", name, "fetch"]),
        names.filter((name) => FONT.test(name)).map((name) => ["preload", name, "font"]),
      )
      return [{ tag: "script", injectTo: "head-prepend" as const, children: `for (const [rel, name, as] of ${JSON.stringify(links)}) document.head.append(Object.assign(document.createElement("link"), { rel, as, crossOrigin: "", href: "/" + name }))` }]
    },
  }
}
