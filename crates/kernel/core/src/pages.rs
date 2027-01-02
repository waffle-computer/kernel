//! The pages of a file. Its row names the first ones, then a page of the map names more, and then a page of such pages does.
//!
//! A change never writes into a page that a reader could still need as it was: it puts a new one in its place. Only a change
//! within one page is made where it is.
use crate::inodes::{has_disk_worker, is_kept, lacks_room, no_room};
use crate::memory_files::ANONYMOUS;
use crate::needs::Need;
use crate::reads::mark_used;
use crate::saves::had_changes;
use abi::Refusal;
use abi::layout::{Durable, Errno, map_page, mode_flag, page_state, store};
use ground::Cut;
use ground::edit::Edit;
use ground::free::Free;
use ground::ids::{InodeId, PageId};
use ground::packed::Packed;
use ground::tables::store::{Inode, PAGE_BYTES, PAGE_WORDS, Place, head, mount, page_count};
use ground::word::{Named, Word};

pub const DIRECT: u32 = store::DIRECT_PAGES as u32;
/// The first page addressed through two levels of the map.
pub const DOUBLE: u32 = DIRECT + PAGE_WORDS;
/// The largest file: as many pages as the map can name.
pub const LARGEST: f64 = (DOUBLE + PAGE_WORDS * PAGE_WORDS) as f64 * PAGE_BYTES as f64;

/// The page that this place of a file is on.
#[inline(always)]
pub fn page_index(position: f64) -> u32 {
    (position / PAGE_BYTES as f64) as u32
}
/// Where on that page.
#[inline(always)]
pub fn page_offset(position: f64, index: u32) -> u32 {
    (position - index as f64 * PAGE_BYTES as f64) as u32 % PAGE_BYTES
}
/// So many pages have the first `size` bytes.
#[inline(always)]
pub fn pages_of(size: f64) -> u32 {
    let whole = page_index(size);
    if whole as f64 * PAGE_BYTES as f64 == size {
        whole
    } else {
        whole + 1
    }
}

/// Why a step has brought nothing.
#[derive(Clone, Copy)]
pub enum Halt<Retry = core::convert::Infallible> {
    Refused(Refusal),
    /// Somebody was changing the file. Look again.
    Torn(Retry),
    /// This page of the file is only on disk.
    Cold(u32),
}
impl<Retry: Copy> From<Refusal> for Halt<Retry> {
    #[inline(always)]
    fn from(refusal: Refusal) -> Self {
        Halt::Refused(refusal)
    }
}
impl<Retry: Copy> From<Errno> for Halt<Retry> {
    #[inline(always)]
    fn from(errno: Errno) -> Self {
        Halt::Refused(errno.into())
    }
}
impl<Retry: Copy> ground::lock::Ending for Halt<Retry> {
    #[inline(always)]
    fn takes_back(self) -> bool {
        true
    }
}

// The map

