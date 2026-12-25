//! Memory groups: several processes that share one memory, and which part of it each has. A page has this table only when it asks
//! for groups. Whoever makes a call for them looks at [`GroupRowId::count`] first.
use crate::abi::layout::{GroupRowKind, Pinned, group, group_row};
use crate::abi::stored::Stored;
use crate::abi::stored_as;
use crate::at;
use crate::ids::{GroupRowId, MemoryId, Slot};
use crate::rows::{row, row_at};
use crate::word::{Named, OrZero, Word};
use core::num::NonZeroU32;

row! {
    /// What it is depends on its kind. Those of [`GroupRowKind::Memory`], `Pages`, `Area` and `Kept` are the parts of a memory, and
    /// each names the one behind it.
    GroupRow at group_row, group_row::WORDS, aligned 4 {
        used_for: Word<UsedFor> = USED_FOR;
        /// How often it was given back.
        times: Word<u32> = TIMES;
        next: Word<OrZero<GroupRowId>> = NEXT;
        place: Word<Units> = PLACE;
        /// In bytes. What is over of the last unit belongs to it as well.
        length: Word<u32> = LENGTH;
        /// How many members of any group had been lost when this was made.
        made: Word<Loss> = MADE;
        owner: Word<OrZero<Slot>> = OWNER;
        /// Of an area.
        pins: Word<Pinned> = PINS;
        uses: Word<u32> = USES;
        /// Of a memory: how many of its processes are not over, and how many rows it has beside this one.
        members: Word<u32> = MEMBERS;
        rows: Word<u32> = ROWS;
        /// How many of them wait for a word in it, and how many ever began to.
        waiters: Word<u32> = WAITERS;
        turns: Word<u32> = TURNS;
        /// Of a hold or a publication.
        area: Word<OrZero<GroupRowId>> = AREA;
        held: Word<u32> = HELD;
        topic: Word<u32> = TOPIC;
        meta: Word<u32> = META;
    }
}
impl GroupRowId {
    #[inline(always)]
    pub fn row(self) -> &'static GroupRow {
        let mask = GroupRowId::count().saturating_sub(1);
        // SAFETY: `at` says that so many rows are there, a power of two, or at least one when there is no such table.
        unsafe { row_at(at::group_rows(), self.index() & mask) }
    }
    /// How many rows this page has. None when it has no groups.
    #[inline(always)]
    pub fn count() -> u32 {
        at::group_row_count()
    }
}
impl MemoryId {
    /// The row that stands for this memory. It is also the first part, which nobody gets.
    #[inline(always)]
    pub fn group(self) -> GroupRowId {
        GroupRowId::at(self.index())
    }
}

/// The kind of a row, and the memory that it belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct UsedFor {
    pub kind: GroupRowKind,
    pub memory: MemoryId,
}
impl UsedFor {
    pub const NOTHING: UsedFor = UsedFor {
        kind: GroupRowKind::Free,
        memory: MemoryId::at(0),
    };
    pub const RETIRED: UsedFor = UsedFor {
        kind: GroupRowKind::Retired,
        memory: MemoryId::at(0),
    };
}
impl Stored for UsedFor {
    type Bits = i32;
    type Read = Option<UsedFor>;
    type Written = UsedFor;
    #[inline(always)]
    fn read(bits: i32) -> Option<UsedFor> {
        const KIND: i32 = (1 << group::GROUP_KIND_BITS) - 1;
        let kind = GroupRowKind::read(bits & KIND)?;
        let memory = MemoryId::read(bits >> group::GROUP_KIND_BITS);
        Some(UsedFor { kind, memory })
    }
    #[inline(always)]
    fn bits(UsedFor { kind, memory }: UsedFor) -> i32 {
        MemoryId::bits(memory) << group::GROUP_KIND_BITS | GroupRowKind::bits(kind)
    }
}

/// A place in a memory: so many times 64 bytes. Even the end of 4 GiB is less than 2²⁷.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(transparent)]
pub struct Units(pub u32);
impl crate::abi::Small for Units {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}
impl Units {
    const BYTES: u32 = group::UNIT_BYTES as u32;
    pub const PAGE: Units = Units::for_bytes(group::PAGE_BYTES as u32);
    /// Whoever finds no place beside its own begins at a multiple of this.
    pub const STRIDE: Units = Units::for_bytes(group::STRIDE_BYTES as u32);
    /// Where the page with this number begins.
    #[inline(always)]
    pub fn at_page(page: u32) -> Units {
        Units(page.wrapping_mul(Units::PAGE.0))
    }
    #[inline(always)]
    pub fn page(self) -> u32 {
        self.0 / Units::PAGE.0
    }
    /// As many as these bytes need.
    #[inline(always)]
    pub const fn for_bytes(bytes: u32) -> Units {
        Units(bytes.div_ceil(Units::BYTES))
    }
    /// The place so many bytes behind this one.
    #[inline(always)]
    pub fn behind(self, bytes: u32) -> Units {
        Units(self.0.wrapping_add(Units::for_bytes(bytes).0))
    }
    /// The next multiple of `step`, which is not 0.
    #[inline(always)]
    pub fn up_to(self, step: Units) -> Units {
        Units(self.0.next_multiple_of(step.0.max(1)))
    }
}

/// Which loss of a member something is, counted from 1, or how many there had been.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(transparent)]
pub struct Loss(u32);
impl Loss {
    pub const NONE: Loss = Loss(0);
    pub const FIRST: Loss = Loss(1);
    pub const SECOND: Loss = Loss(2);
    /// Nothing after the last number. Then all losses get new ones.
    #[inline(always)]
    pub fn next(self) -> Option<Loss> {
        if self.0 < group::MOST_LOSSES as u32 {
            Some(Loss(self.0 + 1))
        } else {
            None
        }
    }
}
stored_as! {
    Units: i32, |bits: i32| Units(bits as u32), |units: Units| units.0 as i32;
    Loss: i32, |bits: i32| Loss(bits as u32), |loss: Loss| loss.0 as i32;
}

/// The Worker in which the program of a member runs. No two have one number.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct RunnerId(NonZeroU32);
impl RunnerId {
    #[inline(always)]
    pub fn number(self) -> u32 {
        self.0.get()
    }
    /// The one after `last`. After 2³² they begin again, when the first of them is long gone.
    #[inline(always)]
    pub fn after(last: Option<RunnerId>) -> RunnerId {
        let next = last.and_then(|RunnerId(number)| number.checked_add(1));
        RunnerId(next.unwrap_or(NonZeroU32::MIN))
    }
}
impl Named for RunnerId {
    #[inline(always)]
    fn from_word(word: i32) -> Option<RunnerId> {
        NonZeroU32::new(word as u32).map(RunnerId)
    }
    #[inline(always)]
    fn word(self) -> i32 {
        self.0.get() as i32
    }
}

/// What a program calls an area or a publication. It never means another one, because the row says how often it was given back.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Handle(pub u32);
impl Handle {
    #[inline(always)]
    pub fn of(id: GroupRowId) -> Handle {
        Handle(id.row().times().get() << group::GROUP_ROW_BITS | id.index())
    }
    /// The row that it names, if it still does.
    #[inline(always)]
    pub fn row(self) -> Option<GroupRowId> {
        const ROW: u32 = (1 << group::GROUP_ROW_BITS) - 1;
        let index = self.0 & ROW;
        let id = GroupRowId::at(index);
        if index < GroupRowId::count() && Handle::of(id) == self {
            Some(id)
        } else {
            None
        }
    }
}
