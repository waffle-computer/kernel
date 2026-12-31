# Read by `setup` and `check`: runs a command with the tools of `mise.toml`, and with nothing of the user's own mise settings.
# mise comes from `bin/mise`, which gets one pinned version when it isn't there.
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
export MISE_TRUSTED_CONFIG_PATHS="$root" MISE_CEILING_PATHS="$(dirname "$root")" MISE_GLOBAL_CONFIG_FILE="$root/.build/no-settings.toml"
export MISE_IGNORED_CONFIG_PATHS=/etc/mise MISE_YES=1 MISE_EXEC_AUTO_INSTALL=0
# These would choose another mise than the one that `bin/mise` has the checksums of.
unset MISE_VERSION MISE_INSTALL_PATH
# Where rustup puts itself. In front, because a Rust from the system's packages doesn't read `rust-toolchain.toml`.
command -v rustup > /dev/null || export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
# Homebrew links only `rustup` into its own folder. The `cargo` that belongs to it lies beside the real file.
rustup_folder=$(dirname "$(readlink -f "$(command -v rustup || echo /none/rustup)")")
if [[ -x "$rustup_folder/cargo" && "$(command -v cargo)" != "$rustup_folder/cargo" ]]; then export PATH="$rustup_folder:$PATH"; fi
# A path that you have set yourself wins.
with_tools() {
  local sdk optimizer
  sdk=${WASI_SDK_PATH:-$("$root/bin/mise" where wasi-sdk)}
  optimizer=${WASM_OPT:-$("$root/bin/mise" where binaryen)/bin/wasm-opt}
  WASI_SDK_PATH=$sdk WASM_OPT=$optimizer "$root/bin/mise" exec -- "$@"
}
ready() {
  if [[ -d node_modules ]] && bin/mise where wasi-sdk > /dev/null 2>&1; then return; fi
  echo "Run bin/setup first." >&2
  exit 1
}
