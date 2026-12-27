//! `prlimit`, which is `getrlimit` and `setrlimit` in one.
use crate::program::{Span, bad_address};
use crate::turns::{Call, Done, elsewhere, finish, turns};
use crate::{Here, once_free, or_negative, registers};

/// The import as it was.
mod slow {
    // SAFETY: the program was made for this type. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.prlimit"]
        pub safe fn prlimit(pid: i32, resource: i32, next: u32, old: u32) -> i32;
    }
}

#[unsafe(export_name = "runtime_proc.prlimit")]
pub extern "C" fn prlimit(pid: i32, resource: i32, next: u32, old: u32) -> Done {
    match exchange(pid, resource, next, old) {
        Some(done) => finish(Call::Limit, 0, or_negative(done)),
        None => elsewhere(Call::Limit, 0, 0, || {
            slow::prlimit(pid, resource, next, old)
        }),
    }
}
/// `next` and `old` are 0 when the program has none.
#[inline(always)]
fn exchange(pid: i32, resource: i32, next: u32, old: u32) -> Here<u32> {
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
    if done.is_ok() && old != 0 {
        out.put_long::<0>(soft);
        out.put_long::<8>(hard);
    }
    Some(done)
}
