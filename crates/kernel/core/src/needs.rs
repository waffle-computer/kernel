//! What somebody has to bring before a call can be made: names and pages that are only on the disk, or room. The call changes nothing
//! then. A mapping need goes to the local buffer owner. For other needs the caller asks the disk Worker with
//! [`ask_disk`], waits with [`is_brought`], and makes the call again from its start.
//!
//! The note is in the Worker's area, so it is only good until another program of this Worker runs. By then the question is in the
//! row that the thread has for it, or the disk Worker has been told to save everything.
use crate::calls::{Caller, begin};
use crate::disk::{keep_pages, pages_unneeded};
use crate::loads::{is_disk_gone, put_question, refused};
use crate::mappings::access::RESIZE;
use crate::saves::{ask_for_save, is_done, outcome};
use crate::waits::{wait_alone, wait_on};
use abi::layout::{Errno, LoadState, store};
use abi::{Answer, LongAnswer, Numbered, Refusal, Reply, Stop};
use ground::ids::{InodeId, MemoryObjectId, Owner};
use ground::lock::{self, Outside};
use ground::tables::area::Area;
use ground::tables::files::WaitSite;
use ground::tables::global;
use ground::tables::store::{Load, head};
use ground::word::Named;

/// What a call needs.
#[derive(Clone, Copy)]
pub enum Need {
    /// All names of a directory.
    Names(InodeId),
    /// All names with this hash that are still on disk.
    Hash(InodeId, u32),
    /// What a listing of this directory shows behind this cookie. Not all of its names are in memory.
    Listing(InodeId, i32),
    /// This page of a file.
    Page(InodeId, u32),
    /// So many pages from this one on.
    Pages(InodeId, u32, u32),
    /// The same, and it can't do with fewer. All of them stay until the call had its turn.
    Together(InodeId, u32, u32),
    /// So many free pages, or with 0 whatever rows it can get.
    Room(u32),
    /// Wait for the previous user of the load row to get its answer.
    Previous,
    /// The disk is full, so it has to be tried again. For so many free pages, or with 0 for something else. Only the disk Worker looks at
    /// that number, for what it does itself.
    Save(u32),
    /// Retry the file operation with this part's buffer and Busy.
    Mapping(MemoryObjectId),
}
/// Beside the numbers for `Load::first`. No row ever has it.
const SAVE: i32 = i32::MIN;
const PREVIOUS: i32 = SAVE + 1;
pub const MAPPING: i32 = PREVIOUS + 1;
pub const TRANSFER: i32 = MAPPING + 1;
/// Beside the count of pages that are needed together. Nobody asks for so many. What is no page of a file has other numbers there, and
/// those can have this bit too.
const TOGETHER_BIT: u32 = 1 << 31;
impl Need {
    /// Only a request for space or a save can be satisfied by freeing a closed file.
    #[inline(always)]
    pub fn is_for_room(area: &Area) -> bool {
        matches!(area.need_first().get(), store::LOAD_ROOM | SAVE)
    }

    /// Notes it, and says so.
    #[inline(always)]
    pub fn note(self, area: &Area) -> Refusal {
        let (of, first, count) = match self {
            Need::Names(directory) => (Some(directory), store::LOAD_NAMES, 0),
            Need::Hash(directory, hash) => (Some(directory), store::LOAD_HASH, hash),
            Need::Listing(directory, cookie) => (Some(directory), store::LOAD_LIST, cookie as u32),
            Need::Page(inode, page) => (Some(inode), page as i32, 1),
            Need::Pages(inode, first, count) => (Some(inode), first as i32, count),
            Need::Together(inode, first, count) => {
                (Some(inode), first as i32, count | TOGETHER_BIT)
            }
            Need::Room(pages) => (None, store::LOAD_ROOM, pages),
            Need::Previous => (None, PREVIOUS, 0),
            Need::Save(pages) => (None, SAVE, pages),
            Need::Mapping(part) => (None, MAPPING, part.word() as u32),
        };
        area.need_of().put(of);
        area.need_first().put(first);
        area.need_count().put(count);
        Refusal::Needs
    }
}

