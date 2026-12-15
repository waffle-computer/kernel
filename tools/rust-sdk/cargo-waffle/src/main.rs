mod linker;

use std::env;
use std::ffi::{OsStr, OsString};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const REINSTALL: &str = "from the kernel checkout run CARGO_TARGET_DIR=.build/cargo-waffle cargo install --offline --locked --path tools/rust-sdk/cargo-waffle --force";

fn entry(root: Option<OsString>) -> Result<PathBuf, String> {
    let root = root
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."));
    let cli = root.join("tools/rust-sdk/cli.ts");
    if !root.is_absolute() || !cli.is_file() || !root.join("tools/waffle-process.cfg").is_file() {
        return Err(format!(
            "invalid WAFFLE_SDK_ROOT {}. Set an absolute checkout path or {REINSTALL}",
            root.display()
        ));
    }
    cli.canonicalize().map_err(|e| e.to_string())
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
    let cli = entry(env::var_os("WAFFLE_SDK_ROOT"))?;
    let exe = env::current_exe().map_err(|e| e.to_string())?;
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
    fn resolves_checkout_only() {
        assert!(entry(None).unwrap().ends_with("tools/rust-sdk/cli.ts"));
        assert!(entry(Some(".".into())).unwrap_err().contains(REINSTALL));
        assert!(entry(Some("/missing-sdk".into())).is_err());
    }

    #[test]
    fn strips_one_subcommand_only() {
        let args = ["waffle", "build", "--", "waffle"].map(OsString::from);
        assert_eq!(arguments(&args), &args[1..]);
        assert_eq!(arguments(&args[1..]), &args[1..]);
        assert!(arguments(&[]).is_empty());
    }
}
