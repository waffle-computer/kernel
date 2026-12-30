//! Writes of more bytes than the stage holds, into files. One step has three parts, and up to 4 MiB are one step when there are
//! enough free pages for that. With fewer it takes what there is, or waits until the disk Worker has made room for a short one.
//!
//! 1. [`take_pages`] takes empty pages for this Worker.
//! 2. JavaScript copies the program's bytes into them. That takes the longest, and nobody has the lock then.
//! 3. [`write_pages`] puts the pages into the file as one change. Only that looks at the size and the position of the file, so
//!    whatever others do meanwhile comes before all of the write or after it.
//!
//! Where the bytes begin on their first page is a guess until then. When it was wrong, they are moved along, many of them without
//! the lock.
use crate::calls::{Caller, begin, handle_of, inode_at};
use crate::held::{Step, keep, opened};
use crate::inodes::{Times, has_disk_worker, is_kept, lacks_room, no_room, touch_file};
use crate::lent::give_block_back;
use crate::loads::{ends_before, stop_of};
use crate::mappings::access::{self, Source};
use crate::notices::tell_open;
use crate::pages::{
    Halt, MAPS_OF_A_STEP, Spared, after_a_save, count_pages, is_memory_spent, kept_pages,
    lose_place, made_run, may_have_more, page_index, page_offset, pages_left, place_of, small_step,
};
use crate::reads::NO_FILE;
use crate::room::with_room;
use crate::writes::{
    Spot, Stopped, Target, clear_past_end, fitting, is_appending, start_of, target_of,
    wait_to_write,
};
use abi::layout::{Errno, FileKind, page_state, store, told};
use abi::{Answer, LongAnswer, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::edit::{Edit, edit};
use ground::held_pages::{
    HeldPage, Unused, Wanted, first_held, has_held, hold, hold_none, my_first,
};
use ground::host;
use ground::ids::{HandleId, InodeId, Node, Owner, PageId};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::Area;
use ground::tables::store::{PAGE_BYTES, Place, head, page_count};
use ground::word::{Named, Word};

/// Takes pages for the next step of a write of `wanted` bytes to the file `fd`, at `place`, or where the position of the open
/// file is when that is below 0. Answers how many bytes they are for. `NotHere` for everything that is no file.
#[unsafe(no_mangle)]
pub extern "C" fn take_pages(caller: u32, fd: i32, place: f64, wanted: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    take(&mut outside, me, fd, Spot(place), wanted, Step(how)).into()
}
#[inline(always)]
fn take(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    spot: Spot,
    wanted: u32,
    step: Step,
) -> Result<u32, Stop> {
    if !opened(me, fd, step)?.row().kind().is(FileKind::Regular) {
        return Err(Refusal::NotHere.into());
    }
    // An exception, such as a full stack, has ended an earlier write.
    give_back(outside, me.worker)?;
    let taken = with_room::<false, _, _>(outside, me.worker, |edit| {
        let file = opened(me, fd, step)?;
        let Target { handle, inode, .. } = target_of(Some(edit.quiet()), me, fd, step)?;
        let volume = inode.row().volume().get();
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0));
        }
        let start = start_of(handle.row(), inode, spot);
        crate::memory_files::seals::allow_write(edit.quiet(), inode, start + wanted as f64)?;
        let from = page_offset(start, page_index(start));
        let most = most_pages() * PAGE_BYTES;
        // The next step begins with a page then.
        let bytes = if wanted <= most { wanted } else { most - from };
        // Others may move the place before the pages go into the file. Bytes are only moved towards the start, each time by less
        // than a page, so there is one page in front for each time.
        let is_shared = me.has_threads() || !file.row().refs().is(1);
        let can_move = is_appending(handle.row()) || spot.is_position() && is_shared;
        let spare = if can_move { MOVES } else { 0 };
        let count = (from + bytes).div_ceil(PAGE_BYTES) + spare;
        // On the first try, ask for map pages too, so the bytes are not copied in vain.
        let may_ask = has_disk_worker() && !step.is_again() && me.worker != Owner::PAGE;
        let mut wanted = Wanted {
            count,
            least: count.min(least_pages().max(spare + 1)),
            may_be_on_list: is_kept(volume),
            left: pages_to_leave(edit, volume, count),
            may_take: if may_ask { 0 } else { MAPS_OF_A_STEP },
        };
        // A full disk can still evict clean pages. Ask only for the data and reserve
        // then: a memory volume may already have the map, and get no second try.
        if may_ask && !wanted.may_be_on_list && head().full().load() != 0 {
            wanted.left -= MAPS_OF_A_STEP;
        }
        let left = wanted.left - wanted.may_take;
        if step.is_again()
            && volume != store::FIRST_VOLUME
            && has_disk_worker()
            && count - spare <= small_step()
            && head().pages_left().get() < (left + wanted.least) as i32
        {
            let resident = resident_pages(inode, page_index(start), count - spare);
            let reserve = kept_pages(volume, Spared::NONE);
            wanted.may_take += resident.min(left - reserve);
        }
        // A short tail needs only its remaining pages and the reserve. Maps
        // installed by earlier steps may keep a full step from fitting again.
        let (first, count) = take_empty(edit, volume, wanted)
            .ok_or_else(|| no_room(edit, volume, wanted.left + wanted.least))?;
        let bytes = bytes.min((count - spare) * PAGE_BYTES - from);
        after(first, spare).begin_copy(me.area(), spare * PAGE_BYTES + from);
        keep(*edit, me, file, step);
        Ok(bytes)
    });
    taken.map_err(|refusal: Refusal| stop_of(refusal.into(), outside, me, fd, step))
}
/// A load of both ends can itself have taken the room for a short step. Its
/// resident memory pages can leave again for other writers and go back when
/// replaced. Always leave the reserve for loads, even while copying.
#[inline(never)]
fn resident_pages(inode: InodeId, first: u32, pages: u32) -> u32 {
    let mut resident = 0;
    for index in first..first + pages {
        if matches!(place_of(inode.row(), index), Place::In(_)) {
            resident += 1;
        }
    }
    resident
}
/// Takes pages for this Worker, which go to a file of this volume later. Answers the first one and how many there are, or nothing when
/// there are too few, and then the change has to be taken back.
#[inline(always)]
pub fn take_empty(edit: Edit, volume: i32, wanted: Wanted) -> Option<(HeldPage, u32)> {
    let held = hold(*edit, wanted)?;
    let taken = edit.worker().area().taken();
    taken.put(taken.get() + held.fresh);
    if volume != store::FIRST_VOLUME && head().pages_left().get() < (page_count() >> 2) as i32 {
        edit.is_for_room();
    }
    first_held(*edit, edit.worker()).map(|first| (first, held.count))
}
#[inline(always)]
pub fn most_pages() -> u32 {
    (page_count() >> 4).min(store::LONG_WRITE_PAGES as u32)
}
/// How often the bytes of one step can be moved: once without the lock, and then once more with it, or others who write there all
/// the time could go before this one for good.
const MOVES: u32 = 2;
/// So many bytes are moved with the lock at once. That takes about as long as putting 4 MiB of pages into a file.
const MOVED_WITH_LOCK: u32 = 64 * PAGE_BYTES;
/// The page that comes `count` pages later. Nobody else changes the pages of this Worker, with the lock or without it, and there are
/// as many as it took.
#[inline(always)]
fn after(first: HeldPage, count: u32) -> HeldPage {
    let mut page = first;
    for _ in 0..count {
        page = page.next().unwrap_or_else(|| too_few_held());
    }
    page
}
#[cold]
#[inline(never)]
fn too_few_held() -> ! {
    ground::broken(ground::Place::HeldPagesMissing, 0)
}
/// With a disk Worker, a write spanning up to `small_step()` pages is one change.
/// Append and shared-position writes use two of those pages for moving the copy,
/// leaving 62 data pages at the usual limit of 64. The map has its own reserve.
/// Without a disk Worker, take whatever fits.
#[inline(always)]
fn least_pages() -> u32 {
    if has_disk_worker() { small_step() } else { 1 }
}
/// What others need, and the second half of this step for the map of the file. Without a disk nobody loads anything.
#[inline(always)]
pub fn pages_to_leave(edit: Edit, volume: i32, count: u32) -> u32 {
    let spared = Spared::by(edit, count);
    let for_others = if has_disk_worker() {
        kept_pages(volume, spared)
    } else {
        0
    };
    for_others + MAPS_OF_A_STEP
}

