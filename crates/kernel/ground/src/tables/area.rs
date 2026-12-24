//! What one Worker has to itself in the shared memory: paths and bytes on their way in, results and bytes on their way out, and
//! the paths it remembers. No other Worker reads or writes it, and no program can reach it. A call uses it from its start to its
//! end and leaves nothing in it that a later one relies on, but for the paths, which say themselves how old they are.
use crate::abi::layout::{Errno, area, kept, kernel};
use crate::abi::stored::Stored;
use crate::abi::times::{Milliseconds, Moment};
use crate::abi::{Answer, Numbered, REGISTERS, Refusal};
use crate::at;
use crate::bytes::Bytes;
use crate::ids::{EntryId, InodeId, InotifyId, WorkerId};
use crate::rows::{piece, row, row_at};
use crate::tables::processes::{Gid, Uid};
use crate::word::{Named, OrZero, Own};

pub const LONGEST_PATH: u32 = area::LONGEST_PATH;
/// So many bytes go in or out in one step.
pub const STAGE_BYTES: u32 = area::STAGE_BYTES;
const _: () = assert!(STAGE_BYTES.is_power_of_two() && area::COUNT == WorkerId::MOST);
// A whole step of the registers may begin at the last byte of the stage. What it writes over then is nobody's.
const _: () = assert!(area::STAGE + STAGE_BYTES + REGISTERS <= area::KEPT);

row! {
    Area at area, area::BYTES, aligned 8 {
        /// Results that do not fit into one register, for the function in front of the call to load and return.
        out: Found = OUT;
        reply: [Own<i32>; 4] = OUT;
        /// See `settle_loads`.
        fence: Own<i32> = FENCE;
        /// Where the last step of a `read` left the position of its file. A read that waits takes it along, because others read
        /// meanwhile.
        position: Own<f64> = POSITION;
        /// How long the text on the stage is.
        text_end: Own<u32> = TEXT_END;
        /// What comes with the answers `LOOK_AT` and `LIMITED`.
        look_at: Own<Moment> = LOOK_AT;
        limit: Own<Milliseconds> = LIMIT;
        /// A bit for each process that has to be woken once the lock is given back, and whether there are any.
        wakes: [Own<u32>; kernel::MASK_WORDS as usize] = WAKES;
        wakes_system: Own<bool> = WAKES_SYSTEM;
        wakes_listeners: Own<bool> = WAKES_LISTENERS;
        wakes_watchers: [Own<u32>; InotifyId::WORDS] = WAKES_WATCHERS;
        has_wakes: Own<bool> = ANY_WAKES;
        /// Hints: under which name a directory was found the last time.
        named: [Own<OrZero<EntryId>>; area::NAMES_KEPT as usize] = NAMED;
        /// A call has found the lock taken. Its turn counts when it has given the lock back.
        has_waited: Own<bool> = HAS_WAITED;
    }
}
impl WorkerId {
    #[inline(always)]
    pub fn area(self) -> &'static Area {
        // SAFETY: a page tells where it has put `COUNT` of these, and the number of a Worker is below that.
        unsafe { row_at(at::areas(), self.index()) }
    }
}
impl Area {
    /// Where bytes wait on their way between a program and the tables. The part beside the program names a place on it by its
    /// distance from the start. It never learns an address.
    #[inline(always)]
    pub fn stage(&self) -> &Bytes {
        piece(self, area::STAGE, STAGE_BYTES)
    }
    /// 64 bytes of the stage. The place is cut to its size.
    #[inline(always)]
    pub fn staged(&self, offset: u32) -> &Bytes {
        piece(self, area::STAGE + (offset & (STAGE_BYTES - 1)), REGISTERS)
    }
    /// From a place on the stage or at its end to where this Worker's kept paths begin.
    #[inline(always)]
    pub(crate) fn behind_stage(&self, from: u32) -> &Bytes {
        piece(self, area::STAGE + from, area::KEPT - area::STAGE - from)
    }
    #[inline(always)]
    pub fn path(&self, side: Side) -> &Bytes {
        let first = match side {
            Side::First => area::PATHS,
            Side::Second => area::PATHS + area::PATH_ROOM,
        };
        piece(self, first, area::PATH_ROOM)
    }
    /// Keeps `bytes` bytes of a path apart as a name, because a walk uses both paths.
    #[inline(always)]
    pub fn keep_name(&self, side: Side, from: u32, bytes: u32) -> &Bytes {
        let name = piece(self, area::NAME, area::PATHS - area::NAME).part(0, bytes);
        name.take_quietly(self.path(side).part(from, bytes));
        name
    }
    /// Copies `bytes` bytes of the other path to `to` in the one of `side`.
    #[inline(always)]
    pub fn take_rest(&self, side: Side, to: u32, from: u32, bytes: u32) {
        let rest = self.path(side.other()).part(from, bytes);
        self.path(side).part(to, bytes).take_quietly(rest);
    }
    /// A path that this Worker remembers. The number is cut to how many there are.
    #[inline(always)]
    pub fn kept(&self, index: u32) -> &Kept {
        const COUNT: u32 = 1 << area::KEPT_BITS;
        const { assert!(area::KEPT + COUNT * area::KEPT_BYTES <= area::WAKES) };
        // SAFETY: the check above says that all of them are inside this area, and the number is below `COUNT`.
        unsafe {
            row_at(
                core::ptr::from_ref(self) as u32 + area::KEPT,
                index & (COUNT - 1),
            )
        }
    }
}
/// Two paths can be worked on: a link is put together with what is left of the path in the one that is free.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Side {
    First,
    Second,
}
impl Side {
    #[inline(always)]
    pub fn other(self) -> Side {
        match self {
            Side::First => Side::Second,
            Side::Second => Side::First,
        }
    }
}