/// Which word of the map is for a page.
#[derive(Clone, Copy)]
enum Way {
    Direct(u32),
    /// At this place of the page behind `indirect`.
    First(u32),
    /// At the second place of the page that is at the first place of the page behind `double`.
    Other(u32, u32),
}
impl Way {
    #[inline(always)]
    fn to(index: u32) -> Way {
        if index < DIRECT {
            return Way::Direct(index);
        }
        let rest = index - DIRECT;
        if rest < PAGE_WORDS {
            return Way::First(rest);
        }
        let rest = rest - PAGE_WORDS;
        Way::Other(rest / PAGE_WORDS, rest % PAGE_WORDS)
    }
}
/// The first page whose number is on the same page of the map as that of `index`.
#[inline(always)]
pub fn first_of_map(index: u32) -> u32 {
    match Way::to(index) {
        Way::Direct(_) => 0,
        Way::First(at) | Way::Other(_, at) => index - at,
    }
}
/// What the map says about a page. A page of the map that is missing has only holes, and one that is on disk has pages on disk.
#[inline(always)]
pub fn place_of(row: &Inode, index: u32) -> Place {
    match Way::to(index) {
        Way::Direct(at) => row.direct().at(at).get(),
        Way::First(at) => within(row.indirect().get(), at),
        Way::Other(map, at) => within(within(row.double().get(), map), at),
    }
}
/// The numbers on the way may be torn, so each is cut to one that exists.
#[inline(always)]
fn within(map: Place, at: u32) -> Place {
    match map {
        Place::Hole | Place::OnDisk => map,
        Place::In(page) => page.map().at(at).get(),
    }
}
/// The word of the map for a page, where there is one in memory.
#[inline(always)]
pub fn word_of(row: &'static Inode, index: u32) -> Option<&'static Word<Place>> {
    match Way::to(index) {
        Way::Direct(at) => Some(row.direct().at(at)),
        Way::First(at) => word_within(row.indirect(), at),
        Way::Other(map, at) => word_within(word_within(row.double(), map)?, at),
    }
}
#[inline(always)]
fn word_within(map: &Word<Place>, at: u32) -> Option<&'static Word<Place>> {
    match map.get() {
        Place::In(page) => Some(page.map().at(at)),
        Place::Hole | Place::OnDisk => None,
    }
}
/// The word that leads to a page of the map, where that word is in memory. `map` is its number in `layout::map_page`.
#[inline(always)]
pub fn word_of_map(row: &'static Inode, map: i32) -> Option<&'static Word<Place>> {
    match map {
        map_page::FIRST => Some(row.indirect()),
        map_page::MAPS => Some(row.double()),
        _ => word_within(row.double(), other_map(map)),
    }
}
/// Which one this is of the pages of the map that have a page of their own to name them.
#[inline(always)]
fn other_map(map: i32) -> u32 {
    let at = map_page::OTHERS.wrapping_sub(map) as u32;
    if at >= PAGE_WORDS {
        ground::trap();
    }
    at
}
/// The first page of the file to which an entry of this page of the map leads.
#[inline(always)]
pub fn first_behind(map: i32, entry: u32) -> u32 {
    match map {
        map_page::FIRST => DIRECT + entry,
        map_page::MAPS => DIRECT + (entry + 1) * PAGE_WORDS,
        _ => DIRECT + (other_map(map) + 1) * PAGE_WORDS + entry,
    }
}
/// The page of the map that is on disk and has to come first on the way to the page at `index`.
#[inline(always)]
pub fn missing_map(row: &Inode, index: u32) -> Option<i32> {
    let on_disk = |place: Place, map: i32| (place == Place::OnDisk).then_some(map);
    match Way::to(index) {
        Way::Direct(_) => None,
        Way::First(_) => on_disk(row.indirect().get(), map_page::FIRST),
        Way::Other(map, _) => {
            let maps = row.double().get();
            on_disk(maps, map_page::MAPS)
                .or_else(|| on_disk(within(maps, map), map_page::OTHERS - map as i32))
        }
    }
}
/// The same for a page that is written now. What is missing of the map is made.
#[inline(always)]
fn made_word(
    edit: Edit,
    inode: InodeId,
    index: u32,
    spared: Spared,
) -> Result<&'static Word<Place>, Halt> {
    Ok(made_run(edit, inode, index, spared)?.word(inode, index))
}
/// The words of the map for pages that follow each other in a file, up to the one at `end`.
#[derive(Clone, Copy)]
pub struct Run {
    /// The page that has them, or nothing for those in the row of the file.
    map: Option<PageId>,
    first: u32,
    pub end: u32,
}
impl Run {
    #[inline(always)]
    pub fn word(self, inode: InodeId, index: u32) -> &'static Word<Place> {
        match self.map {
            None => inode.row().direct().at(index),
            Some(map) => map.map().at(index - self.first),
        }
    }
}
/// The run that has the word for the page at `index`, which is written now. What is missing of the map is made.
#[inline(always)]
pub fn made_run(edit: Edit, inode: InodeId, index: u32, spared: Spared) -> Result<Run, Halt> {
    if index < DIRECT {
        return Ok(Run {
            map: None,
            first: 0,
            end: DIRECT,
        });
    }
    let map = made_map(edit, inode, index, spared).unpack()?;
    let first = first_of_map(index);
    Ok(Run {
        map: Some(map),
        first,
        end: first + PAGE_WORDS,
    })
}
/// Why a page of the map cannot be had.
#[derive(Clone, Copy)]
enum Missing {
    Room(Refusal),
    OnDisk,
}
#[inline(never)]
fn made_map(
    edit: Edit,
    inode: InodeId,
    index: u32,
    spared: Spared,
) -> Packed<Result<PageId, Halt>> {
    let row = inode.row();
    let made = |word: &Word<Place>, name: i32| made_within(edit, inode, word, name, spared);
    let map = match Way::to(index) {
        Way::Direct(_) | Way::First(_) => made(row.indirect(), map_page::FIRST),
        Way::Other(map, _) => made(row.double(), map_page::MAPS)
            .and_then(|maps| made(maps.map().at(map), map_page::OTHERS - map as i32)),
    };
    Packed::new(map.map_err(|missing| match missing {
        Missing::Room(refusal) => Halt::Refused(refusal),
        Missing::OnDisk => Halt::Cold(index),
    }))
}
#[inline(always)]
fn made_within(
    edit: Edit,
    inode: InodeId,
    word: &Word<Place>,
    name: i32,
    spared: Spared,
) -> Result<PageId, Missing> {
    match word.get() {
        Place::In(page) => Ok(page),
        Place::OnDisk => Err(Missing::OnDisk),
        Place::Hole => {
            let page = new_page(edit, inode, name, false, spared).unpack();
            let page = page.map_err(Missing::Room)?;
            page.bytes().clear();
            edit.set(word, Place::In(page));
            Ok(page)
        }
    }
}