/// Puts the pages into the file, with as many bytes as JavaScript has copied. The arguments are those of [`take_pages`], and the
/// answer is how many bytes the file has got, with [`TO_SAVE`](abi::TO_SAVE) beside them as for `write`. It is 0 when there are no pages any more: a wait for the disk gives them back, and the
/// step begins anew. For a write of several steps [`rest`](crate::reads::rest) says how many bytes there are after this one.
#[unsafe(no_mangle)]
pub extern "C" fn write_pages(caller: u32, fd: i32, place: f64, wanted: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    write(&mut outside, me, fd, Spot(place), wanted, Step(how)).into()
}
#[inline(always)]
fn write(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    spot: Spot,
    wanted: u32,
    step: Step,
) -> Result<u32, Stop> {
    let ms = host::now(outside);
    let mut has_moved = false;
    let mut most = u32::MAX;
    let halt = loop {
        let written = with_room::<false, _, _>(outside, me.worker, |edit| {
            let Some(first) = first_held(*edit, me.worker) else {
                return Ok(Written::All(0));
            };
            let target = target_of(Some(edit.quiet()), me, fd, step)?;
            let write = Write {
                spot,
                wanted,
                step,
                has_moved,
                most,
                ms,
            };
            let Target { handle, inode, .. } = target;
            let written = write.into_file(edit, me, handle, inode, first)?;
            Ok(written.beside(target.to_save()))
        });
        match written {
            Ok(Written::All(count)) => return Ok(count),
            Ok(Written::Elsewhere(from)) => {
                move_mine(outside, me, from);
                has_moved = true;
            }
            // The page puts a file in place of another one with a single write, and what was there has to stay when that fails.
            Err(Stopped::Room(_)) if me.worker == Owner::PAGE => break Errno::ENOSPC.into(),
            Err(Stopped::Room(bytes)) => most = bytes,
            // The next try finds the pages where they are.
            Err(Stopped::Halt(Halt::Refused(Refusal::Busy))) => return Err(Refusal::Busy.into()),
            // Keep the loan for a synchronous Busy retry. A host that has
            // to yield returns the loan first and restarts from take_pages.
            Err(Stopped::Halt(Halt::Refused(Refusal::Needs)))
                if me.area().need_first().is(crate::needs::MAPPING) =>
            {
                return Err(Refusal::Needs.into());
            }
            Err(Stopped::Halt(halt)) => break halt,
        }
    };
    // While somebody waits for the disk, others need them.
    give_back(outside, me.worker)?;
    Err(wait_to_write(halt, outside, me, fd, spot, step))
}
#[derive(Clone, Copy)]
struct Write {
    spot: Spot,
    wanted: u32,
    step: Step,
    has_moved: bool,
    /// It writes no more bytes than that.
    most: u32,
    ms: f64,
}
/// What the change has done.
enum Written {
    /// So many bytes are in the file.
    All(u32),
    /// Nothing yet: the bytes have to begin at this place of a page first.
    Elsewhere(u32),
}
impl Written {
    #[inline(always)]
    fn beside(self, to_save: u32) -> Written {
        match self {
            Written::All(count) if count > 0 => Written::All(count | to_save),
            written => written,
        }
    }
}
impl Write {
    #[inline(always)]
    fn into_file(
        self,
        edit: Edit,
        me: Caller,
        opened: HandleId,
        inode: InodeId,
        first: HeldPage,
    ) -> Result<Written, Stopped> {
        let (row, handle, area) = (inode.row(), opened.row(), me.area());
        let volume = row.volume().get();
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0).into());
        }
        // As for a short one, see `write_from`.
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        let bytes = area.copied().get();
        let size = row.size().get();
        let start = start_of(handle, inode, self.spot);
        // An earlier step has made it longer than that, so somebody has cut it since. As one piece all of the write would have come
        // before that, and nothing would be left of these bytes.
        let is_cut = self.step.is_later() && !self.spot.is_position() && start > size;
        let mut unused = Unused::NONE;
        if bytes == 0 || is_cut {
            free_all(*edit, edit.worker(), Some(first), unused);
            return Ok(Written::All(bytes));
        }
        let from = page_offset(start, page_index(start));
        crate::memory_files::seals::allow_write(edit.quiet(), inode, start + bytes as f64)?;
        let fits = fitting(start, bytes);
        if fits == 0 {
            return Err(Errno::EFBIG.into());
        }
        let count = fits.min(self.most);
        if count == 0 {
            return Err(Errno::ENOSPC.into());
        }
        let route = access::write(edit, me, inode, start, count)?;
        let count = match route {
            Source::Pages(count) => count,
            Source::Home(count) => {
                stage_prefix(first, area, count)?;
                edit.open(inode);
                if start > size
                    && let Some(page) = clear_past_end(edit, inode, size, start, Spared::NONE)?
                {
                    crate::pages::give_back(edit, page);
                }
                free_all(*edit, me.worker, Some(first), unused);
                return Ok(self.finish(edit, me, opened, inode, start, count));
            }
        };
        if page_part(area.held_from().get()) != from {
            if bytes > MOVED_WITH_LOCK && !self.has_moved {
                return Ok(Written::Elsewhere(from));
            }
            if !move_to(first, area, from)? {
                // O_APPEND can be set after a positioned write took no spare pages.
                // Give this loan back and let the caller copy the same step at the new place.
                free_all(*edit, edit.worker(), Some(first), unused);
                return Ok(Written::All(0));
            }
        }
        let spare = area.held_from().get() / PAGE_BYTES;
        edit.open(inode);
        let spared = Spared::by(edit, 1);
        if start > size
            && let Some(page) = clear_past_end(edit, inode, size, start, spared)?
        {
            unused.add(*edit, page);
        }
        let mut hanging = Hanging::from(after(first, spare), unused);
        let part = Part {
            inode,
            volume,
            size,
            first: page_index(start),
            from,
            until: from + count,
        };
        let hung = part.hang(edit, spared, &mut hanging);
        // If the two ends keep displacing each other, retry the part before the
        // missing page. Only a prefix of at least one short step can stand alone.
        if let Err(Stopped::Halt(Halt::Cold(page))) = hung
            && page >= part.first + small_step()
            && ends_before(me, self.step, inode, part.first, page)
            && me.worker != Owner::PAGE
        {
            return Err(part.up_to(page));
        }
        hung?;
        hanging.end(edit, volume, first, spare);
        Ok(self.finish(edit, me, opened, inode, start, count))
    }
    #[inline(always)]
    fn finish(
        self,
        edit: Edit,
        me: Caller,
        opened: HandleId,
        inode: InodeId,
        start: f64,
        count: u32,
    ) -> Written {
        let handle = opened.row();
        let size = inode.row().size().get();
        let end = start + count as f64;
        if self.spot.is_position() {
            let left = self.leave(me, is_appending(handle), end, count);
            edit.set(handle.position(), end + left as f64);
        }
        let size = if end > size { end } else { size };
        let times = Times::take(edit.quiet(), self.ms);
        touch_file(edit, inode, size, times, Some(me.process));
        tell_open(*edit, told::WRITTEN, inode, opened);
        Written::All(count)
    }
    /// How many bytes the later steps have, which go to the places behind this one. The position is behind all of them at once, so
    /// that nobody else gets into the middle. With `O_APPEND` each step looks for the end.
    #[inline(always)]
    fn leave(self, me: Caller, is_appending: bool, end: f64, count: u32) -> u32 {
        let area = me.area();
        if is_appending {
            area.rest().put(NO_FILE);
            return 0;
        }
        let left = fitting(end, self.wanted - count);
        area.position().put(end);
        area.rest().put(left);
        left
    }
}

