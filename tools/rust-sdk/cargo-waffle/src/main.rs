mod linker;

use std::env;
use std::ffi::{OsStr, OsString};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const REINSTALL: &str = "from the kernel checkout run CARGO_TARGET_DIR=.build/cargo-waffle cargo install --offline --locked --path tools/rust-sdk/cargo-waffle --force";

const CLI: &str = "tools/rust-sdk/cli.ts";
const CONFIG: &str = "tools/waffle-process.cfg";

fn cli(root: &Path) -> Option<PathBuf> {
    if !root.is_absolute() || !root.join(CONFIG).is_file() {
        return None;
    }
    root.join(CLI).canonicalize().ok()
}

// installRustSdk puts this program in its SDK's bin directory. No other SDK may stand in for it.
fn packaged(exe: &Path) -> Result<PathBuf, String> {
    let root = exe.ancestors().nth(2).unwrap_or(exe);
    cli(root).ok_or_else(|| {
        format!(
            "the Rust SDK around {} is missing or incomplete. Remove {} when unused and run installRustSdk again",
            exe.display(),
            root.display()
        )
    })
}

fn checkout(root: Option<OsString>) -> Result<PathBuf, String> {
    let built = || Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let root = root.map_or_else(built, PathBuf::from);
    cli(&root).ok_or_else(|| {
        format!(
            "invalid WAFFLE_SDK_ROOT {}. Set an absolute checkout path or {REINSTALL}",
            root.display()
        )
    })
}

fn entry(exe: &Path) -> Result<PathBuf, String> {
    if cfg!(feature = "packaged") {
        return packaged(exe);
    }
    checkout(env::var_os("WAFFLE_SDK_ROOT"))
}

fn arguments(args: &[OsString]) -> &[OsString] {
    if args.first().is_some_and(|arg| arg == "waffle") {
        return &args[1..];
    }
    args
}

fn run() -> Result<ExitCode, String> {
    let mut argv = env::args_os();
    let program = argv.next().unwrap_or_default();
    let args: Vec<_> = argv.collect();
    if Path::new(&program).file_name() == Some(OsStr::new("waffle-clang")) {
        return linker::link(&args);
    }
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let cli = entry(&exe)?;
    let error = Command::new("bun")
        .arg(cli)
        .arg(exe)
        .args(arguments(&args))
        .exec();
    Err(format!("cannot start Bun: {error}"))
}

fn main() -> ExitCode {
    match run() {
        Ok(status) => status,
        Err(message) => {
            eprintln!("cargo-waffle: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_checkout_program_takes_an_absolute_override() {
        assert!(checkout(None).unwrap().ends_with(CLI));
        assert!(checkout(Some(".".into())).unwrap_err().contains(REINSTALL));
        assert!(checkout(Some("/missing-sdk".into())).is_err());
    }

    #[test]
    fn a_packaged_program_uses_only_the_sdk_around_it() {
        let root = env::temp_dir().join(format!("waffle-sdk-{}", std::process::id()));
        let exe = root.join("bin/cargo-waffle");
        for file in [CLI, CONFIG] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let expected = root.join(CLI).canonicalize().unwrap();
        let found = packaged(&exe);
        std::fs::remove_file(root.join(CLI)).unwrap();
        let missing = packaged(&exe);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(found.unwrap(), expected);
        assert!(missing.unwrap_err().contains("installRustSdk"));
    }

    #[test]
    fn strips_one_subcommand_only() {
        let args = ["waffle", "build", "--", "waffle"].map(OsString::from);
        assert_eq!(arguments(&args), &args[1..]);
        assert_eq!(arguments(&args[1..]), &args[1..]);
        assert!(arguments(&[]).is_empty());
    }
}
