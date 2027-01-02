//! Pages that a Worker has taken for a long write. The program's bytes go into them without the lock, and a later change puts them
//! into the file. Until then no file has them, so only a [`HeldPage`] leads there, and that is no [`PageId`] yet.
//!
//! They follow each other by the word `again`, from a word in the head for each Worker and for the page itself. A Worker that ends in
//! between leaves them there, and whoever buries it gives them back.
//!
//! The disk Worker takes pages for the table of a directory in the same way, and for its answers to those who list one. It has a word of its
//! own for each of these.
use crate::bytes::Bytes;
use crate::ids::{InodeId, Owner, PageId};
use crate::layout::page_state;
use crate::lock::{Locked, Outside, Quiet};
use crate::rows::Cut;
use crate::tables::area::Area;
use crate::tables::store::{PAGE_WORDS, PageRow, Place, head, page_count};
use crate::word::{Named, OrZero, Word};

/// A page that this Worker has, and no file yet. Of its row nobody relies on more than the state, so the rest is filled in
/// without being written down.
#[derive(Clone, Copy)]
pub struct HeldPage(PageId);
impl HeldPage {
    #[inline(always)]
    pub fn next(self) -> Option<HeldPage> {
        self.0.row().again().get().map(HeldPage)
    }
    /// For whoever fills it from JavaScript.
    #[inline(always)]
    pub fn number(self) -> u32 {
        self.0.number()
    }
    #[inline(always)]
    pub fn bytes(self) -> &'static Bytes {
        self.0.bytes()
    }
    /// The same as words, for what a change has to be able to take back.
    #[inline(always)]
    pub fn words(self) -> &'static [Word<Place>; PAGE_WORDS as usize] {
        self.0.map()
    }
    /// It is still on the list for the disk, from when a file had it.
    #[inline(always)]
    pub fn is_on_list(self) -> bool {
        self.0.row().state().get() & page_state::DIRTY != 0
    }
    /// The page is for this place of a file from here on, and `next_dirty` is what follows it on the list for the disk if it
    /// goes there now.
    #[inline(always)]
    pub fn give_to(
        self,
        locked: Locked,
        inode: InodeId,
        index: u32,
        state: i32,
        next_dirty: Option<i32>,
    ) -> PageId {
        let row = self.0.row();
        locked.set(row.state(), state);
        row.inode().put(Some(inode));
        row.index().put(index as i32);
        row.place().put(0);
        row.used().put(0);
        if let Some(next) = next_dirty {
            row.next_dirty().put(next);
        }
        self.0
    }
    /// JavaScript begins to copy into this page. `from` says where, counted from the start of the first page of the Worker.
    #[inline(always)]
    pub fn begin_copy(self, area: &Area, from: u32) {
        area.held_from().put(from);
        area.copied().put(0);
        area.copy_to().put(Some(self.0));
    }
}

/// Where the pages of a Worker or of the page itself begin.
#[inline(always)]
fn first_of(worker: Owner) -> &'static Word<OrZero<PageId>> {
    head().held().at(worker.index())
}
/// Whether this Worker has any. No other one changes that as long as it lives.
#[inline(always)]
pub fn has_held(worker: Owner) -> bool {
    first_of(worker).get().is_some()
}
#[inline(always)]
pub fn first_held(_: Locked, worker: Owner) -> Option<HeldPage> {
    first_of(worker).get().map(HeldPage)
}
/// The same without the lock. No other Worker changes this as long as this one lives.
#[inline(always)]
pub fn my_first(_: &mut Outside, worker: Owner) -> Option<HeldPage> {
    first_of(worker).get().map(HeldPage)
}
/// All of them have gone to a file or were given back.
#[inline(always)]
pub fn hold_none(locked: Locked, worker: Owner) {
    locked.set(first_of(worker), None);
}

/// Takes so many free pages for the table of a directory. Answers the first, or nothing when there are fewer. The disk Worker has none
/// for a table before.
#[inline(always)]
pub fn hold_for_table(locked: Locked, count: u32) -> Option<HeldPage> {
    let chain = Chain::of_free(locked, count)?;
    locked.set(head().away_first(), chain.first);
    chain.first.map(HeldPage)
}
#[inline(always)]
pub fn first_for_table(_: Locked) -> Option<HeldPage> {
    head().away_first().get().map(HeldPage)
}
/// All of them have gone to a directory or were given back.
#[inline(always)]
pub fn hold_none_for_table(locked: Locked) {
    locked.set(head().away_first(), None);
}

