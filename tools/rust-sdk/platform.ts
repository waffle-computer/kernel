import { execFileSync } from "node:child_process"
import { PROBE } from "./caps.ts"
import type { Library } from "./library.ts"
import type { Selection } from "./options.ts"

function matchesCfg(text: string, cfg: Set<string>) {
  const error = () =>
    new Error(`Cannot evaluate Cargo target ${text}. Remove its linker or rustflags.`)
  let rest = text.trim()
  function take(pattern: RegExp) {
    const match = rest.match(pattern)
    if (!match) throw error()
    rest = rest.slice(match[0].length).trimStart()
    return match[0]
  }
  function expression(): boolean {
    const key = take(/^[A-Za-z_]\w*/)
    if (rest.startsWith("=")) {
      take(/^=/)
      return cfg.has(key + "=" + take(/^"[^"\\]*"/))
    }
    if (key === "true") return true
    if (key === "false") return false
    if (!rest.startsWith("(")) return cfg.has(key)
    take(/^\(/)
    const values: boolean[] = []
    while (!rest.startsWith(")")) {
      values.push(expression())
      if (!rest.startsWith(")")) take(/^,/)
    }
    take(/^\)/)
    if (key === "all") return values.every(Boolean)
    if (key === "any") return values.some(Boolean)
    if (key === "not" && values.length === 1) return !values[0]
    throw error()
  }
  take(/^cfg\s*\(/)
  const matched = expression()
  take(/^\)/)
  if (rest) throw error()
  return matched
}

// Read each compiler's cfg at most once per build, even when both Cargo
// configuration and package dependencies mention the same condition.
function matcher(rustc: string, env: NodeJS.ProcessEnv, target: string, names: readonly string[]) {
  let cfg: Set<string> | undefined
  return (condition: string | null) => {
    if (condition === null) return true
    if (!/^cfg\s*\(/.test(condition)) return names.includes(condition)
    cfg ??= new Set(
      execFileSync(rustc, ["-Zunstable-options", "--target", target, "--print", "cfg"], {
        env,
        encoding: "utf8",
        ...PROBE,
      })
        .trim()
        .split("\n"),
    )
    return matchesCfg(condition, cfg)
  }
}

export function platforms(sdk: Library, env: NodeJS.ProcessEnv, spec: string, options: Selection) {
  return {
    guest: matcher(sdk.rustc, env, spec, [options.stem]),
    host: matcher(sdk.rustc, env, sdk.host, [sdk.host]),
  }
}
