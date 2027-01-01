//! `pipe2`, `waitid`, which may have to wait for a child, and how long children have run.
use crate::groups::own_group;
use crate::program::{Span, bad_address, take_long};
use crate::turns::{Call, Done, caller, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{errno_of, once_free, or_negative, registers};
use abi::Failure;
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

/// The import without flags must create the same pipe, including its mode and times.
#[unsafe(export_name = "runtime_proc.pipe")]
pub extern "C" fn pipe(out: u32) -> Done {
    pipe2(out, 0)
}

#[unsafe(export_name = "runtime_proc.pipe2")]
pub extern "C" fn pipe2(out: u32, flags: i32) -> Done {
    finish(Call::Pipe, 0, or_negative(make_pipe(out, flags)))
}
#[inline(always)]
fn make_pipe(out: u32, flags: i32) -> Result<u32, Failure> {
    const BYTES: u32 = 8;
    const CLOSES_WITH_EXEC: i32 = 1;
    turns(0);
    if flags & !CLOSES_WITH_EXEC != 0 {
        return Err(Errno::EINVAL.into());
    }
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    let ends = once_free(|| kernel::pipe(caller(), flags))?;
    out.put_word::<0>(ends & pipe_ends::READS);
    out.put_word::<4>(ends >> pipe_ends::WRITES_SHIFT);
    Ok(0)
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
    finish(Call::Wait, 0, or_negative(wait(kind, id, options, out)))
}
#[inline(always)]
fn wait(kind: i32, id: i32, options: i32, out: u32) -> Result<u32, Failure> {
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
        return Err(Errno::EINVAL.into());
    };
    // Another thread can move the process to another group while this one waits. As on Linux, that changes nothing for the wait.
    let id = if kind == WaitId::Pgid as i32 && id == 0 {
        own_group()?
    } else {
        id
    };
    let tries = Tries::new(Handled::Restarts).for_child();
    let (mut status, mut uid, mut time) = (0, 0, 0);
    let pid = tries.until_over(|_| {
        let (reply, said, user, ran) = registers::wait(kind, id, how);
        (status, uid, time) = (said, user, ran);
        reply
    })?;
    tell(out, pid, status, uid);
    if has_usage {
        out.put_long::<24>(time * NS_PER_UNIT);
    }
    Ok(0)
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
    finish(Call::ChildrenTime, 0, errno_of(tell_time(out)))
}
#[inline(always)]
fn tell_time(out: u32) -> Result<(), Failure> {
    const BYTES: u32 = size_of::<u64>() as u32;
    turns(0);
    let Some(out) = Span::of(out, BYTES) else {
        return bad_address();
    };
    once_free(|| kernel::children_time(caller()))?;
    out.put_long::<0>(take_long(0) * NS_PER_UNIT);
    Ok(())
}