/// The open file that `fd` stands for, for [`leave_written`]: the numbers of its row and of its file. A write of several steps asks for
/// it after the first one. A handler may put something else at the descriptor later, and another descriptor or process may have the
/// same open file.
#[unsafe(no_mangle)]
pub extern "C" fn written(caller: u32, fd: i32, how: u32) -> LongAnswer {
    let me = Caller::of(caller);
    opened(me, fd, Step(how))
        .and_then(|file| {
            let handle = handle_of(None, file.row())?;
            let inode = inode_at(None, handle)?;
            Ok((inode.number() as u64) << u32::BITS | handle.number() as u64)
        })
        .into()
}
/// As [`leave_position`](crate::reads::leave_position) for the open file that [`written`] has named, whatever is at the descriptor by
/// now. When it has been closed there is no position to give back.
#[unsafe(no_mangle)]
pub extern "C" fn leave_written(caller: u32, opened: u64, whole: f64, end: f64) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = InodeId::from_word((opened >> u32::BITS) as i32);
    let handle = HandleId::from_word(opened as i32);
    lock::with(&mut outside, me.worker, |locked| {
        // A row that nobody uses has no file, so a missing number must not count as the same.
        let node = inode.map(Node::Stored);
        let is_open = |handle: &HandleId| node.is_some() && handle.row().node().is(node);
        let Some(handle) = handle.filter(is_open) else {
            return Ok(());
        };
        let position = handle.row().position();
        if position.get() == whole {
            locked.set(position, end);
        }
        Ok(())
    })
    .into()
}

