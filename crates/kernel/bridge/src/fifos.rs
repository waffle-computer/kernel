//! The second half of an `open` that is on a FIFO: it waits until somebody has opened the other end.
#[cfg(feature = "lane")]
use crate::host;
use crate::turns::caller;
use crate::waits::{Handled, Tries};
use crate::{Here, or_negative};
use abi::layout::{Errno, step};
use abi::{Answer, HALF_OPEN, RefusalOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn finish_open(caller: u32, closes_with_exec: u32) -> Reply;
    }
}

/// The descriptor that the program gets. `open` opens the file, and does so once more when a handler ran while this waited.
#[inline(always)]
pub fn whole(mut open: impl FnMut() -> Here<u32>) -> Here<u32> {
    loop {
        let half = match kept() {
            Some(half) => half,
            None => match open()? {
                Ok(half @ HALF_OPEN..) => half,
                opened => return Some(opened),
            },
        };
        if leaves(half) {
            return Some(Err(Errno::EINTR.into()));
        }
        match finish(half - HALF_OPEN).result() {
            Ok(fd) => return Some(Ok(fd)),
            Err(RefusalOf::Errno(failure)) => return Some(Err(failure)),
            Err(RefusalOf::NotHere | RefusalOf::Busy) => {}
        }
    }
}
/// What an earlier try of this call has opened, see [`leaves`].
#[inline(always)]
fn kept() -> Option<u32> {
    #[cfg(feature = "lane")]
    let half = Some(host::kept_open()).filter(|half| *half >= HALF_OPEN);
    #[cfg(not(feature = "lane"))]
    let half = None;
    half
}
/// Whether this try ends here because it can't wait. The next one, which can, goes on with the open file: opened twice, others would
/// see an end that is there and goes away again.
#[inline(always)]
fn leaves(_half: u32) -> bool {
    #[cfg(feature = "lane")]
    let is_left = host::leaves_open(_half);
    #[cfg(not(feature = "lane"))]
    let is_left = false;
    is_left
}
/// The thread keeps the open file, so it lets go of that when this ends without a descriptor. `NotHere` when a handler already has.
#[inline(never)]
fn finish(closes_with_exec: u32) -> Answer {
    let tries = Tries::new(Handled::Restarts).saying(step::MORE);
    let met = tries.until_over(|_| kernel::finish_open(caller(), closes_with_exec));
    met.map_or(Answer::from(RefusalOf::NotHere), |met| {
        Answer::from_number(or_negative(met))
    })
}
