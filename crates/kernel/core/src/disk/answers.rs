//! Only some names of a directory are in memory when it has a table, see `away`. So the disk Worker says what a listing of it shows, and
//! here is where that lies until the call that has asked has read it.
//!
//! It is in pages of the cache that are the disk Worker's. Nobody else takes one or gives one back. They are on a list that begins in the
//! head, and each says in its first words for which question it is. Whoever has read its answer says so in the row of its question, as
//! with the pages of a file, see `kept`. An answer that nobody waits for goes as soon as the disk Worker needs a page.
//!
//! Some pages are kept for an answer as long as there is a table. They have a place of their own in the head, and never leave it.
use super::kept::is_answer_awaited;
use super::{Done, WORD, begin};
use crate::calls::Caller;
use abi::layout::{dirent, store};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::bytes::Bytes;
use ground::held_pages::{
    HeldPage, Unused, end_answers, first_answer, first_kept, hold_for_answer, keep_for_answers,
};
use ground::ids::{InodeId, Owner, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::store::PAGE_BYTES;
use ground::word::Word;

const LOAD: u32 = store::ANSWER_LOAD as u32;
const BYTES: u32 = store::ANSWER_BYTES as u32;
const TABLES: u32 = store::ANSWER_TABLES as u32;
const ENTRIES_AT: u32 = store::ANSWER_ENTRIES as u32 * WORD;
const ROOM: u32 = PAGE_BYTES - ENTRIES_AT;
/// In place of a question, for a page that is kept.
const NO_LOAD: i32 = 0;
const _: () = assert!(store::FIRST_PROCESS_LOAD > NO_LOAD);

/// A page with a part of an answer.
#[derive(Clone, Copy)]
pub struct Part(HeldPage);
impl Part {
    #[inline(always)]
    fn word(self, at: u32) -> &'static Word<i32> {
        self.0.words().at(at).raw()
    }
    /// What is in it, as `list` gives it out.
    #[inline(always)]
    pub fn entries(self) -> &'static Bytes {
        let bytes = self.word(BYTES).get() as u32;
        self.0.bytes().part(ENTRIES_AT, bytes)
    }
    /// The next part of the same answer.
    #[inline(always)]
    pub fn next(self) -> Option<Part> {
        let load = self.word(LOAD).get();
        self.0
            .next()
            .map(Part)
            .filter(|next| next.word(LOAD).is(load))
    }
}
#[inline(always)]
fn load_of(slot: Slot) -> i32 {
    store::FIRST_PROCESS_LOAD + slot.index() as i32
}
/// Whether somebody still has to read the answer to the question in this row.
#[inline(always)]
fn is_awaited(load: i32) -> bool {
    load >= store::FIRST_PROCESS_LOAD
        && is_answer_awaited(Slot::at((load - store::FIRST_PROCESS_LOAD) as u32))
}

/// The first part of what the disk Worker has answered to this call. Nothing when the call has not asked that yet: what this directory has
/// behind `cookie`. Another program may have had the same row before, and may have asked the same. The names could be others then.
#[inline(always)]
pub fn answer_to(quiet: Quiet, me: Caller, directory: InodeId, cookie: i32) -> Option<Part> {
    let load = me.slot.load();
    let is_same = load.inode().is(Some(directory))
        && load.first().is(store::LOAD_LIST as u32)
        && load.count().is(cookie as u32);
    // What the page has asked stays for it until it asks for something else, whether the call goes on or not.
    let has_asked = me.worker != Owner::PAGE || !me.area().asked_before().is(0);
    if !is_same || !has_asked || !is_answer_awaited(me.slot) {
        return None;
    }
    let load = load_of(me.slot);
    // Not with `or_else`: what its closure takes along goes over a stack here.
    let kept = find(first_kept(quiet), load);
    if kept.is_some() {
        return kept;
    }
    find(first_answer(quiet), load)
}
#[inline(always)]
fn find(first: Option<HeldPage>, load: i32) -> Option<Part> {
    let mut next = first;
    while let Some(page) = next {
        if Part(page).word(LOAD).is(load) {
            return Some(Part(page));
        }
        next = page.next();
    }
    None
}