/// The pages still belong to the caller, even after the destination changed
/// during the copy. Move only the prefix that the stage can deliver.
#[inline(never)]
fn stage_prefix(first: HeldPage, area: &Area, count: u32) -> Result<(), Refusal> {
    let held = area.held_from().get();
    let mut page = after(first, held / PAGE_BYTES)?;
    let mut offset = page_part(held);
    let mut done = 0;
    while done < count {
        let bytes = (count - done).min(PAGE_BYTES - offset);
        area.stage()
            .part(done, bytes)
            .take(page.bytes().part(offset, bytes));
        done += bytes;
        if done == count {
            break;
        }
        page = page.next().ok_or(Errno::EIO)?;
        offset = 0;
    }
    Ok(())
}

/// The same as [`move_to`] without the lock. Nobody else looks at these pages, or gives them to anybody, as long as this Worker
/// lives. Without the room for that they stay where they are, and the next try says so.
#[inline(always)]
fn move_mine(outside: &mut Outside, me: Caller, from: u32) {
    if let Some(first) = my_first(outside, me.worker) {
        let _ = move_to(first, me.area(), from);
    }
}
/// Which place of a page that is.
#[inline(always)]
fn page_part(place: u32) -> u32 {
    place % PAGE_BYTES
}
/// Moves the bytes towards the start until they begin at `from` of a page.
#[inline(always)]
fn move_to(first: HeldPage, area: &Area, from: u32) -> Result<bool, Refusal> {
    let held = area.held_from().get();
    let by = page_part(held + PAGE_BYTES - from);
    let Some(start) = held.checked_sub(by) else {
        return Ok(false);
    };
    move_left(
        after(first, start / PAGE_BYTES),
        by,
        from + area.copied().get(),
    );
    area.held_from().put(start);
    Ok(true)
}
/// Moves what is on these pages by less than a page towards the start, until the first `bytes` are right.
#[inline(never)]
fn move_left(first: HeldPage, by: u32, bytes: u32) {
    let mut page = Some(first);
    let mut done = 0;
    while done < bytes
        && let Some(to) = page
    {
        let stays = PAGE_BYTES - by;
        to.bytes().take(to.bytes().part(by, stays));
        page = to.next();
        if let Some(next) = page {
            to.bytes().part(stays, by).take(next.bytes().part(0, by));
        }
        done += PAGE_BYTES;
    }
}

