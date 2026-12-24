//! `sigprocmask`.
use crate::program::Span;
use crate::turns::{Call, Done, caller, mask_turns, missed, returns, returns_quietly, taken};
use abi::Numbered;
use abi::layout::{MaskChange, wire};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers a function with this type. It takes numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn mask(caller: u32, change: i32, bits: u32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for this type. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.signal_mask"]
        pub safe fn signal_mask(how: i32, set: u32, old: u32) -> i32;
    }
}

/// The kernel has signals 1 to 31, each at the bit of its number, and at bit 0 the one that `pthread_cancel` sends. A program's
/// mask starts at bit 0 with signal 1.
const CANCEL_BIT: u32 = wire::LIBC_CANCEL as u32 - 1;
const MASK_BYTES: u32 = wire::MASK_BYTES as u32;
#[inline(always)]
fn from_program(set: u64) -> u32 {
    (set as u32) << 1 | (set >> CANCEL_BIT) as u32 & 1
}
#[inline(always)]
fn for_program(blocked: u32) -> u64 {
    (blocked >> 1) as u64 | ((blocked & 1) as u64) << CANCEL_BIT
}

#[unsafe(export_name = "runtime_proc.signal_mask")]
pub extern "C" fn signal_mask(how: i32, set: u32, old: u32) -> Done {
    let result = if change(how, set, old).is_some() {
        taken(Call::Mask);
        wire::SUCCESS
    } else {
        missed(Call::Mask, 0, 0);
        slow::signal_mask(how, set, old)
    };
    if how & wire::NO_DISPATCH == 0 {
        returns(result)
    } else {
        returns_quietly(result)
    }
}
/// `set` and `old` are 0 when the program has none. Nothing when this is for the import that was there before.
#[inline(always)]
fn change(how: i32, set: u32, old: u32) -> Option<()> {
    /// No change: the kernel only tells the mask.
    const READ_ONLY: i32 = -1;
    mask_turns()?;
    let (change, bits) = if set == 0 {
        (READ_ONLY, 0)
    } else {
        // libc sets that bit when no handler may run. None does here.
        let change = MaskChange::from_number(how & !wire::NO_DISPATCH)?;
        (
            change.number(),
            from_program(Span::of(set, MASK_BYTES)?.long::<0>()),
        )
    };
    let out = Span::of(old, MASK_BYTES)?;
    let before = kernel::mask(caller(), change, bits).result().ok()?;
    if old != 0 {
        out.put_long::<0>(for_program(before));
    }
    Some(())
}
