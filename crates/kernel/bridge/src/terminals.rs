//! Terminals: `ioctl`, `posix_openpt`, and the other side of a master. Reading and writing them is in `streams`.
use crate::program::{Span, put, take};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, once_free, or_negative};
use abi::Answer;
use abi::layout::{Errno, ioctl as request, termios};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn set_terminal(caller: u32, fd: i32, asked: u32, arg: i32, how: u32) -> Reply;
        pub safe fn open_master(caller: u32, flags: i32) -> Answer;
        pub safe fn open_peer(caller: u32, fd: i32, flags: i32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.tty_ioctl"]
        pub safe fn tty_ioctl(fd: i32, asked: u32, arg: i32) -> i32;
        #[link_name = "runtime_proc.tty_openpt"]
        pub safe fn tty_openpt(flags: i32, out: u32) -> i32;
        #[link_name = "runtime_proc.tty_open_peer"]
        pub safe fn tty_open_peer(master: i32, flags: i32, out: u32) -> i32;
    }
}

/// How many bytes the program tells with a request, at the place that it names.
#[inline(always)]
fn told_with(asked: u32) -> u32 {
    const WORD: u32 = size_of::<u32>() as u32;
    match asked {
        request::TCSETS | request::TCSETSW | request::TCSETSF => termios::WORDS,
        request::TIOCSWINSZ => 2 * WORD,
        request::TIOCSPGRP | request::TIOCSPTLCK => WORD,
        _ => 0,
    }
}

#[unsafe(export_name = "runtime_proc.tty_ioctl")]
pub extern "C" fn tty_ioctl(fd: i32, asked: u32, arg: i32) -> Done {
    turns(0);
    match control(fd, asked, arg) {
        Some(result) => finish(Call::Terminal, 0, or_negative(result)),
        None => elsewhere(Call::Terminal, 0, 0, || slow::tty_ioctl(fd, asked, arg)),
    }
}
#[inline(always)]
fn control(fd: i32, asked: u32, arg: i32) -> Here<u32> {
    let told = told_with(asked);
    let from = if told > 0 {
        Span::of(arg as u32, told)
    } else {
        None
    };
    // The kernel says what is wrong with a call in the order in which it looks, and the address is not the first of that.
    let known = if told > 0 { from.is_some() as i32 } else { arg };
    let answered = Tries::new(Handled::Restarts).until_over_on(fd, |how| {
        // Others use the stage while this one waits, so the bytes go there each time.
        if let Some(from) = from {
            put(0, from);
        }
        crate::onward::on_file(fd, || kernel::set_terminal(caller(), fd, asked, known, how))
    })?;
    let bytes = match answered {
        Ok(bytes) if bytes > 0 && asked != request::TIOCGPTPEER => bytes,
        _ => return Some(answered),
    };
    let Some(to) = Span::of(arg as u32, bytes) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    take(0, to);
    Some(Ok(0))
}

/// A new terminal. The program gets its master.
#[unsafe(export_name = "runtime_proc.tty_openpt")]
pub extern "C" fn tty_openpt(flags: i32, out: u32) -> Done {
    open(
        out,
        || kernel::open_master(caller(), flags),
        || slow::tty_openpt(flags, out),
    )
}
#[unsafe(export_name = "runtime_proc.tty_open_peer")]
pub extern "C" fn tty_open_peer(master: i32, flags: i32, out: u32) -> Done {
    open(
        out,
        || kernel::open_peer(caller(), master, flags),
        || slow::tty_open_peer(master, flags, out),
    )
}
#[inline(always)]
fn open(out: u32, make: impl FnMut() -> Answer, slow: impl FnOnce() -> i32) -> Done {
    turns(0);
    match open_at(out, make) {
        Some(result) => finish(Call::OpenTerminal, 0, or_negative(result)),
        None => elsewhere(Call::OpenTerminal, 0, 0, slow),
    }
}
/// A program that names no place for its descriptor gets none.
#[inline(always)]
fn open_at(out: u32, make: impl FnMut() -> Answer) -> Here<u32> {
    let Some(out) = Span::of(out, size_of::<u32>() as u32) else {
        return Some(Err(Errno::EFAULT.into()));
    };
    let opened = once_free(make)?;
    Some(opened.map(|fd| {
        out.put_word::<0>(fd);
        0
    }))
}
