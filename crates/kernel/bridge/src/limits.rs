//! `prlimit`, which is `getrlimit` and `setrlimit` in one.
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, finish, turns};
use crate::{once_free, or_negative, registers};
use abi::Failure;

#[unsafe(export_name = "runtime_proc.prlimit")]
pub extern "C" fn prlimit(pid: i32, resource: i32, next: u32, old: u32) -> Done {
    let done = exchange(pid, resource, next, old);
    finish(Call::Limit, 0, or_negative(done))
}
/// `next` and `old` are 0 when the program has none.
#[inline(always)]
fn exchange(pid: i32, resource: i32, next: u32, old: u32) -> Result<u32, Failure> {
    /// `struct rlimit`: the soft limit and the hard one, 64 bits each.
    const BYTES: u32 = 16;
    turns(0);
    let (Some(asked), Some(out)) = (Span::of(next, BYTES), Span::of(old, BYTES)) else {
        return bad_address();
    };
    let to = (next != 0).then(|| (asked.long::<0>(), asked.long::<8>()));
    let (mut soft, mut hard) = (0, 0);
    let done = once_free(|| {
        let (answer, was_soft, was_hard) = registers::prlimit(pid, resource, to);
        (soft, hard) = (was_soft, was_hard);
        answer
    })?;
    if old != 0 {
        out.put_long::<0>(soft);
        out.put_long::<8>(hard);
    }
    Ok(done)
}
