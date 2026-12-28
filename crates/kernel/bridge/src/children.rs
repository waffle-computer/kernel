//! `pipe2`, `waitid`, which may have to wait for a child, and how long children have run.
use crate::program::{Span, bad_address, take_long};
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{Here, errno_of, once_free, or_negative, registers};
use abi::child::became;
use abi::layout::{
    ChildCode, Errno, WaitFor, WaitId, pipe_ends, signal, wait_event, wait_how, wait_option,
};

mod kernel {
    use abi::Answer;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn pipe(caller: u32, flags: i32) -> Answer;
        pub safe fn children_time(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.pipe2"]
        pub safe fn pipe2(out: u32, flags: i32) -> i32;
        #[link_name = "runtime_proc.waitid"]
        pub safe fn waitid(kind: i32, id: i32, options: i32, out: u32) -> i32;
        #[link_name = "runtime_proc.children_cpu_time"]
        pub safe fn children_cpu_time(out: u32) -> i32;
    }
}

/// The import without flags must create the same pipe, including its mode and times.
#[unsafe(export_name = "runtime_proc.pipe")]
pub extern "C" fn pipe(out: u32) -> Done {
    pipe2(out, 0)
}

#[unsafe(export_name = "runtime_proc.pipe2")]
pub extern "C" fn pipe2(out: u32, flags: i32) -> Done {
    match make_pipe(out, flags) {
        Some(made) => finish(Call::Pipe, 0, or_negative(made)),
        None => elsewhere(Call::Pipe, 0, 0, || slow::pipe2(out, flags)),
    }
}
#[inline(always)]
fn make_pipe(out: u32, flags: i32) -> Here<u32> {
    const BYTES: u32 = 8;
    const CLOSES_WITH_EXEC: i32 = 1;
    turns(0);
    if flags & !CLOSES_WITH_EXEC != 0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    let made = once_free(|| kernel::pipe(caller(), flags))?;
    Some(made.map(|ends| {
        out.put_word::<0>(ends & pipe_ends::READS);
        out.put_word::<4>(ends >> pipe_ends::WRITES_SHIFT);
        0
    }))
}

/// The kernel counts in hundredths of a millisecond.
const NS_PER_UNIT: u64 = 10_000;

// Which children it is about has the same numbers in the kernel.
const _: () = assert!(
    WaitId::All as i32 == WaitFor::Any as i32
        && WaitId::Pid as i32 == WaitFor::Pid as i32
        && WaitId::Pgid as i32 == WaitFor::Group as i32
);
#[unsafe(export_name = "runtime_proc.waitid")]
pub extern "C" fn waitid(kind: i32, id: i32, options: i32, out: u32) -> Done {
    match wait(kind, id, options, out) {
        Some(waited) => finish(Call::Wait, 0, or_negative(waited)),
        None => elsewhere(Call::Wait, 0, 0, || slow::waitid(kind, id, options, out)),
    }
}
#[inline(always)]
fn wait(kind: i32, id: i32, options: i32, out: u32) -> Here<u32> {
    /// `siginfo` up to the status, and with the usage behind it.
    const INFO_BYTES: u32 = 20;
    const LONG_INFO_BYTES: u32 = 32;
    turns(0);
    let has_usage = options & wait_option::WUSAGE != 0;
    let info_bytes = if has_usage {
        LONG_INFO_BYTES
    } else {
        INFO_BYTES
    };
    let Some(out) = Span::of(out, info_bytes) else {
        return bad_address();
    };
    let Some(how) = asked(options) else {
        return Some(Err(Errno::EINVAL.into()));
    };
    let tries = Tries::new(Handled::Restarts).for_child();
    let (mut status, mut uid, mut time) = (0, 0, 0);
    let waited = tries.until_over(|_| {
        let (reply, said, user, ran) = registers::wait(kind, id, how);
        (status, uid, time) = (said, user, ran);
        reply
    })?;
    if let Ok(pid) = waited {
        tell(out, pid, status, uid);
        if has_usage {
            out.put_long::<24>(time * NS_PER_UNIT);
        }
    }
    Some(waited.map(|_| 0))
}
/// Translate to `layout::wait_how`, rejecting unknown bits and requests without events.
#[inline(always)]
fn asked(options: i32) -> Option<i32> {
    const KNOWN: i32 = wait_option::EXITED
        | wait_option::STOPPED
        | wait_option::CONTINUED
        | wait_option::NOHANG
        | wait_option::NOWAIT
        | wait_option::WUSAGE;
    let if_asked = |option: i32, bit: i32| if options & option != 0 { bit } else { 0 };
    let events = if_asked(wait_option::EXITED, wait_event::ENDED)
        | if_asked(wait_option::STOPPED, wait_event::STOPPED)
        | if_asked(wait_option::CONTINUED, wait_event::CONTINUED);
    if events == 0 || options & !KNOWN != 0 {
        return None;
    }
    let ways = if_asked(wait_option::NOHANG, wait_how::RETURNS)
        | if_asked(wait_option::NOWAIT, wait_how::KEEPS);
    Some(ways | events << wait_how::EVENTS_SHIFT)
}
/// The fields of `siginfo`. All are 0 when there is no child to tell of yet.
#[inline(always)]
fn tell(out: Span, pid: u32, status: i32, uid: u32) {
    let has_child = pid != 0;
    let (code, value) = if has_child {
        became(status)
    } else {
        (ChildCode::Sent, 0)
    };
    out.put_word::<0>(pid);
    out.put_word::<4>(code as u32);
    out.put_word::<8>(value as u32);
    out.put_word::<12>(uid);
    out.put_word::<16>(if has_child { signal::CHLD as u32 } else { 0 });
}

/// The time of all children that the process has waited for, in nanoseconds. As in Preview 1, an errno is above 0.
#[unsafe(export_name = "runtime_proc.children_cpu_time")]
pub extern "C" fn children_cpu_time(out: u32) -> Done {
    match tell_time(out) {
        Some(told) => finish(Call::ChildrenTime, 0, errno_of(told)),
        None => elsewhere(Call::ChildrenTime, 0, 0, || slow::children_cpu_time(out)),
    }
}
#[inline(always)]
fn tell_time(out: u32) -> Here<()> {
    const BYTES: u32 = size_of::<u64>() as u32;
    turns(0);
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    let told = once_free(|| kernel::children_time(caller()))?;
    Some(told.map(|_| out.put_long::<0>(take_long(0) * NS_PER_UNIT)))
}