/// For what a call waits, as a number that the part beside the program keeps: one of these, or [`SAVED`] and a ticket.
const OWN: u64 = 0;
/// The question in this row has no answer yet. It is one of an earlier call that has ended, or the page looks once more. What the answer
/// says is not for whoever waits with this.
const LEFT_OVER: u64 = 1;
/// As [`OWN`], for pages that the call needs together.
const TOGETHER: u64 = 2;
const SAVED: u64 = 1 << u32::BITS;
/// Only a thread's row has questions of one call alone. All that a Worker does for no process shares one row, so what it waits for has the
/// question as well, above and below the bit of [`SAVED`].
const QUESTION: u64 = !(OWN | LEFT_OVER | TOGETHER | SAVED);

/// A call counts what it asks for in one number: questions about names from this bit on, and all others below. So many names that it has
/// needed don't count as tries to find room.
const NAMES_AT: u32 = 16;
/// Each directory of a path may have to be brought. More means that they push each other out of memory.
const MOST_NAMES: u32 = 4096;
/// After so many questions a call takes only single names. Otherwise two paths can push each other out forever.
const WHOLE_TRIES: u32 = 32;
#[inline(always)]
fn is_about_names(first: i32) -> bool {
    matches!(
        first,
        store::LOAD_NAMES | store::LOAD_LIST | store::LOAD_HASH | store::LOAD_TABLE
    )
}
#[inline(always)]
fn one_more(first: i32) -> u32 {
    if is_about_names(first) {
        1 << NAMES_AT
    } else {
        1
    }
}
/// What the last call needed is one more question of it. Answers by how much its count of them grows for that, see `ask_disk`.
#[unsafe(no_mangle)]
pub extern "C" fn one_more_asked(caller: u32) -> u32 {
    one_more(Caller::of(caller).area().need_first().get())
}
/// Why a call that has asked so often may ask no more for this.
#[inline(always)]
fn had_enough(first: i32, asked: u32) -> Result<(), Errno> {
    if is_about_names(first) {
        let is_enough = asked >> NAMES_AT >= MOST_NAMES;
        return if is_enough {
            Err(Errno::ENOMEM)
        } else {
            Ok(())
        };
    }
    let others = asked & ((1 << NAMES_AT) - 1);
    if others >= store::ROOM_TRIES as u32 {
        return Err(Errno::ENOSPC);
    }
    Ok(())
}

enum Requester {
    Thread,
    Worker,
}