// Taking pages

/// So many pages this change has to leave to others.
#[derive(Clone, Copy)]
pub struct Spared(u32);
impl Spared {
    pub const NONE: Spared = Spared(0);
    /// For a change that needs about `count` pages. A sixteenth of all is only for programs that need few: whoever has taken more
    /// than that since the disk Worker has saved everything leaves it to them.
    #[inline(always)]
    pub fn by(edit: Edit, count: u32) -> Spared {
        if !has_disk_worker() {
            return Spared::NONE;
        }
        let area = edit.worker().area();
        let commits = head().commits().get();
        if !area.taken_since().is(commits) {
            area.taken().put(0);
            area.taken_since().put(commits);
        }
        if area.taken().get() + count > few_pages() {
            Spared(page_count() >> 4)
        } else {
            Spared::NONE
        }
    }
}
/// So many a program may take without leaving any to others. As many stay free for what is loaded from the disk.
#[inline(always)]
fn few_pages() -> u32 {
    (page_count() >> 6).max(4)
}
/// A page for the bytes of a file, or for a part of its map when `name` is a number of `layout::map_page`. `replaces` when another
/// one was in its place, so that the file doesn't grow and has as many pages as before.
#[inline(never)]
fn new_page(
    edit: Edit,
    inode: InodeId,
    name: i32,
    replaces: bool,
    spared: Spared,
) -> Packed<Result<PageId, Refusal>> {
    Packed::new(take_page(edit, inode, name, replaces, spared))
}
#[inline(always)]
fn take_page(
    edit: Edit,
    inode: InodeId,
    name: i32,
    replaces: bool,
    spared: Spared,
) -> Result<PageId, Refusal> {
    let volume = inode.row().volume().get();
    let is_in_memory = volume != store::FIRST_VOLUME;
    let is_map = name < 0;
    if !replaces {
        if is_in_memory && is_volume_full(volume, 1, is_map.into()) {
            return Err(Errno::ENOSPC.into());
        }
        if is_memory_spent(volume, 0) {
            return Err(after_a_save(edit));
        }
    }
    // One to take again is on the list for the disk.
    let again = if is_map || is_in_memory {
        None
    } else {
        page_again(edit)
    };
    let page = match again {
        Some(page) => page,
        None => fresh_page(edit, volume, spared)?,
    };
    if !replaces {
        count_pages(edit, volume, 1);
    }
    if is_in_memory {
        if is_map {
            edit.add_hot(first_mount_maps(), 1);
        }
        // Before the cache is full, so that whoever writes need not wait.
        if head().pages_left().get() < (page_count() >> 2) as i32 {
            edit.is_for_room();
        }
    }
    let row = page.row();
    let mut notes = edit.notes();
    let of = notes.note_hot(row.inode());
    let index = notes.note_hot(row.index());
    let place = notes.note_hot(row.place());
    let marked = notes.mark();
    marked.put(of, Some(inode));
    marked.put(index, name);
    marked.put(place, 0);
    row.used().put(0);
    Ok(page)
}
#[inline(always)]
fn first_mount_maps() -> &'static Word<i32> {
    mount(store::FIRST_VOLUME).maps()
}
/// How many more maps the memory volumes can keep in the shared cache.
#[inline(always)]
pub fn maps_left() -> i32 {
    page_count() as i32 / store::MEMORY_PARTS - first_mount_maps().get()
}
/// Whether the pages of a volume count only in its own row. It has the system's own files, which take nothing from what all others
/// may have together.
#[inline(always)]
fn has_own_room(volume: i32) -> bool {
    volume != ANONYMOUS && !mount(volume).own_room().is(0)
}
/// Whether a volume in memory may not have so many `pages` more, of which `maps` are of the map, or all of them together may not. No disk
/// can help then.
#[inline(always)]
fn is_volume_full(volume: i32, pages: i32, maps: i32) -> bool {
    left_of(volume) < pages
        || !has_own_room(volume) && left_of(store::FIRST_VOLUME) < pages
        || maps > 0 && maps_left() < maps
}
/// How many pages of the map lead to the first `pages` of a file.
#[inline(always)]
fn maps_of(pages: u32) -> u32 {
    let mapped = pages.saturating_sub(DIRECT);
    if mapped <= PAGE_WORDS {
        return (mapped > 0).into();
    }
    // The first one, the one that leads to the others, and those.
    2 + (mapped - PAGE_WORDS).div_ceil(PAGE_WORDS)
}
/// Refuses what all writes of `size` bytes to a file without any pages would be refused for. Whether a disk takes them, nobody knows
/// before, unless it has just refused others.
#[inline(always)]
pub fn has_room_for(edit: Edit, volume: i32, size: f64) -> Result<(), Refusal> {
    if size == 0.0 {
        return Ok(());
    }
    if lacks_room(volume) {
        return Err(no_room(edit, volume, 0));
    }
    if size > LARGEST {
        return Err(Errno::EFBIG.into());
    }
    let pages = pages_of(size);
    let is_first = volume == store::FIRST_VOLUME;
    // Those of the first volume are not counted.
    let maps = if is_first { 0 } else { maps_of(pages) as i32 };
    let all = pages as i32 + maps;
    if is_first && !head().durable().is(Durable::Worker) {
        return Ok(());
    }
    if is_volume_full(volume, all, maps) {
        return Err(Errno::ENOSPC.into());
    }
    if is_memory_spent(volume, all - 1) {
        return Err(after_a_save(edit));
    }
    Ok(())
}
/// How many pages more the files of a volume may have. On the disk nobody knows before.
#[inline(always)]
pub fn pages_left(volume: i32) -> i32 {
    if has_own_room(volume) {
        return left_of(volume);
    }
    if volume != store::FIRST_VOLUME {
        return left_of(volume).min(left_in_memory());
    }
    if head().durable().is(Durable::Worker) {
        left_in_memory()
    } else {
        i32::MAX
    }
}
/// Whether a volume may have more than `pages` new ones, whatever all others have.
#[inline(always)]
pub fn may_have_more(volume: i32, pages: i32) -> bool {
    left_of(volume) > pages
}
#[inline(always)]
fn left_of(volume: i32) -> i32 {
    let row = mount(if volume == ANONYMOUS {
        store::FIRST_VOLUME
    } else {
        volume
    });
    row.limit().get() - row.pages().get()
}
/// How many pages all files in memory may still get together. Where nothing is saved, those of the first volume are among them:
/// what the disk Worker had after the last time, and what has changed since.
#[inline(always)]
pub fn left_in_memory() -> i32 {
    let left = left_of(store::FIRST_VOLUME);
    let head = head();
    if !head.durable().is(Durable::Worker) {
        return left;
    }
    let kept = head.disk_pages().load() - head.disk_free().load();
    left - kept - head.dirty_page_count().get() as i32
}
/// Whether that is nothing any more once `pages` are taken, and both this volume and the first one have a part in it.
#[inline(always)]
pub fn is_memory_spent(volume: i32, pages: i32) -> bool {
    head().durable().is(Durable::Worker) && !has_own_room(volume) && left_in_memory() <= pages
}
/// What was changed in the first volume may have made room, which only the disk Worker can tell once it has everything. So until
/// then the call waits for that, and afterwards there is none.
#[inline(always)]
pub fn after_a_save(edit: Edit) -> Refusal {
    if had_changes(edit) {
        // Without a save the disk Worker would write all of it and still have one to end.
        Need::Save(0).note(edit.worker().area())
    } else {
        Errno::ENOSPC.into()
    }
}
/// The files of a volume in memory have so many pages more, and with them all in memory together. A page that takes the place of
/// another one changes nothing, wherever the old one was: both count as one from the first moment on, or a write that just fits
/// would find no room.
#[inline(always)]
pub fn count_pages(edit: Edit, volume: i32, more: i32) {
    if volume == store::FIRST_VOLUME {
        return;
    }
    if volume != ANONYMOUS {
        edit.add_hot(mount(volume).pages(), more);
    }
    if !has_own_room(volume) {
        edit.add_hot(mount(store::FIRST_VOLUME).pages(), more);
    }
}
/// An unsaved page that was replaced or cut off. It is still on the list for the disk and stays there. Without this, a program
/// that writes the same pages over and over would fill the cache with pages that nobody has any more.
#[inline(always)]
fn page_again(edit: Edit) -> Option<PageId> {
    let page = head().page_again().get()?;
    edit.set_hot(head().page_again(), page.row().again().get());
    edit.set_hot(page.row().state(), page_state::DIRTY);
    Some(page)
}
#[inline(always)]
fn fresh_page(edit: Edit, volume: i32, spared: Spared) -> Result<PageId, Refusal> {
    if has_disk_worker() && head().pages_left().get() <= kept_pages(volume, spared) as i32 {
        return Err(no_room(edit, volume, pages_of_step(volume)));
    }
    let page = Free::<PageId>::find(edit.quiet()).ok_or_else(|| no_room(edit, volume, 0))?;
    let page = page.take(*edit).id();
    edit.add_hot(head().pages_left(), -1);
    edit.set_hot(page.row().state(), 0);
    let taken = edit.worker().area().taken();
    taken.put(taken.get() + 1);
    Ok(page)
}
/// So many pages stay free when a file of this volume takes one: for loads, for others, and for a step of a write to memory.
#[inline(always)]
pub fn kept_pages(volume: i32, spared: Spared) -> u32 {
    let for_memory = if volume == store::FIRST_VOLUME {
        one_step()
    } else {
        0
    };
    few_pages() + spared.0 + for_memory
}
/// So many pages of the map one step of a write can need.
pub const MAPS_OF_A_STEP: u32 = 3;
/// A step of a write takes this many pages when there are too few for more. The disk Worker can always make room for them.
#[inline(always)]
pub fn small_step() -> u32 {
    (page_count() >> 4).min(store::WRITE_PAGES as u32)
}
/// The same with pages of the map.
#[inline(always)]
fn one_step() -> u32 {
    small_step() + MAPS_OF_A_STEP
}
/// So many have to be free for one such step, whoever makes it.
#[inline(always)]
pub fn pages_of_step(volume: i32) -> u32 {
    kept_pages(volume, Spared(page_count() >> 4)) + one_step()
}

