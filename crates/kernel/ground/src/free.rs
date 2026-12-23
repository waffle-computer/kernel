//! Free rows of the store's tables. They form a list, and rows past the high mark were never used.
use crate::at;
use crate::change::Change;
use crate::ids::{EntryId, HandleId, InodeId};
use crate::lock::Quiet;
use crate::tables::store::head;
use crate::undo::Marked;
use crate::word::{Named, OrZero, Word};

/// Ids of a table that has such a list.
pub trait Listed: Named + 'static {
    /// The first free row.
    fn list() -> &'static Word<OrZero<Self>>;
    fn high() -> &'static Word<u32>;
    /// How many rows there are.
    fn count() -> u32;
    /// The free row after this one.
    fn next(self) -> &'static Word<OrZero<Self>>;
}
macro_rules! listed {
    ($($Id:ident: $list:ident $high:ident $count:ident $next:ident;)+) => {$(
        impl Listed for $Id {
            #[inline(always)]
            fn list() -> &'static Word<OrZero<$Id>> {
                head().$list()
            }
            #[inline(always)]
            fn high() -> &'static Word<u32> {
                head().$high()
            }
            #[inline(always)]
            fn count() -> u32 {
                at::$count()
            }
            #[inline(always)]
            fn next(self) -> &'static Word<OrZero<$Id>> {
                self.row().$next()
            }
        }
    )+};
}
listed! {
    InodeId: inode_free inode_high inode_count next_free;
    EntryId: entry_free entry_high dentry_count next;
    HandleId: handle_free handle_high handle_count next;
}

/// The next free row, and what taking it changes.
#[derive(Clone, Copy)]
pub struct Free<Id> {
    pub id: Id,
    from: &'static Word<i32>,
    next: i32,
}
impl<Id: Listed> Free<Id> {
    #[inline(always)]
    pub fn find(_: Quiet) -> Option<Free<Id>> {
        if let Some(id) = Id::list().get() {
            return Some(Free {
                id,
                from: Id::list().raw(),
                next: id.next().raw().get(),
            });
        }
        let high = Id::high().raw();
        let number = high.get();
        if number as u32 >= Id::count() {
            return None;
        }
        Id::from_word(number).map(|id| Free {
            id,
            from: high,
            next: number + 1,
        })
    }
    #[inline(always)]
    pub fn note(self, change: &mut Change) {
        change.note(self.from);
    }
    #[inline(always)]
    pub fn take(self, marked: Marked) {
        marked.put(self.from, self.next);
    }
}
/// Whether so many rows are free.
#[inline(always)]
pub fn has_free<Id: Listed>(_: Quiet, count: u32) -> bool {
    let unused = Id::count() - Id::high().get();
    unused >= count || is_listed::<Id>(count - unused)
}
#[inline(always)]
fn is_listed<Id: Listed>(count: u32) -> bool {
    let mut free = Id::list().get();
    for _ in 1..count {
        free = free.and_then(|id| id.next().get());
    }
    free.is_some()
}
