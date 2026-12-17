//! The Linux-parity cases of the C fixtures (`libc-<case>-parity.c`) through the Rust `libc`
//! crate. Built natively and for Waffle; each mode prints its C fixture's `.expected` lines,
//! except the pty mode, which leaves out the fork-based children.

mod clock;
mod opath;
mod pty;
mod signals;
mod statfs;
mod sys;

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    match mode.as_str() {
        "opath" => opath::run(),
        "statfs" => statfs::run(),
        "signals" => signals::run(),
        "clock" => clock::run(),
        "pty" => pty::run(),
        _ => sys::fail("usage: linux-parity-rust opath|statfs|signals|clock|pty"),
    }
}