/// The same for an answer. Its pages come before those of the other ones.
#[inline(always)]
pub fn hold_for_answer(locked: Locked, count: u32) -> Option<HeldPage> {
    let chain = Chain::of_free(locked, count)?;
    let first = head().answers_first();
    if let Some(last) = chain.last {
        locked.set(last.row().again(), first.get());
    }
    locked.set(first, chain.first);
    chain.first.map(HeldPage)
}
#[inline(always)]
pub fn first_answer(_: Quiet) -> Option<HeldPage> {
    head().answers_first().get().map(HeldPage)
}
/// The pages of those answers that are `over` are free again. Answers how many others there are.
#[inline(always)]
pub fn end_answers(locked: Locked, over: impl Fn(HeldPage) -> bool) -> u32 {
    let mut unused = Unused::NONE;
    let mut link = head().answers_first();
    let mut left = 0;
    while let Some(page) = link.get() {
        let again = page.row().again();
        if !over(HeldPage(page)) {
            left += 1;
            link = again;
            continue;
        }
        locked.set(link, again.get());
        unused.add_held(locked, HeldPage(page));
    }
    unused.end(locked);
    left
}
/// The pages that are kept for answers begin with this one from here on, or there are none.
#[inline(always)]
pub fn keep_for_answers(locked: Locked, first: Option<HeldPage>) {
    locked.set(head().answers_kept(), first.map(|HeldPage(page)| page));
}
#[inline(always)]
pub fn first_kept(_: Quiet) -> Option<HeldPage> {
    head().answers_kept().get().map(HeldPage)
}

/// Pages of files in memory while the disk Worker copies their bytes. They follow each other in its place as those that it holds, but
/// each still has its file, and is frozen. So whoever ends a lost one finds them too.
#[derive(Clone, Copy)]
pub struct Aside(Option<PageId>);
impl Aside {
    pub const NONE: Aside = Aside(None);
    /// It comes behind all others.
    #[inline(always)]
    pub fn add(&mut self, locked: Locked, page: PageId) {
        let last = self.0;
        locked.set(page.row().state(), page_state::FROZEN);
        locked.set(page.row().again(), None);
        let before = last.map_or(first_of(Owner::DISK), |last| last.row().again());
        locked.set(before, Some(page));
        self.0 = Some(page);
    }
}
/// The first page of these, which is none of them from then on.
#[inline(always)]
pub fn next_aside(locked: Locked) -> Option<PageId> {
    let first = first_of(Owner::DISK);
    let page = first.get()?;
    if page.row().state().get() & page_state::FROZEN == 0 {
        return None;
    }
    locked.set(first, page.row().again().get());
    Some(page)
}

/// Which pages to take.
#[derive(Clone, Copy)]
pub struct Wanted {
    pub count: u32,
    /// With fewer than that the caller can't do anything.
    pub least: u32,
    /// Whether they may still be on the list for the disk, so only a file that goes there can have them.
    pub may_be_on_list: bool,
    /// So many free ones have to stay.
    pub left: u32,
    /// So many of those it takes too, when there are fewer than `least` without them.
    pub may_take: u32,
}
/// What [`hold`] has taken.
#[derive(Clone, Copy)]
pub struct Held {
    pub count: u32,
    /// So many of them were free.
    pub fresh: u32,
}
/// Takes pages in the order in which single ones would be taken, those first that the disk waits for although no file has them.
/// They are as many as there are when that is fewer than wanted, and none when it is fewer than `least`. This Worker has none
/// before.
#[inline(always)]
pub fn hold(locked: Locked, wanted: Wanted) -> Option<Held> {
    let mut chain = Chain::new(locked);
    if wanted.may_be_on_list {
        chain.take_again(locked, wanted.count);
    }
    let pages_left = head().pages_left();
    let free = |left: u32| pages_left.get().saturating_sub(left as i32).max(0) as u32;
    let least = wanted.least.saturating_sub(chain.count);
    let fresh = free(wanted.left)
        .max(least.min(free(wanted.left - wanted.may_take)))
        .min(wanted.count - chain.count);
    let count = chain.count + fresh;
    if count < wanted.least {
        return None;
    }
    if fresh > 0 {
        chain.take_free(locked, count)?;
        locked.set(pages_left, pages_left.get() - fresh as i32);
    }
    chain.end(locked);
    Some(Held { count, fresh })
}
/// The pages that were taken so far.
#[derive(Clone, Copy)]
struct Chain {
    first: Option<PageId>,
    last: Option<PageId>,
    count: u32,
}
impl Chain {
    #[inline(always)]
    fn new(_: Locked) -> Chain {
        Chain {
            first: None,
            last: None,
            count: 0,
        }
    }
    /// So many free ones, or nothing when there are fewer.
    #[inline(always)]
    fn of_free(locked: Locked, count: u32) -> Option<Chain> {
        let pages_left = head().pages_left();
        if pages_left.get() < count as i32 {
            return None;
        }
        let mut chain = Chain::new(locked);
        chain.take_free(locked, count)?;
        locked.set(pages_left, pages_left.get() - count as i32);
        Some(chain)
    }
    /// Those that lead a list are linked already.
    #[inline(always)]
    fn take_again(&mut self, locked: Locked, count: u32) {
        let list = head().page_again();
        self.first = list.get();
        let mut next = self.first;
        while self.count < count
            && let Some(page) = next
        {
            let row = page.row();
            locked.set(row.state(), page_state::DIRTY | page_state::HELD);
            row.inode().put(None);
            next = row.again().get();
            self.last = Some(page);
            self.count += 1;
        }
        if let Some(last) = self.last {
            locked.set(list, next);
            // The list needs it again if this is taken back.
            locked.set(last.row().again(), None);
        }
    }
    /// From the list of free ones, and then from those that were never used.
    #[inline(always)]
    fn take_free(&mut self, locked: Locked, count: u32) -> Option<()> {
        let list = head().page_free();
        let mut next = list.get();
        while self.count < count
            && let Some(page) = next
        {
            next = page.row().next().get();
            self.add(page);
        }
        locked.set(list, next);
        if self.count == count {
            return Some(());
        }
        let high = head().page_high();
        let end = high.get() + (count - self.count);
        if end > page_count() {
            return None;
        }
        for number in high.get()..end {
            self.add(PageId::from_word(number as i32)?);
        }
        locked.set(high, end);
        Some(())
    }
    /// A free page is free again after an undo, whatever its row says then.
    #[inline(always)]
    fn add(&mut self, page: PageId) {
        let row: &PageRow = page.row();
        row.state().put(page_state::HELD);
        row.inode().put(None);
        row.again().put(None);
        match self.last {
            Some(last) => last.row().again().put(Some(page)),
            None => self.first = Some(page),
        }
        self.last = Some(page);
        self.count += 1;
    }
    #[inline(always)]
    fn end(self, locked: Locked) {
        locked.set(first_of(locked.worker()), self.first);
    }
}

