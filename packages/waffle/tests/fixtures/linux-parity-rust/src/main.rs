//! The Linux-parity cases of the C fixtures (`libc-<case>-parity.c`) through the Rust `libc`
//! crate. Built natively and for Waffle; each mode prints its C fixture's `.expected` lines.

mod clock;
mod limits;
mod opath;
mod popen;
mod pty;
mod pty_children;
mod sched;
mod signals;
mod statfs;
mod sys;

/// How popen starts its shell: `sh -c COMMAND`.
const SHELL_COMMAND: &str = "-c";

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    match mode.as_str() {
        "opath" => opath::run(),
        "statfs" => statfs::run(),
        "signals" => signals::run(),
        "clock" => clock::run(),
        "pty" => pty::run(),
        pty_children::DAEMON_CALLER => pty_children::call_daemon(),
        "limits" => limits::run(),
        "popen" => popen::run(),
        "sched" => sched::run(),
        SHELL_COMMAND => {
            let command = std::env::args().nth(2).unwrap_or_default();
            std::process::exit(popen::shell(&command))
        }
        _ => {
            sys::fail("usage: linux-parity-rust opath|statfs|signals|clock|pty|limits|popen|sched")
        }
    }
}