/// Asks for what the last call needed. `asked` is how often this one has done so, as [`one_more_asked`] counts it. The answer is for
/// [`is_brought`].
#[unsafe(no_mangle)]
pub extern "C" fn ask_disk(caller: u32, asked: u32) -> LongAnswer {
    ask(Caller::of(caller), Requester::Thread, asked).into()
}
/// The same for what a Worker does for no process, as when it copies what the page has brought. It has a row of its own for that.
#[unsafe(no_mangle)]
pub extern "C" fn ask_disk_alone(caller: u32, asked: u32) -> LongAnswer {
    ask(Caller::of(caller), Requester::Worker, asked).into()
}
#[inline(always)]
fn ask(me: Caller, requester: Requester, asked: u32) -> Result<u64, Refusal> {
    let area = me.area();
    // The caller must resolve mapping needs locally. A stale delivery must
    // never be interpreted as a request for a page or consume a disk retry.
    if matches!(area.need_first().get(), MAPPING | TRANSFER | RESIZE) {
        return Err(Errno::EINVAL.into());
    }
    // It may wait now, and what the page has told it is not for others.
    area.asker().put(None);
    if is_disk_gone() {
        return Err(Errno::EIO.into());
    }
    let row = match requester {
        Requester::Thread => me.slot.load(),
        Requester::Worker => me.worker.load(),
    };
    let first = area.need_first().get();
    // That save may need the room of the pages that stay for this thread, and would wait for its turn. Before the look at an earlier
    // question, because the page may have asked for a page since then.
    if first == SAVE && matches!(requester, Requester::Thread) {
        pages_unneeded(me.slot);
    }
    if let Some(what) = unanswered(me, row, area, first)? {
        return Ok(what);
    }
    let asked = if me.worker == Owner::PAGE {
        // It can't count, because it makes the call from its start again.
        let before = area.asked_before();
        let asked = before.get();
        before.put(asked + one_more(first));
        asked
    } else {
        asked
    };
    had_enough(first, asked)?;
    let first = match first {
        store::LOAD_NAMES if asked >> NAMES_AT >= WHOLE_TRIES => store::LOAD_TABLE,
        _ => first,
    };
    if first == SAVE {
        let ticket = ask_full_disk()?;
        area.asked_save().put(ticket);
        return Ok(saved(ticket));
    }
    let (of, count) = (area.need_of().get(), area.need_count().get());
    let is_together = first >= 0 && count & TOGETHER_BIT != 0;
    let count = if is_together {
        count & !TOGETHER_BIT
    } else {
        count
    };
    // Another name of the same directory is another question. For pages the count gets smaller with each try.
    let is_same = !is_about_names(first) || row.count().is(count);
    let first = first as u32;
    // Only the page retries a thread's call from the start. Other threads and Worker requests consume their own replies
    // in is_brought and is_brought_alone, so any completed reply here belongs to an earlier call.
    if is_same && matches!(requester, Requester::Thread) && me.worker == Owner::PAGE {
        refused(row, of, first)?;
    }
    put_question(row, of, first, count);
    // Either whoever loses the disk sees the question, or this sees that nobody will answer it.
    if is_disk_gone() {
        return Err(Errno::EIO.into());
    }
    wake_disk();
    let what = if is_together { TOGETHER } else { OWN };
    Ok(match requester {
        Requester::Thread => what,
        Requester::Worker => what | question(row),
    })
}
/// What a Worker's row asks for, in the bits of [`QUESTION`]. Who asks for room has no file, and the answer is for so many pages.
#[inline(always)]
fn question(row: &Load) -> u64 {
    const PART: u32 = (1 << 30) - 1;
    const FIRST_AT: u32 = u32::BITS + 1;
    const OF_AT: u32 = 2;
    let of = match row.inode().get() {
        Some(inode) => inode.word() as u32,
        None => row.count().get(),
    };
    u64::from(row.first().get() & PART) << FIRST_AT | u64::from(of & PART) << OF_AT
}
/// Somebody else has taken the answer away since then, and has asked for something else. The caller looks again what it lacks.
#[inline(always)]
fn is_for_another(row: &Load, what: u64) -> bool {
    what & SAVED == 0 && what != LEFT_OVER && what & QUESTION != question(row)
}
/// The Worker that published a question can stop before waking the disk. Whoever waits for that row must wake it too.
#[inline(always)]
pub fn wake_disk() {
    head().disk_wake().without_lock().wake();
}
#[inline(always)]
fn saved(ticket: i32) -> u64 {
    SAVED | ticket as u32 as u64
}
/// What has been asked before, and has no answer yet. The page looks again and again until there is one, and none of that is a new
/// question. When a save that it asked for could not be made, the call says why.
#[inline(always)]
fn unanswered(me: Caller, row: &Load, area: &Area, first: i32) -> Result<Option<u64>, Refusal> {
    if first != SAVE {
        if row.state().load() == Some(LoadState::Asked) {
            wake_disk();
            return Ok(Some(LEFT_OVER));
        }
        // The previous request finished between the read or write and this check.
        return Ok((first == PREVIOUS).then_some(LEFT_OVER));
    }
    let ticket = area.asked_save().get();
    if me.worker != Owner::PAGE || ticket == 0 {
        return Ok(None);
    }
    if !is_done(ticket) {
        return Ok(Some(saved(ticket)));
    }
    outcome()?;
    Ok(None)
}
/// The ticket of a new save. When nothing has changed since the disk Worker has found it full, it need not look again. It does so by
/// itself now and then.
#[inline(always)]
fn ask_full_disk() -> Result<i32, Refusal> {
    let head = head();
    if head.has_failed().load() {
        return Err(Errno::EIO.into());
    }
    let errno = head.full().load();
    let is_still_full =
        errno != 0 && !head.is_committing().load() && head.full_at().is(head.changes().get());
    if is_still_full {
        return Err(Errno::from_number(errno).unwrap_or(Errno::ENOSPC).into());
    }
    Ok(ask_for_save())
}