/// Pages that one change takes away from a file. They go in front of the lists in the head at its end, the first of them first.
/// So pages that lay in a row do so again, and none is taken again by the same change, which would write over what an undo needs.
#[derive(Clone, Copy)]
pub struct Unused {
    free: List,
    again: List,
}
#[derive(Clone, Copy)]
struct List {
    first: Option<PageId>,
    last: Option<PageId>,
    count: u32,
}
impl List {
    const NONE: List = List {
        first: None,
        last: None,
        count: 0,
    };
    /// Nobody looks at the word that leads on in a page that is in a file. But the same change may have taken the page from this very
    /// list, for a file that ended within one that the disk Worker is at, and an undo puts it back there with what follows it.
    #[inline(always)]
    fn add(
        &mut self,
        locked: Locked,
        page: PageId,
        link: impl Fn(&PageRow) -> &Word<OrZero<PageId>>,
    ) {
        match self.last {
            Some(last) => locked.set(link(last.row()), Some(page)),
            None => self.first = Some(page),
        }
        self.last = Some(page);
        self.count += 1;
    }
    #[inline(always)]
    fn end(
        self,
        locked: Locked,
        list: &Word<OrZero<PageId>>,
        link: impl Fn(&PageRow) -> &Word<OrZero<PageId>>,
    ) {
        if let Some(last) = self.last {
            locked.set(link(last.row()), list.get());
            locked.set(list, self.first);
        }
    }
}
impl Unused {
    pub const NONE: Unused = Unused {
        free: List::NONE,
        again: List::NONE,
    };
    /// A page of a volume that is counted elsewhere. One that the disk Worker is at stays with it.
    #[inline(always)]
    pub fn add(&mut self, locked: Locked, page: PageId) {
        let row = page.row();
        let state = row.state().get();
        if state == 0 {
            locked.set(row.place(), 0);
            self.free.add(locked, page, PageRow::next);
            return;
        }
        locked.set(row.state(), state | page_state::DROPPED);
        if state & page_state::DIRTY != 0 {
            self.again.add(locked, page, PageRow::again);
        }
    }
    /// The same for a page that no file has got. An undo needs the word that leads on from it.
    #[inline(always)]
    pub fn add_held(&mut self, locked: Locked, page: HeldPage) {
        let HeldPage(page) = page;
        let row = page.row();
        locked.set(row.again(), None);
        if row.state().get() & page_state::DIRTY != 0 {
            locked.set(row.state(), page_state::DIRTY | page_state::DROPPED);
            self.again.add(locked, page, PageRow::again);
        } else {
            locked.set(row.state(), 0);
            self.free.add(locked, page, PageRow::next);
        }
    }
    #[inline(always)]
    pub fn end(self, locked: Locked) {
        self.free.end(locked, head().page_free(), PageRow::next);
        self.again.end(locked, head().page_again(), PageRow::again);
        if self.free.count > 0 {
            locked.add(head().pages_left(), self.free.count as i32);
        }
    }
}
