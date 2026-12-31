//! `epoll_create1`, `epoll_ctl` and `epoll_pwait`.
use crate::events::make;
use crate::program::{Span, bad_address};
use crate::signals::Masked;
use crate::turns::{Call, Done, caller, elsewhere, finish, turns};
use crate::waits::{Handled, Tried, Tries, deadline};
use crate::{Here, host, once_free, or_negative};
use abi::layout::{EpollControl, Errno, FileKind, record, step};
use abi::{Numbered, Reply};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn epoll_control(
            caller: u32,
            epoll: i32,
            how: i32,
            fd: i32,
            events: i32,
            data: u64,
        ) -> Answer;
        pub safe fn epoll_wait(caller: u32, epoll: i32, most: u32, how: u32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.epoll_create1"]
        pub safe fn epoll_create1(flags: i32) -> i32;
        #[link_name = "runtime_proc.epoll_ctl"]
        pub safe fn epoll_ctl(epoll: i32, how: i32, fd: i32, event: u32) -> i32;
        #[link_name = "runtime_proc.epoll_pwait"]
        pub safe fn epoll_pwait(
            epoll: i32,
            events: u32,
            most: i32,
            timeout: i64,
            mask: u32,
            count: u32,
        ) -> i32;
    }
}

/// `struct epoll_event`: its bits, and from byte 8 on what the program wants to hear with it.
const EVENT_BYTES: u32 = record::EVENT_BYTES;

#[unsafe(export_name = "runtime_proc.epoll_create1")]
pub extern "C" fn epoll_create1(flags: i32) -> Done {
    make(Call::EpollCreate, FileKind::Epoll, 0, flags, || {
        slow::epoll_create1(flags)
    })
}
#[unsafe(export_name = "runtime_proc.epoll_ctl")]
pub extern "C" fn epoll_ctl(epoll: i32, how: i32, fd: i32, event: u32) -> Done {
    match control(epoll, how, fd, event) {
        Some(made) => finish(Call::EpollCtl, 0, or_negative(made)),
        None => elsewhere(Call::EpollCtl, 0, 0, || {
            slow::epoll_ctl(epoll, how, fd, event)
        }),
    }
}
#[inline(always)]
fn control(epoll: i32, how: i32, fd: i32, event: u32) -> Here<u32> {
    turns(0);
    let (events, data) = if how == EpollControl::Del.number() {
        (0, 0)
    } else {
        let Some(event) = Span::of(event, EVENT_BYTES).and_then(Span::unless_at_zero) else {
            return bad_address();
        };
        (event.word::<0>() as i32, event.long::<8>())
    };
    once_free(|| kernel::epoll_control(caller(), epoll, how, fd, events, data))
}

/// `timeout` is in nanoseconds, and below 0 for as long as it takes. `count` is where the number of events goes.
#[unsafe(export_name = "runtime_proc.epoll_pwait")]
pub extern "C" fn epoll_pwait(
    epoll: i32,
    events: u32,
    most: i32,
    timeout: i64,
    mask: u32,
    count: u32,
) -> Done {
    match wait(epoll, events, most, timeout, mask, count) {
        Some(waited) => finish(Call::EpollWait, 0, or_negative(waited)),
        None => elsewhere(Call::EpollWait, 0, 0, || {
            slow::epoll_pwait(epoll, events, most, timeout, mask, count)
        }),
    }
}
#[inline(always)]
fn wait(epoll: i32, events: u32, most: i32, timeout: i64, mask: u32, count: u32) -> Here<u32> {
    const NS_PER_MS: f64 = 1e6;
    turns(0);
    if most <= 0 {
        return Some(Err(Errno::EINVAL.into()));
    }
    let most = most as u32;
    let room = most
        .checked_mul(EVENT_BYTES)
        .and_then(|bytes| Span::of(events, bytes));
    let (Some(mut events), Some(count)) = (room, Span::of(count, size_of::<u32>() as u32)) else {
        return bad_address();
    };
    let _masked = match Masked::at(mask)? {
        Ok(masked) => masked,
        Err(failure) => return Some(Err(failure)),
    };
    let time = if timeout < 0 {
        f64::INFINITY
    } else {
        timeout as f64 / NS_PER_MS
    };
    let told = wait_up_to(time, |how| kernel::epoll_wait(caller(), epoll, most, how))?;
    Some(told.map(|told| {
        events.split_off(told * EVENT_BYTES).take_from_stage(0);
        count.put_word::<0>(told);
        0
    }))
}
/// Makes a call that answers 0 when it has found nothing, and that waits so many milliseconds for something. A call that finds
/// something at once, or that doesn't wait, never asks what time it is. That takes as long as the rest of it.
#[inline(always)]
fn wait_up_to(time: f64, mut make: impl FnMut(u32) -> Reply) -> Here<u32> {
    let mut may_wait = time == f64::INFINITY;
    let mut tries = Tries::new(Handled::Ends);
    if !may_wait {
        tries = tries.saying(step::LATE);
    }
    loop {
        let found = match tries.after(make(tries.how())) {
            Tried::Done(found) => found,
            Tried::Again => continue,
            Tried::Failed(failure) => return Some(Err(failure)),
            Tried::NotHere => return None,
        };
        if found > 0 || may_wait || time <= 0.0 {
            return Some(Ok(found));
        }
        may_wait = true;
        // A short time may be over by now, and the wait still has to see a signal that has come.
        let until = deadline(host::now() + time, time);
        tries = Tries::new(Handled::Ends).until_after_a_look(until);
    }
}