row! {
    /// A path that was asked for before, and what came of it.
    Kept at kept, area::KEPT_BYTES, aligned 8 {
        version: Own<i32> = VERSION;
        start: Own<OrZero<InodeId>> = START;
        /// How long the path is, or 0 for nothing here.
        length: Own<u32> = LENGTH;
        /// Whether it holds when links are not followed, and when they are.
        holds: Own<u32> = HOLDS;
        led: Own<Led> = INO;
        uid: Own<Uid> = UID;
        gid: Own<Gid> = GID;
        /// The sequence word of the inode when `found` was read.
        seq: Own<i32> = SEQ;
        found: Found = FOUND;
    }
}
impl Kept {
    #[inline(always)]
    pub fn path(&self) -> &Bytes {
        piece(self, kept::PATH, kept::FOUND - kept::PATH)
    }
}
/// Where a path led.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Led {
    To(InodeId),
    Nowhere(Errno),
}
impl Stored for Led {
    type Bits = i32;
    /// Nothing before anything was remembered.
    type Read = Option<Led>;
    type Written = Led;
    #[inline(always)]
    fn read(bits: i32) -> Option<Led> {
        match InodeId::from_word(bits) {
            Some(inode) => Some(Led::To(inode)),
            None => Errno::from_number(bits.wrapping_neg()).map(Led::Nowhere),
        }
    }
    #[inline(always)]
    fn bits(led: Led) -> i32 {
        match led {
            Led::To(inode) => inode.word(),
            Led::Nowhere(errno) => -errno.number(),
        }
    }
}

mod found {
    pub const FILE: u32 = 0;
    pub const MODE: u32 = 4;
    pub const UID: u32 = 8;
    pub const GID: u32 = 12;
    pub const LINKS: u32 = 16;
    pub const DEVICE: u32 = 20;
    pub const SIZE: u32 = 24;
    pub const ACCESSED: u32 = 32;
    pub const MODIFIED: u32 = 40;
    pub const CHANGED: u32 = 48;
    pub const BYTES: u32 = 56;
}
row! {
    /// What `stat` tells, in the order in which it is returned.
    Found at found, found::BYTES, aligned 8 {
        file: Own<i32> = FILE;
        /// The volume, the type and the permissions, from the top.
        mode: Own<u32> = MODE;
        uid: Own<Uid> = UID;
        gid: Own<Gid> = GID;
        links: Own<u32> = LINKS;
        device: Own<u32> = DEVICE;
        size: Own<i64> = SIZE;
        accessed: Own<i64> = ACCESSED;
        modified: Own<i64> = MODIFIED;
        changed: Own<i64> = CHANGED;
    }
}
const _: () =
    assert!(found::BYTES <= area::FENCE && kept::FOUND + found::BYTES <= area::KEPT_BYTES);
/// Something that a function in front of a call loads from the Worker's area and returns in registers, see `lib.rs` of the core. A
/// negative one is an answer instead.
#[derive(Clone, Copy)]
#[repr(transparent)]
#[must_use]
pub struct Loaded(i32);
impl From<&'static Bytes> for Loaded {
    #[inline(always)]
    fn from(bytes: &'static Bytes) -> Loaded {
        Loaded(bytes.place() as i32)
    }
}
impl From<&'static [Own<i32>; 4]> for Loaded {
    #[inline(always)]
    fn from(reply: &'static [Own<i32>; 4]) -> Loaded {
        Loaded(reply.as_ptr() as i32)
    }
}
impl From<Result<&'static Found, Refusal>> for Loaded {
    #[inline(always)]
    fn from(result: Result<&'static Found, Refusal>) -> Loaded {
        match result {
            Ok(found) => Loaded(core::ptr::from_ref(found) as i32),
            Err(refusal) => Loaded(Answer::from(refusal).number()),
        }
    }
}