// Changing and freeing pages

/// What a change does to one page.
#[derive(Clone, Copy)]
pub struct Extent {
    /// It is the only page that changes. So the old one will do, unless the disk Worker is just saving it.
    pub is_alone: bool,
    /// A part of it stays as it is.
    pub keeps_some: bool,
}
/// The page at `index` to write into, or a new one in its place with what must be kept of it. The disk Worker saves it. Whoever
/// calls gives the old one back with [`give_back`], but not before the change has all its pages: one that is taken again at once
/// would be written over, and an undo would bring it back.
#[inline(never)]
pub fn page_to_write(
    edit: Edit,
    inode: InodeId,
    index: u32,
    extent: Extent,
    spared: Spared,
) -> Packed<Result<PageId, Halt>> {
    Packed::new(find_page_to_write(edit, inode, index, extent, spared))
}
#[inline(always)]
fn find_page_to_write(
    edit: Edit,
    inode: InodeId,
    index: u32,
    extent: Extent,
    spared: Spared,
) -> Result<PageId, Halt> {
    let word = made_word(edit, inode, index, spared)?;
    let old = word.get();
    // What is replaced as a whole need not be fetched first.
    if old == Place::OnDisk && extent.keeps_some {
        return Err(Halt::Cold(index));
    }
    if let Place::In(page) = old
        && extent.is_alone
        && page.row().state().get() & page_state::FROZEN == 0
    {
        mark_used(page);
        dirty_page(edit, page);
        return Ok(page);
    }
    replace_page(edit, inode, index, word, old, extent, spared).map_err(Halt::from)
}
/// A full replacement of page zero uses a direct word and needs no old contents, even on disk.
#[inline(always)]
pub fn replace_first(edit: Edit, inode: InodeId) -> Result<(PageId, Place), Refusal> {
    const WHOLE: Extent = Extent {
        is_alone: false,
        keeps_some: false,
    };
    let word = inode.row().direct().at(0);
    let old = word.get();
    let page = replace_page(edit, inode, 0, word, old, WHOLE, Spared::NONE)?;
    Ok((page, old))
}
#[inline(always)]
fn replace_page(
    edit: Edit,
    inode: InodeId,
    index: u32,
    word: &Word<Place>,
    old: Place,
    extent: Extent,
    spared: Spared,
) -> Result<PageId, Refusal> {
    let page = new_page(edit, inode, index as i32, old != Place::Hole, spared).unpack()?;
    if old == Place::OnDisk {
        lose_place(edit, inode.row().volume().get());
    }
    match old {
        _ if !extent.keeps_some => {}
        Place::In(old) => page.bytes().take(old.bytes()),
        Place::Hole | Place::OnDisk => page.bytes().clear(),
    }
    edit.set_hot(word, Place::In(page));
    if extent.is_alone && matches!(old, Place::In(_)) {
        mark_used(page);
    }
    dirty_page(edit, page);
    Ok(page)
}
/// The disk Worker has to save this page.
#[inline(always)]
fn dirty_page(edit: Edit, page: PageId) {
    let row = page.row();
    let is_kept = row
        .inode()
        .get()
        .is_some_and(|inode| is_kept(inode.row().volume().get()));
    if !is_kept {
        return;
    }
    edit.is_for_disk();
    let state = row.state().get();
    if state & page_state::DIRTY != 0 {
        return;
    }
    edit.set_hot(row.state(), state | page_state::DIRTY);
    edit.set_hot(row.place(), 0);
    edit.set_hot(row.next_dirty(), head().dirty_pages().get());
    edit.set_hot(head().dirty_pages(), page.word());
    edit.add_hot(head().dirty_page_count(), 1);
}
/// Its file has a page less.
#[inline(never)]
pub fn free_page(edit: Edit, page: PageId) {
    let row = page.row();
    let volume = row
        .inode()
        .get()
        .map_or(store::FIRST_VOLUME, |inode| inode.row().volume().get());
    count_pages(edit, volume, -1);
    if volume != store::FIRST_VOLUME && row.index().get() < 0 {
        edit.add_hot(first_mount_maps(), -1);
    }
    give_back(edit, page);
}
/// No file has it any more. One that the disk Worker is at stays on its list. This counts nothing, because another one may be in its
/// place.
#[inline(never)]
pub fn give_back(edit: Edit, page: PageId) {
    let row = page.row();
    let state = row.state().get();
    if state != 0 {
        edit.set_hot(row.state(), state | page_state::DROPPED);
    }
    if state & page_state::DIRTY != 0 {
        edit.set_hot(row.again(), head().page_again().get());
        edit.set_hot(head().page_again(), Some(page));
    }
    if state != 0 {
        return;
    }
    release_page(edit, page);
}
/// Anybody can take this page now. Its state is 0.
#[inline(always)]
pub fn release_page(edit: Edit, page: PageId) {
    let row = page.row();
    let mut notes = edit.notes();
    let place = notes.note_hot(row.place());
    let next = notes.note_hot(row.next());
    let free = notes.note_hot(head().page_free());
    let left = notes.note_hot(head().pages_left());
    let marked = notes.mark();
    marked.put(place, 0);
    marked.put(next, free.get());
    marked.put(free, Some(page));
    marked.put(left, left.get() + 1);
}
/// No map names a page any more that is not in memory. Of a volume in memory the disk Worker has it. Whether the file has a page
/// less is for the caller to count.
#[inline(always)]
pub fn lose_place(edit: Edit, volume: i32) {
    if volume == store::FIRST_VOLUME {
        return;
    }
    edit.add(head().places_lost(), 1);
    if head().places_lost().get() >= store::PLACES_LOST_LEAST {
        edit.is_for_room();
    }
}

