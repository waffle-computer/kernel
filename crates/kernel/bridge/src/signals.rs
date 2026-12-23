//! `sigprocmask`.
use crate::program::{holds, read_long, write};
use crate::*;
use abi::Answer;
use abi::layout::{mask_change, wire};

mod kernel {
    use abi::Reply;
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn mask(caller: u32, change: i32, bits: i32) -> Reply;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "runtime_proc.signal_mask"]
        pub fn signal_mask(how: i32, set: u32, old: u32) -> i32;
    }
}

const READ_ONLY: i32 = -1;
/// The kernel has signals 1 to 31, each at the bit of its number, and at bit 0 the one that `pthread_cancel` sends. A program's
/// mask starts at bit 0 with signal 1.
const CANCEL_BIT: u32 = wire::LIBC_CANCEL as u32 - 1;
const MASK_BYTES: u32 = wire::MASK_BYTES as u32;
#[inline(always)]
fn from_program(set: u64) -> i32 {
    ((set as u32) << 1 | (set >> CANCEL_BIT) as u32 & 1) as i32
}
#[inline(always)]
fn for_program(blocked: u32) -> u64 {
    (blocked >> 1) as u64 | ((blocked & 1) as u64) << CANCEL_BIT
}
/// So many changes may pass before the program has to give way once.
const MASKS_A_TURN: i32 = 256;

#[unsafe(export_name = "runtime_proc.signal_mask")]
pub unsafe extern "C" fn signal_mask(how: i32, set: u32, old: u32) -> i32 {
    let change = if set == 0 {
        READ_ONLY
    } else {
        how & !wire::NO_DISPATCH
    };
    // libc sets that bit when no handler may run. None does here.
    let is_known = set == 0 || (mask_change::BLOCK..=mask_change::SET).contains(&change);
    let made = masks() + 1;
    set_masks(if made < MASKS_A_TURN { made } else { 0 });
    if made < MASKS_A_TURN && is_known && holds(set, MASK_BYTES) && holds(old, MASK_BYTES) {
        let bits = if set == 0 {
            0
        } else {
            from_program(read_long(set))
        };
        let before = kernel::mask(caller(), change, bits);
        if before.answer() == Answer::DONE {
            if old != 0 {
                write(old, for_program(before.value()));
            }
            taken(Call::Mask);
            return 0;
        }
    }
    missed(Call::Mask, 0, 0);
    slow::signal_mask(how, set, old)
}
