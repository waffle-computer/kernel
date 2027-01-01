use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

const DRIVER: &str = "-Wl,";
const SEPARATOR: char = '\x1f';
const DEBUG: &str = "--strip-debug";
const STD: &str = "std";
const MIXED: &str = "mixed";
const CORE: &str = "core";

fn strip(arg: &str) -> &str {
    match arg {
        "--strip-all" | "-s" => DEBUG,
        _ => arg,
    }
}

fn rewrite(arg: &OsString) -> OsString {
    let Some(text) = arg.to_str() else {
        return arg.clone();
    };
    if let Some(list) = text.strip_prefix(DRIVER) {
        let flags = list.split(',').map(strip).collect::<Vec<_>>().join(",");
        return format!("{DRIVER}{flags}").into();
    }
    if strip(text) != text {
        return format!("{DRIVER}{DEBUG}").into();
    }
    arg.clone()
}

fn library(root: &Path, target: &str) -> Result<PathBuf, String> {
    let physical = root
        .canonicalize()
        .map_err(|e| format!("{}: {e}", root.display()))?;
    Ok(physical.join("lib").join(target))
}

// LLD prints three numeric columns before the input path, which may contain spaces.
fn input(line: &str) -> Option<&str> {
    let mut rest = line.trim_start();
    for _ in 0..3 {
        rest = rest.split_once(char::is_whitespace)?.1.trim_start();
    }
    Some(rest)
}

fn verify_archive(item: &str, prefix: &str, cpp: bool) -> Result<(), String> {
    let input = item.split_once(":(").map_or(item, |(path, _)| path);
    let Some((archive, _)) = input.rsplit_once('(') else {
        return Ok(());
    };
    let name = archive.rsplit('/').next().unwrap();
    let local = archive.strip_prefix(prefix);
    let valid = match name {
        "libc.a" | "libwasi-emulated-process-clocks.a" => local == Some(name),
        "libc++.a" | "libc++abi.a" => {
            cpp && local.and_then(|p| p.strip_prefix("noeh/")) == Some(name)
        }
        "libstdc++.a" | "libsupc++.a" | "libunwind.a" => false,
        _ => true,
    };
    if !valid {
        return Err(format!("foreign {name}: {item}"));
    }
    Ok(())
}

fn verify(map: &str, lib: &Path, mode: &str, cpp: bool) -> Result<(), String> {
    let prefix = format!("{}/", lib.display());
    let mut starts = 0;
    let mut main = false;
    let mut entry = false;
    let mut process = false;
    let mut mixed = false;
    for item in map.lines().filter_map(input) {
        let local = item.strip_prefix(&prefix);
        let start = item.ends_with(":(_start)");
        if start && local != Some("crt1-command.o:(_start)") {
            return Err(format!("wrong CRT: {item}"));
        }
        starts += usize::from(start);
        verify_archive(item, &prefix, cpp)?;
        main |= local == Some("libc.a(__main_void.c.obj):(__main_void)");
        entry |= item.ends_with(":(__main_argc_argv)");
        process |= local == Some("waffle-process.o:(__waffle_fill_stdio)");
        mixed |= item.ends_with(":(check_command)");
    }
    if starts != 1 || !main || !entry {
        return Err(format!(
            "expected one _start, __main_void and __main_argc_argv with {prefix}"
        ));
    }
    match mode {
        STD if !process => Err(format!(
            "missing __waffle_fill_stdio from {prefix}waffle-process.o"
        )),
        MIXED if !mixed => Err("missing check_command".into()),
        STD | MIXED | CORE => Ok(()),
        _ => Err(format!("unknown link profile {mode}")),
    }
}

fn required(key: &str) -> Result<String, String> {
    env::var(key).map_err(|e| format!("{key}: {e}"))
}

fn link_flags(arg: &str) -> impl Iterator<Item = &str> {
    let (list, single) = match arg.strip_prefix(DRIVER) {
        Some(list) => (Some(list), None),
        None => (None, Some(arg.strip_prefix("-Xlinker=").unwrap_or(arg))),
    };
    list.into_iter().flat_map(|s| s.split(',')).chain(single)
}

// Both targets supply exactly one maximum and one main stack, including at the defaults.
fn check_memory(args: &[OsString]) -> Result<(), String> {
    let mut maximum = 0;
    let mut stack = 0;
    let flags = args
        .iter()
        .filter_map(|arg| arg.to_str())
        .flat_map(link_flags);
    for flag in flags {
        match flag.split('=').next().unwrap() {
            "--max-memory" => maximum += 1,
            "stack-size" | "-zstack-size" => stack += 1,
            "--no-growable-memory"
            | "--initial-memory"
            | "--initial-heap"
            | "--no-stack-first"
            | "--stack-size" => return Err(format!("Waffle owns the memory layout: {flag}")),
            _ => {}
        }
    }
    if maximum != 1 || stack != 1 {
        return Err("Waffle requires exactly one --max-memory and one -z stack-size. Remove competing link arguments.".into());
    }
    Ok(())
}

