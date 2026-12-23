//! What one Worker has to itself in the shared memory: paths and bytes on their way in, results and bytes on their way out, and
//! the paths it remembers. No other Worker reads or writes it, and no program can reach it. A call uses it from its start to its
//! end and leaves nothing in it that a later one relies on, but for the paths, which say themselves how old they are.
use crate::at;
use crate::layout::area;
use crate::table::*;
use core::arch::wasm32::v128;

pub const LONGEST_PATH: u32 = area::LONGEST_PATH;
/// So many bytes go in or out in one step.
pub const STAGE_BYTES: u32 = area::STAGE_BYTES;
const VECTOR: u32 = 16;

#[derive(Clone, Copy)]
pub struct Area(At);
impl Area {
    #[inline(always)]
    pub fn of(worker: u32) -> Area {
        Area(at::areas() + (worker & (area::COUNT - 1)) * area::BYTES)
    }
    /// Results that do not fit into one register, for the function in front of the call to load and return.
    #[inline(always)]
    pub fn out(self) -> At {
        self.0 + area::OUT
    }
    #[inline(always)]
    pub fn path(self) -> At {
        self.0 + area::PATHS
    }
    /// Where bytes wait on their way between a program and the tables. The part beside the program names a place on it by its
    /// distance from the start, which is cut to the size of the stage. It never learns an address.
    #[inline(always)]
    pub fn stage(self) -> At {
        self.0 + area::STAGE
    }
    #[inline(always)]
    pub fn staged(self, offset: u32) -> At {
        self.stage() + (offset & (STAGE_BYTES - 1))
    }
    /// Where the last step of a `read` left the position of its file.
    #[inline(always)]
    pub fn position(self) -> At {
        self.0 + area::POSITION
    }
    /// How long the text on the stage is.
    #[inline(always)]
    pub fn text_end(self) -> At {
        self.0 + area::TEXT_END
    }
    /// A bit for each process that has to be woken once the lock is given back, and whether there are any.
    #[inline(always)]
    pub fn wakes(self) -> At {
        self.0 + area::WAKES
    }
    #[inline(always)]
    pub fn wakes_system(self) -> At {
        self.0 + area::WAKES_SYSTEM
    }
    #[inline(always)]
    pub fn any(self) -> At {
        self.0 + area::ANY_WAKES
    }
    /// The buffer that does not hold the path at `at`.
    #[inline(always)]
    pub fn other_path(self, at: At) -> At {
        let first = self.path();
        if at < first + area::PATH_ROOM {
            first + area::PATH_ROOM
        } else {
            first
        }
    }
    /// Room for one name.
    #[inline(always)]
    pub fn name(self) -> At {
        self.0 + area::NAME
    }
    #[inline(always)]
    pub fn remembered(self, index: u32) -> At {
        self.0 + area::KEPT + index * area::KEPT_BYTES
    }
    /// Plain loads before this are done before the atomic loads after it, also on ARM. A store to a word that only this Worker
    /// writes does that, and costs less than a fence on x86.
    #[inline(always)]
    pub fn settle_loads(self) {
        store(self.fence(), 0);
    }
    /// The word that is written for that.
    #[inline(always)]
    pub fn fence(self) -> At {
        self.0 + area::FENCE
    }

    // What the part beside a program does with the stage

    #[inline(always)]
    pub fn put(self, offset: u32, a: v128, b: v128, c: v128, d: v128) {
        let to = self.staged(offset);
        put_vector(to, a);
        put_vector(to + VECTOR, b);
        put_vector(to + 2 * VECTOR, c);
        put_vector(to + 3 * VECTOR, d);
    }
    #[inline(always)]
    pub fn put_long(self, offset: u32, value: u64) {
        put_long(self.staged(offset), value);
    }
    #[inline(always)]
    pub fn long(self, offset: u32) -> u64 {
        get_long(self.staged(offset))
    }
}
const _: () = assert!(area::COUNT.is_power_of_two() && STAGE_BYTES.is_power_of_two());
// A whole step of the registers may begin at the last byte of the stage. What it writes over then is nobody's.
const _: () = assert!(area::STAGE + STAGE_BYTES + waffle_kernel_abi::REGISTERS <= area::KEPT);