// Shorter files

/// Before a file gets pages that may be behind its end, in the same change.
/// Without this mark a cut does not look for them, and they stay charged.
#[inline(always)]
pub fn note_reserved(edit: Edit, row: &Inode) {
    edit.set(row.mode(), row.mode().get().with(mode_flag::RESERVED));
}

/// Cut a file in bounded steps. Even a resize to the current length
/// can remove a reservation beyond EOF. Inlining the map walk into
/// last-close cleanup makes rename spill to the Wasm memory stack.
#[inline(never)]
pub fn cut_pages(edit: Edit, inode: InodeId, end: u32, keep: u32) -> u32 {
    let row = inode.row();
    let mode = row.mode().get();
    let has_mark = mode.has(mode_flag::RESERVED);
    let end = if has_mark {
        allocated_end(row, end)
    } else {
        end
    };
    // drop_maps can discard a saved leaf beyond EOF that allocated_end
    // cannot see, even when the file stays the same size or grows.
    edit.add(inode.losses(), 1);
    let left = free_down(edit, inode, end, keep);
    if has_mark && left <= keep {
        edit.set(row.mode(), mode.without(mode_flag::RESERVED));
    }
    if left < row.cut().get() && is_kept(row.volume().get()) {
        edit.set(row.cut(), left);
    }
    drop_maps(edit, inode, left);
    left
}
/// Whether the file has any page, in memory or on the disk.
#[inline(always)]
pub fn has_pages(row: &Inode) -> bool {
    row.direct().iter().any(|place| !place.is(Place::Hole))
        || row.indirect().get() != Place::Hole
        || row.double().get() != Place::Hole
}
/// Behind the last page that the map of a file can name, as far as it goes now. Its size says less when it isn't that of these pages.
#[inline(always)]
pub fn most_named(row: &Inode) -> u32 {
    if row.double().get() != Place::Hole {
        return pages_of(LARGEST);
    }
    if row.indirect().get() != Place::Hole {
        return DIRECT + PAGE_WORDS;
    }
    DIRECT
}
/// A stopped allocation can leave zero pages beyond EOF. Look at most
/// at the outer map and its last resident leaf, or at the pages that the
/// row itself names. Do not spend a normal truncate's scan budget on the
/// unused tail of the address space.
#[inline(always)]
fn allocated_end(row: &Inode, end: u32) -> u32 {
    let (mut map, mut first) = (row.indirect().get(), DIRECT);
    if let Place::In(maps) = row.double().get() {
        let start = end.saturating_sub(DOUBLE) / PAGE_WORDS;
        let resident = |&at: &u32| matches!(maps.map().at(at).get(), Place::In(_));
        if let Some(at) = (start..PAGE_WORDS).rev().find(resident) {
            map = maps.map().at(at).get();
            first = DOUBLE + at * PAGE_WORDS;
        }
    }
    match map {
        Place::In(leaf) => leaf_end(leaf, first, end),
        Place::Hole | Place::OnDisk => direct_end(row, end),
    }
}
#[inline(always)]
fn direct_end(row: &Inode, end: u32) -> u32 {
    let is_used = |&at: &u32| !row.direct().at(at).is(Place::Hole);
    let last = (end..DIRECT).rev().find(is_used);
    last.map_or(end, |at| at + 1)
}
/// Even if the last leaf is now empty, earlier ones may still hold pages.
#[inline(never)]
fn leaf_end(leaf: PageId, first: u32, end: u32) -> u32 {
    for at in (end.saturating_sub(first)..PAGE_WORDS).rev() {
        if !leaf.map().at(at).is(Place::Hole) {
            return first + at + 1;
        }
    }
    end.max(first)
}
/// Holes cost next to nothing: a program can make a file of 4 GiB with one call.
#[inline(always)]
fn free_down(edit: Edit, inode: InodeId, mut index: u32, keep: u32) -> u32 {
    let row = inode.row();
    let mut freed = 0;
    for _ in 0..store::STEP_LOOKS {
        if index <= keep || freed == store::STEP_PAGES {
            break;
        }
        // The whole page of the map is missing. One on disk is made later without what was cut off.
        let Some(word) = word_of(row, index - 1) else {
            index = keep.max(first_of_map(index - 1));
            continue;
        };
        index -= 1;
        let place = word.get();
        if place == Place::Hole {
            continue;
        }
        edit.set(word, Place::Hole);
        match place {
            Place::In(page) => free_page(edit, page),
            Place::Hole | Place::OnDisk => {
                count_pages(edit, row.volume().get(), -1);
                lose_place(edit, row.volume().get());
            }
        }
        freed += 1;
    }
    index.max(keep)
}
/// Frees the pages of the map that name none of the first `keep` pages.
#[inline(never)]
fn drop_maps(edit: Edit, inode: InodeId, keep: u32) {
    let row = inode.row();
    if let Place::In(maps) = row.double().get() {
        for at in keep.saturating_sub(DOUBLE).div_ceil(PAGE_WORDS)..PAGE_WORDS {
            drop_map(edit, maps.map().at(at));
        }
    }
    if keep <= DOUBLE {
        drop_map(edit, row.double());
    }
    if keep <= DIRECT {
        drop_map(edit, row.indirect());
    }
}
#[inline(always)]
pub fn drop_map(edit: Edit, map: &Word<Place>) {
    let place = map.get();
    if place == Place::Hole {
        return;
    }
    edit.set(map, Place::Hole);
    if let Place::In(page) = place {
        free_page(edit, page);
    }
}