/// Which pages of a file a step changes.
#[derive(Clone, Copy)]
pub struct Part {
    pub inode: InodeId,
    pub volume: i32,
    /// How long the file was.
    pub size: f64,
    /// The first page, and where on it the bytes begin. They end at `until`, counted from the start of the same page.
    pub first: u32,
    pub from: u32,
    pub until: u32,
}
impl Part {
    #[inline(always)]
    fn pages(self) -> u32 {
        self.until.div_ceil(PAGE_BYTES)
    }
    /// There is no room for the page at `index`. What comes before is written.
    #[inline(always)]
    fn up_to(self, index: u32) -> Stopped {
        Stopped::Room(((index - self.first) * PAGE_BYTES).saturating_sub(self.from))
    }
    /// Puts the pages into the map of the file, in place of those that were there.
    #[inline(always)]
    pub fn hang(self, edit: Edit, spared: Spared, hanging: &mut Hanging) -> Result<(), Stopped> {
        let end = self.first + self.pages();
        let mut index = self.first;
        while index < end {
            let run = match made_run(edit, self.inode, index, spared) {
                Ok(run) => run,
                // There is no room for a page of the map, but what comes before needs none.
                Err(Halt::Refused(Refusal::Errno(Errno::ENOSPC))) if index > self.first => {
                    return Err(self.up_to(index));
                }
                Err(halt) => return Err(halt.into()),
            };
            // A page of the map takes room too.
            hanging.room = pages_left(self.volume);
            for index in index..run.end.min(end) {
                hanging.put(edit, self, run.word(self.inode, index), index)?;
            }
            index = run.end;
        }
        Ok(())
    }
    /// The first and the last page keep what is around the bytes, as it is at this moment.
    #[inline(always)]
    fn keep_rest(self, index: u32, page: &Bytes, old: Place) -> Result<(), Halt> {
        let before = (index - self.first) * PAGE_BYTES;
        let from = self.from.saturating_sub(before);
        let until = (self.until - before).min(PAGE_BYTES);
        // Bytes past the end of a file mean nothing.
        let keeps_end =
            until < PAGE_BYTES && index as f64 * PAGE_BYTES as f64 + (until as f64) < self.size;
        if from == 0 && !keeps_end {
            return Ok(());
        }
        let old = match old {
            Place::In(old) => Some(old),
            Place::Hole => None,
            Place::OnDisk => return Err(Halt::Cold(index)),
        };
        keep_old(page, old, 0, from);
        if keeps_end {
            keep_old(page, old, until, PAGE_BYTES - until);
        }
        Ok(())
    }
}
/// Takes a part of a page from the one that was there before. In a hole there are zeros.
#[inline(never)]
fn keep_old(page: &Bytes, old: Option<PageId>, at: u32, bytes: u32) {
    let part = page.part(at, bytes);
    match old {
        Some(old) => part.take(old.bytes().part(at, bytes)),
        None => part.clear(),
    }
}
/// How far that has come. What it changes in the head is written there once, at the end.
#[derive(Clone, Copy)]
pub struct Hanging {
    /// The next page to use.
    next: Option<HeldPage>,
    /// The first page on the list for the disk, and how many have come onto it.
    dirty: i32,
    listed: u32,
    /// How many pages the file has more, and for how many there was room when this run of the map began.
    grown: u32,
    room: i32,
    /// The pages that were there before.
    unused: Unused,
}
impl Hanging {
    /// Nothing yet, and `next` is the first page to use.
    #[inline(always)]
    pub fn from(next: HeldPage, unused: Unused) -> Hanging {
        Hanging {
            next: Some(next),
            dirty: head().dirty_pages().get(),
            listed: 0,
            grown: 0,
            room: 0,
            unused,
        }
    }
    #[inline(always)]
    fn put(
        &mut self,
        edit: Edit,
        part: Part,
        word: &Word<Place>,
        index: u32,
    ) -> Result<(), Stopped> {
        let old = word.get();
        if old == Place::Hole && self.room <= self.counted(part.volume) {
            return Err(self.no_page_more(edit, part, index));
        }
        let held = self.next.unwrap_or_else(|| too_few_held());
        self.next = held.next();
        part.keep_rest(index, held.bytes(), old)?;
        let is_kept = is_kept(part.volume);
        let comes_onto_list = is_kept && !held.is_on_list();
        let state = if is_kept { page_state::DIRTY } else { 0 };
        let next_dirty = comes_onto_list.then_some(self.dirty);
        let page = held.give_to(*edit, part.inode, index, state, next_dirty);
        if comes_onto_list {
            self.dirty = page.word();
            self.listed += 1;
        }
        edit.set(word, Place::In(page));
        match old {
            Place::In(old) => self.unused.add(*edit, old),
            Place::Hole => self.grown += 1,
            Place::OnDisk => lose_place(edit, part.volume),
        }
        Ok(())
    }
    /// How many of them count for that room, and nobody has counted yet. In the first volume it is what the disk Worker doesn't have.
    #[inline(always)]
    fn counted(&self, volume: i32) -> i32 {
        let pages = if volume == store::FIRST_VOLUME {
            self.listed
        } else {
            self.grown
        };
        pages as i32
    }
    /// There is no room for a new page at `index`. What comes before is written when nothing can change that.
    #[inline(always)]
    fn no_page_more(&self, edit: Edit, part: Part, index: u32) -> Stopped {
        let pages = self.counted(part.volume);
        if is_memory_spent(part.volume, pages) && may_have_more(part.volume, pages) {
            let refusal = after_a_save(edit);
            if refusal == Refusal::Needs {
                return refusal.into();
            }
        }
        part.up_to(index)
    }
    /// The pages that were taken and not needed go back too, and the `spare` first ones.
    #[inline(always)]
    pub fn end(self, edit: Edit, volume: i32, first: HeldPage, spare: u32) {
        if self.listed > 0 {
            edit.set(head().dirty_pages(), self.dirty);
            edit.add(head().dirty_page_count(), self.listed as i32);
        }
        if self.grown > 0 {
            count_pages(edit, volume, self.grown as i32);
        }
        let mut unused = self.unused;
        let mut page = Some(first);
        for _ in 0..spare {
            let Some(front) = page else { break };
            page = front.next();
            unused.add_held(*edit, front);
        }
        free_all(*edit, edit.worker(), self.next, unused);
    }
}
/// Gives back the pages of `worker` from `next` on, after those that are unused already. It has none then.
#[inline(always)]
pub fn free_all(locked: Locked, worker: Owner, mut next: Option<HeldPage>, mut unused: Unused) {
    while let Some(page) = next {
        next = page.next();
        unused.add_held(locked, page);
    }
    unused.end(locked);
    hold_none(locked, worker);
}
/// The same for all pages of a Worker, also of one that is lost.
#[inline(never)]
pub fn free_held(locked: Locked, worker: Owner) {
    free_all(locked, worker, first_held(locked, worker), Unused::NONE);
}

/// Gives back the pages that a write has left behind which an exception ended, or the block. A program that ends does that.
#[unsafe(no_mangle)]
pub extern "C" fn give_pages_back(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    give_back(&mut outside, me.worker)
        .and_then(|()| give_block_back(&mut outside, me))
        .into()
}
#[inline(always)]
pub fn give_back(outside: &mut Outside, worker: Owner) -> Result<(), Refusal> {
    if has_held(worker) {
        give_all_back(outside, worker).unpack()
    } else {
        Ok(())
    }
}
#[inline(never)]
fn give_all_back(outside: &mut Outside, worker: Owner) -> Packed<Result<(), Refusal>> {
    Packed::new(edit(outside, worker, |edit| {
        free_held(*edit, worker);
        Ok(())
    }))
}
