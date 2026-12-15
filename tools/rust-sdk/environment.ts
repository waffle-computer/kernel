export const toolKeys = [
  "LD_LIBRARY_PATH",
  "CARGO",
  "RUSTUP_TOOLCHAIN",
  "RUSTC",
  "RUSTC_WRAPPER",
  "RUSTC_WORKSPACE_WRAPPER",
  "CARGO_BUILD_TARGET",
]

export function cleanEnvironment() {
  const env = { ...process.env }
  for (const key of toolKeys) delete env[key]
  env.RUSTC_WRAPPER = ""
  env.RUSTC_WORKSPACE_WRAPPER = ""
  return env
}