pub fn link(args: &[OsString]) -> Result<ExitCode, String> {
    let sdk = required("WAFFLE_LINK_ARGS")?;
    let own = sdk.split(SEPARATOR).map(OsString::from);
    let args: Vec<_> = args.iter().cloned().chain(own).collect();
    check_memory(&args)?;
    let clang = required("WAFFLE_CLANG")?;
    let root = required("WAFFLE_C_SYSROOT")?;
    let lib = library(Path::new(&root), &required("WAFFLE_C_TARGET")?)?;
    let output = Command::new(&clang)
        .args(args.iter().map(rewrite))
        .arg("-Wl,--print-map")
        .stderr(Stdio::inherit())
        .output()
        .map_err(|e| format!("{clang}: {e}"))?;
    if !output.status.success() {
        return Ok(ExitCode::from(output.status.code().unwrap_or(1) as u8));
    }
    verify(
        &String::from_utf8_lossy(&output.stdout),
        &lib,
        &required("WAFFLE_LINK_PROFILE")?,
        required("WAFFLE_CPP")?
            .parse()
            .map_err(|_| "invalid WAFFLE_CPP")?,
    )?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_competing_memory_arguments() {
        let private = ["-Wl,--max-memory=1073741824,-z,stack-size=8388608"].map(OsString::from);
        let shared = [
            "-Wl,-z",
            "-Wl,stack-size=1048576",
            "-Wl,--max-memory=33554432",
        ]
        .map(OsString::from);
        assert!(check_memory(&private).is_ok());
        assert!(check_memory(&shared).is_ok());
        for extra in [
            "--max-memory=1073741824",
            "-Wl,--export=f,--max-memory=1",
            "-Xlinker=--max-memory=1",
            "-Xlinker --max-memory 1",
            "-Wl,-z,stack-size=8388608",
            "-Wl,-z -Wl,stack-size=1",
            "-z stack-size=1",
            "-zstack-size=1",
            "-Wl,-zstack-size=1",
            "-Xlinker -z -Xlinker stack-size=1",
            "-Wl,--no-growable-memory",
            "-Wl,--initial-memory=1073741824",
            "-Wl,--initial-heap=1",
            "-Wl,--no-stack-first",
        ] {
            let mut args = private.to_vec();
            args.extend(extra.split_whitespace().map(OsString::from));
            assert!(check_memory(&args).is_err(), "{extra}");
        }
    }

    #[test]
    fn keeps_names_and_unrelated_flags() {
        for flag in [
            "-s",
            "--strip-all",
            "-Wl,-s",
            "-Wl,--strip-all",
            "-Wl,--strip-debug",
        ] {
            assert_eq!(rewrite(&flag.into()), "-Wl,--strip-debug");
        }
        assert_eq!(
            rewrite(&"-Wl,--foo,--strip-all,-s".into()),
            "-Wl,--foo,--strip-debug,--strip-debug"
        );
        assert_eq!(rewrite(&"a-s".into()), "a-s");
    }

    #[test]
    fn checks_cpp_and_clock_archive_origins() {
        let prefix = "/a b/";
        let check = |archive: &str, cpp| {
            verify_archive(&format!("{archive}(member.o):(symbol)"), prefix, cpp)
        };
        for name in ["libc++.a", "libc++abi.a"] {
            let expected = format!("{prefix}noeh/{name}");
            assert!(check(&expected, true).is_ok());
            assert!(check(&expected, false).is_err());
            assert!(check(&format!("{prefix}eh/{name}"), true).is_err());
            assert!(check(&format!("/other{expected}"), true).is_err());
            assert!(check(name, true).is_err());
        }
        for name in ["libstdc++.a", "libsupc++.a", "libunwind.a"] {
            assert!(check(name, true).is_err());
        }
        let clocks = "libwasi-emulated-process-clocks.a";
        assert!(check(&format!("{prefix}{clocks}"), true).is_ok());
        assert!(check(&format!("/other/{clocks}"), true).is_err());
        assert!(check("/other/mylibc++.a", true).is_ok());
    }

    #[test]
    fn checks_physical_inputs_and_profile() {
        let verify = |map: &str, root: &Path, mode: &str| super::verify(map, root, mode, false);
        let lib = library(Path::new("/proc/self/cwd"), "test").unwrap();
        assert_eq!(lib, env::current_dir().unwrap().join("lib/test"));
        let root = Path::new("/a b");
        let map = "- 1 2 /a b/crt1-command.o:(_start)\n- 1 2 /a b/libc.a(__main_void.c.obj):(__main_void)\n- 1 2 program.o:(__main_argc_argv)\n";
        assert!(verify(map, root, CORE).is_ok());
        assert!(verify(map, root, STD).is_err());
        assert!(verify(map, root, MIXED).is_err());
        assert!(
            verify(
                &format!("{map}- 1 2 /a b/waffle-process.o:(__waffle_fill_stdio)"),
                root,
                STD
            )
            .is_ok()
        );
        assert!(verify(&format!("{map}- 1 2 probe.o:(check_command)"), root, MIXED).is_ok());
        assert!(verify(&format!("{map}- 1 2 /libs/mylibc.a(other)"), root, CORE).is_ok());
        assert!(verify(&map.repeat(2), root, CORE).is_err());
        assert!(verify(&map.replace("/a b/crt", "/bad/a b/crt"), root, CORE).is_err());
        assert!(verify(&format!("{map}- 1 2 /bad/a b/libc.a(other)"), root, CORE).is_err());
    }
}
