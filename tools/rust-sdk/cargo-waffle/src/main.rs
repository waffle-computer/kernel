mod linker;

use std::env;
use std::ffi::{OsStr, OsString};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const REINSTALL: &str = "from the kernel checkout run CARGO_TARGET_DIR=.build/cargo-waffle cargo install --offline --locked --path tools/rust-sdk/cargo-waffle --force";

const CLI: &str = "tools/rust-sdk/cli.ts";

// A packaged SDK keeps this program in its own bin directory. Cargo installs a checkout's elsewhere.
fn sdk(exe: &Path) -> PathBuf {
    exe.ancestors()
        .nth(2)
        .filter(|root| root.join(CLI).is_file())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
}

fn entry(root: Option<OsString>, exe: &Path) -> Result<PathBuf, String> {
    let root = root.map(PathBuf::from).unwrap_or_else(|| sdk(exe));
    let cli = root.join(CLI);
    if !root.is_absolute() || !cli.is_file() || !root.join("tools/waffle-process.cfg").is_file() {
        return Err(format!(
            "invalid WAFFLE_SDK_ROOT {}. Set an absolute SDK or checkout path, install the packaged SDK again or {REINSTALL}",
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
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let cli = entry(env::var_os("WAFFLE_SDK_ROOT"), &exe)?;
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
        let exe = Path::new("/usr/bin/cargo-waffle");
        assert!(entry(None, exe).unwrap().ends_with(CLI));
        assert!(
            entry(Some(".".into()), exe)
                .unwrap_err()
                .contains(REINSTALL)
        );
        assert!(entry(Some("/missing-sdk".into()), exe).is_err());
    }

    #[test]
    fn prefers_the_sdk_around_the_program() {
        let root = env::temp_dir().join(format!("waffle-sdk-{}", std::process::id()));
        for file in [CLI, "tools/waffle-process.cfg"] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let found = entry(None, &root.join("bin/cargo-waffle"));
        let expected = root.join(CLI).canonicalize();
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(found.unwrap(), expected.unwrap());
    }

    #[test]
    fn strips_one_subcommand_only() {
        let args = ["waffle", "build", "--", "waffle"].map(OsString::from);
        assert_eq!(arguments(&args), &args[1..]);
        assert_eq!(arguments(&args[1..]), &args[1..]);
        assert!(arguments(&[]).is_empty());
    }
}