/// Waits until that is there, or the disk Worker has said why it cannot be.
#[unsafe(no_mangle)]
pub extern "C" fn is_brought(caller: u32, what: u64) -> Reply {
    let (me, mut outside) = begin(caller);
    wait_for(&mut outside, me, what).into()
}
/// Whether what [`ask_disk_alone`] has asked for is there, or why it can't be. Nobody is woken for that, so the Worker looks now and then.
#[unsafe(no_mangle)]
pub extern "C" fn is_brought_alone(caller: u32, what: u64) -> Answer {
    let row = Caller::of(caller).worker.load();
    let answered = is_answered(row, what).then(|| {
        if is_for_another(row, what) {
            return Ok(());
        }
        outcome_of(row, what)
    });
    answered.transpose().map(|there| there.is_some()).into()
}
#[inline(always)]
fn wait_for(outside: &mut Outside, me: Caller, what: u64) -> Result<u32, Stop> {
    let row = me.slot.load();
    let site = site_for(me, row, what);
    // An answer that is here already keeps no page yet.
    if !is_answered(row, what) || site.is_some_and(|site| !me.thread.wait_list().is(site)) {
        let seen = lock::with(outside, me.worker, |locked| {
            if let Some(site) = site {
                keep_pages(locked, me, site);
            }
            Ok::<_, Refusal>(if is_answered(row, what) {
                wait_alone(me.slot)
            } else {
                wait_on(locked, me.slot, global::disk_wait())
            })
        })?;
        // The page that this thread has asked for before may come only now, and the save would wait for its room. Not in front of
        // `wait_on`: in between the page could come and wake nobody. From here on this finds it, or the thread wakes and comes here again.
        if what & SAVED != 0 {
            pages_unneeded(me.slot);
        }
        // It may have been before anybody could see who waits, and then nobody is woken.
        if !is_answered(row, what) {
            return Err(Stop::NotYet(seen));
        }
    }
    // The pages have to stay until the call has the lock, so the answer does too. Whoever needs pages lets go of its file when its call
    // is over, and of this with it. The page needs no site for that, but what a listing shows is only there as long as the answer.
    let is_read_later =
        me.worker == Owner::PAGE && what & SAVED == 0 && row.first().is(store::LOAD_LIST as u32);
    if (site.is_some() || is_read_later) && row.errno().is(0) {
        return Ok(0);
    }
    outcome_of(row, what)?;
    Ok(0)
}
/// Which pages stay for a thread that has asked for some of a file, or for what a listing shows.
#[inline(always)]
fn site_for(me: Caller, row: &Load, what: u64) -> Option<WaitSite> {
    let first = row.first().get() as i32;
    let has_pages = first >= 0 || first == store::LOAD_LIST;
    if me.worker == Owner::PAGE || !has_pages {
        return None;
    }
    match what {
        OWN => Some(WaitSite::of(global::disk_wait())),
        TOGETHER => Some(WaitSite::PAGES_TOGETHER),
        _ => None,
    }
}
/// What the answer says to who has asked. It is for nobody else.
#[inline(always)]
fn outcome_of(row: &Load, what: u64) -> Result<(), Refusal> {
    if what & SAVED != 0 {
        return outcome();
    }
    let is_mine = what != LEFT_OVER && row.state().load() == Some(LoadState::Done);
    row.state()
        .without_lock()
        .replace(LoadState::Done, LoadState::None);
    match row.errno().get() {
        number @ ..0 if is_mine => Err(why(-number).into()),
        _ => Ok(()),
    }
}
/// What a call says when the disk Worker has answered with this errno. When the rows are full of changes that the disk doesn't
/// take, that is why there is no room in memory.
#[inline(always)]
pub fn why(number: i32) -> Errno {
    let full = head().full().load();
    let is_for_the_disk = number == Errno::ENOMEM.number() && full != 0;
    let number = if is_for_the_disk { full } else { number };
    Errno::from_number(number).unwrap_or(Errno::EIO)
}
#[inline(always)]
fn is_answered(row: &Load, what: u64) -> bool {
    if what & SAVED != 0 {
        return is_done(what as u32 as i32);
    }
    row.state().load() != Some(LoadState::Asked)
}