/// The entries on the stage, so many bytes, are the answer to the question in this row of `LOADS`. Answers 0 when no page is free for
/// them, and somebody still has to read what is in the kept ones. The question has no other answer.
#[unsafe(no_mangle)]
pub extern "C" fn put_answer(caller: u32, load: i32, bytes: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let entries = me.area().disk_stage().part(0, bytes);
    let pages = pages_for(entries);
    lock::with(&mut outside, me, |locked| {
        let first = hold_for_answer(locked, pages).or_else(|| unused_kept(locked.quiet()));
        let Some(first) = first else {
            return Ok::<_, Refusal>(false);
        };
        lay_out(locked, first, load, entries);
        Ok(true)
    })
    .into()
}
/// An answer without entries has a page too.
#[inline(always)]
fn pages_for(entries: &Bytes) -> u32 {
    let mut pages = 1;
    let mut end = end_of_part(entries, 0);
    while end < entries.len() {
        end = end_of_part(entries, end);
        pages += 1;
    }
    if pages > store::ANSWER_PAGES as u32 {
        ground::trap();
    }
    pages
}
/// Where the last entry ends that goes into one page with the one at `from`.
#[inline(always)]
fn end_of_part(entries: &Bytes, from: u32) -> u32 {
    let mut end = from;
    while end < entries.len() {
        let next = end + dirent::NAME + entries.word(end + dirent::NAME_BYTES);
        if next - from > ROOM {
            break;
        }
        end = next;
    }
    if end == from && from < entries.len() {
        ground::trap();
    }
    end
}
/// The kept pages, when nobody has to read them.
#[inline(always)]
fn unused_kept(quiet: Quiet) -> Option<HeldPage> {
    first_kept(quiet).filter(|&first| Part(first).word(LOAD).is(NO_LOAD))
}
#[inline(always)]
fn lay_out(locked: Locked, first: HeldPage, load: i32, entries: &Bytes) {
    let mut next = Some(first);
    let mut from = 0;
    while let Some(page) = next {
        let end = end_of_part(entries, from);
        let bytes = end - from;
        page.bytes()
            .part(ENTRIES_AT, bytes)
            .take(entries.part(from, bytes));
        locked.set(Part(page).word(BYTES), bytes as i32);
        locked.set(Part(page).word(LOAD), load);
        if end == entries.len() {
            return;
        }
        from = end;
        next = page.next();
    }
    ground::trap();
}

/// The pages of answers that nobody waits for are free again, or kept for the next one. Answers how many others will be free once those who
/// wait have read them.
#[unsafe(no_mangle)]
pub extern "C" fn take_answers_back(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me, |locked| {
        let left = end_answers(locked, |page| !is_awaited(Part(page).word(LOAD).get()));
        let mut next = first_kept(locked.quiet());
        while let Some(page) = next {
            let load = Part(page).word(LOAD);
            if !load.is(NO_LOAD) && !is_awaited(load.get()) {
                locked.set(load, NO_LOAD);
            }
            next = page.next();
        }
        Ok::<_, Refusal>(Done(left))
    })
    .into()
}
/// Nobody answers any more, so nobody waits either. The kept pages stay with the tables.
#[inline(never)]
pub fn end_all(locked: Locked) {
    end_answers(locked, |_| true);
    let mut next = first_kept(locked.quiet());
    while let Some(page) = next {
        locked.set(Part(page).word(LOAD), NO_LOAD);
        next = page.next();
    }
}

// The kept pages

/// How many pages have to be taken with those of a table: none when there is another table.
#[inline(always)]
pub fn kept_missing(quiet: Quiet) -> u32 {
    match first_kept(quiet) {
        Some(_) => 0,
        None => store::ANSWER_PAGES as u32,
    }
}
/// One more directory has a table. With the first one come the pages to keep.
#[inline(always)]
pub fn table_there(locked: Locked, pages: Option<HeldPage>) {
    if let Some(first) = pages {
        keep_for_answers(locked, pages);
        locked.set(Part(first).word(TABLES), 0);
    }
    let mut next = pages;
    while let Some(page) = next {
        locked.set(Part(page).word(LOAD), NO_LOAD);
        next = page.next();
    }
    locked.add(tables(locked), 1);
}
/// One directory less has one. After the last one the pages are free.
#[inline(always)]
pub fn table_gone(locked: Locked) {
    let tables = tables(locked);
    locked.add(tables, -1);
    if !tables.is(0) {
        return;
    }
    let mut unused = Unused::NONE;
    let mut next = first_kept(locked.quiet());
    while let Some(page) = next {
        next = page.next();
        unused.add_held(locked, page);
    }
    unused.end(locked);
    keep_for_answers(locked, None);
}
/// How many directories have a table.
#[inline(always)]
fn tables(locked: Locked) -> &'static Word<i32> {
    match first_kept(locked.quiet()) {
        Some(first) => Part(first).word(TABLES),
        None => ground::broken(ground::Place::TornNameTable, 0),
    }
}
