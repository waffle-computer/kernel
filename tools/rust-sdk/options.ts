import { DEFAULT_WASI_TARGET, WASI_TARGETS } from "../wasi-libc-install.ts"
import { profiles } from "./target.ts"

const format = {
  human: "human",
  short: "short",
  json: "json",
  render: "json-render-diagnostics",
  compact: "json-diagnostic-short",
  ansi: "json-diagnostic-rendered-ansi",
} as const
const jsonModes = new Set<string>([format.json, format.render, format.compact, format.ansi])

function diagnostics(values: string[]) {
  const formats = new Set(values.flatMap((value) => value.split(",")))
  if (!formats.size || (formats.size === 1 && formats.has(format.human)))
    return { json: false, value: format.render }
  if (formats.size === 1 && formats.has(format.short))
    return { json: false, value: `${format.render},${format.compact}` }
  for (const value of formats) {
    if (!jsonModes.has(value))
      throw new Error(`Invalid or conflicting --message-format: ${values.join(",")}`)
  }
  return { json: true, value: Array.from(formats).join(",") }
}

const option = {
  target: "--target",
  message: "--message-format",
  config: "--config",
  manifest: "--manifest-path",
  package: "--package",
  features: "--features",
  exclude: "--exclude",
  workspace: "--workspace",
  offline: "--offline",
  frozen: "--frozen",
  unstable: "-Z",
} as const
const aliases = new Map([
  ["-p", option.package],
  ["-F", option.features],
  ["--all", option.workspace],
])
const metadata = new Set([
  "--all-features",
  "--no-default-features",
  "--locked",
  option.offline,
  option.frozen,
])
const dev = new Set([
  "--example",
  "--examples",
  "--test",
  "--tests",
  "--bench",
  "--benches",
  "--all-targets",
])
const takesValue = new Set<string>([
  option.target,
  option.message,
  option.config,
  option.manifest,
  option.package,
  option.features,
  option.exclude,
  option.unstable,
])
const reserved = /^build-std(?:-features)?(?:=|$)/

function parseFlag(arg: string) {
  const short = /^(-[pFZ])=?(.+)$/.exec(arg)
  if (short) return [aliases.get(short[1]) ?? short[1], short[2]] as const
  const [flag, value] = arg.split(/=(.*)/s, 2)
  return [aliases.get(flag) ?? flag, value] as const
}

export function selection(args: readonly string[]) {
  const before = args.indexOf("--")
  const end = before < 0 ? args.length : before
  const build: string[] = []
  const config: string[] = []
  const common: string[] = []
  const packages: string[] = []
  const exclude: string[] = []
  const features: string[] = []
  const formats: string[] = []
  const targets: string[] = []
  let workspace = false
  let development = false
  for (let i = 0; i < end; i++) {
    const start = i
    const [flag, inline] = parseFlag(args[i])
    development ||= dev.has(flag)
    workspace ||= flag === option.workspace
    if (metadata.has(flag)) common.push(flag)
    if (!takesValue.has(flag)) {
      build.push(args[i])
      continue
    }
    const value = inline ?? args[++i]
    if (!value || i >= end) throw new Error(`Missing value for ${flag}`)
    if (flag === option.target) {
      targets.push(value)
      continue
    }
    if (flag === option.message) {
      formats.push(value)
      continue
    }
    if (flag === option.unstable && reserved.test(value))
      throw new Error(`Remove -Z${value}. Waffle builds the standard library.`)
    if (flag === option.config) config.push(flag, value)
    if (flag === option.manifest) common.push(flag, value)
    if (flag === option.package) packages.push(value)
    if (flag === option.exclude) exclude.push(value)
    if (flag === option.features) features.push(...value.split(/[,\s]+/).filter(Boolean))
    build.push(...args.slice(start, i + 1))
  }
  const stem = targets[0] ?? profiles[DEFAULT_WASI_TARGET].stem
  const target = WASI_TARGETS.find((item) => profiles[item].stem === stem)
  if (!target || targets.length > 1)
    throw new Error(`Select one Waffle --target. Received ${targets.join(", ")}`)
  const offline = common.includes(option.offline) || common.includes(option.frozen)
  return {
    target,
    stem,
    offline,
    build: build.concat(args.slice(end)),
    config,
    common: common.concat(config),
    packages,
    exclude,
    features,
    workspace,
    development,
    diagnostics: diagnostics(formats),
  }
}

export type Selection = ReturnType<typeof selection>
