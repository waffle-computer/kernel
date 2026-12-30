//! A size that crosses several parts, or needs more pages than one edit can
//! take. Each step holds Busy of one part at most. The size changes once, in
//! an edit that looks again at everything the steps before have relied on.
//!
//! A longer file: charge the pages, clear each home behind the end, publish.
//! A shorter one: publish and free the pages, then clear each home. With more
//! pages than one edit can free, each edit publishes how far it has come, as
//! for a file that nobody maps. Only the homes can keep old bytes behind the
//! end, and every growth clears them. So a Worker may stop between any two
//! steps.
use super::access::{self, Part};
use super::backing::Exposed;
use crate::asks::identity;
use crate::calls::{Caller, begin};
use crate::cuts::{drop_charged, end_charged, end_cut, note_charged};
use crate::inodes::{dirty_inode, lacks_room, no_room};
use crate::memory_files::seals;
use crate::needs::{Need, TRANSFER};
use crate::notices::{By, tell, tell_open};
use crate::pages::{Halt, pages_of};
use crate::writes::{self, Stopped, write_edit};
use abi::layout::{Errno, told};
use abi::mappings::{Goal, MappingResize, Progress, Resize};
use abi::{Answer, Numbered, Refusal};
use ground::Cut;
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::{FileId, HandleId, InodeId, Node, Owner};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::Area;
use ground::tables::store::{Inode, PAGE_BYTES};
use ground::word::Named;

/// Beside the two numbers for one part, see `needs`.
pub(crate) const RESIZE: i32 = TRANSFER + 1;
/// The gap of the next write is prepared. The first step of that call turns
/// it into `PREPARED`, so it is good for one call.
const READY: i32 = RESIZE + 1;
const PREPARED: i32 = READY + 1;

/// The thread keeps the file of a `truncate` by its path. When a handler has
/// run since, it can keep none or another one, and that call begins anew. Once
/// the length is there, the call needs no such file.
const KEPT: i32 = -1;

const _: MappingResize = mapping_resize;

/// Which file a call is for. Another can be behind the descriptor when a
/// handler comes back, even in the same row, but no other has this number.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Whose {
    inode: InodeId,
    number: i32,
}
impl Whose {
    #[inline(always)]
    fn of(inode: InodeId) -> Whose {
        Whose {
            inode,
            number: identity(inode.row()),
        }
    }
    /// The file itself, as long as somebody has it open or can find it.
    #[inline(always)]
    fn there(self) -> Option<InodeId> {
        let row = self.inode.row();
        let is_used = !row.links().is(0) || !row.opens().is(0);
        (is_used && Whose::of(self.inode) == self).then_some(self.inode)
    }
}

/// Says that `mapping_resize` has to do this. The host begins at once.
#[inline(always)]
pub(super) fn ask(area: &Area, inode: InodeId, goal: Goal, end: f64) {
    put(area, goal as u32, end);
    area.need_of().put(Some(inode));
    area.need_count().put(Whose::of(inode).number as u32);
    area.need_first().put(RESIZE);
}
#[inline(always)]
fn put(area: &Area, first: u32, size: f64) {
    let bits = size.to_bits();
    let out = area.reply();
    out.at(1).put(first as i32);
    out.at(2).put(bits as i32);
    out.at(3).put((bits >> u32::BITS) as i32);
}
#[inline(always)]
fn taken(area: &Area) -> (u32, f64) {
    let out = area.reply();
    let (low, high) = (out.at(2).get() as u32, out.at(3).get() as u32);
    let bits = u64::from(high) << u32::BITS | u64::from(low);
    (out.at(1).get() as u32, f64::from_bits(bits))
}

/// A prepared gap is good for the first attempts of one call.
#[inline(always)]
pub(super) fn next_call(area: &Area) {
    let next = match area.need_first().get() {
        READY => PREPARED,
        RESIZE | PREPARED => 0,
        _ => return,
    };
    area.need_first().put(next);
}
/// This call says in another way that there is more to do.
#[inline(always)]
pub(super) fn forget(area: &Area) {
    if area.need_first().is(RESIZE) {
        area.need_first().put(0);
    }
}
/// The call that asks has cut the file before, while nobody had mapped what it
/// cut. So the resize begins in the middle of that.
#[inline(always)]
pub(crate) fn goes_on(area: &Area) {
    if area.need_first().is(RESIZE) {
        area.reply().at(1).put(Goal::Cut as i32);
    }
}
/// The same call begins once more, with fewer bytes.
#[inline(always)]
pub(crate) fn once_more(area: &Area) {
    if area.need_first().is(PREPARED) {
        area.need_first().put(READY);
    }
}
/// Whether all up to `pos` is prepared, and still is.
#[inline(always)]
pub(super) fn is_prepared(
    quiet: Quiet,
    area: &Area,
    inode: InodeId,
    pos: u64,
) -> Result<bool, Halt> {
    if !area.need_first().is(PREPARED) || !area.need_of().is(Some(inode)) {
        return Ok(false);
    }
    let (losses, old) = taken(area);
    let end = u64::from(area.need_count().get()) * u64::from(PAGE_BYTES);
    let row = inode.row();
    if pos > end || !row.size().is(old) || !inode.losses().is(losses) {
        return Ok(false);
    }
    let gap = Exposed {
        inode,
        from: old as u64,
        end: pos,
    };
    Ok(gap.missing(quiet)?.is_nothing())
}

/// The host keeps this between two steps, all 64 bytes of it on the stage.
#[derive(Clone, Copy)]
struct Plan {
    file: Whose,
    goal: Goal,
    end: u64,
    /// The size that the plan is for. Once a part is cut off, how far old
    /// bytes go: a cut has none before that, and `Clear` begins with it.
    old: u64,
    losses: u32,
    /// Homes before this byte are clear.
    cursor: u64,
    seen: Seen,
}
/// The page can ask for a change only while the file is as it has seen it. These
/// are the stamps of that, or 0 where it doesn't matter.
#[derive(Clone, Copy)]
struct Seen {
    since: i64,
    /// A step that charges pages puts a new stamp on the contents. This is the
    /// last one, so any other is somebody else's.
    own: i64,
    changed: i64,
}
/// No page is charged yet, and no home is clear.
const NOWHERE: u64 = u64::MAX;

mod slot {
    const BYTES: u32 = size_of::<u64>() as u32;
    /// The upper half has the row of the file.
    pub const GOAL: u32 = 0;
    pub const END: u32 = BYTES;
    pub const OLD: u32 = 2 * BYTES;
    pub const CURSOR: u32 = 3 * BYTES;
    /// The upper half has the number of the file.
    pub const LOSSES: u32 = 4 * BYTES;
    pub const SINCE: u32 = 5 * BYTES;
    pub const OWN: u32 = 6 * BYTES;
    pub const CHANGED: u32 = 7 * BYTES;
}
#[inline(always)]
fn pair(low: u32, high: i32) -> u64 {
    u64::from(high as u32) << u32::BITS | u64::from(low)
}
#[inline(always)]
fn high(pair: u64) -> i32 {
    (pair >> u32::BITS) as i32
}

impl Plan {
    #[inline(always)]
    fn begin(me: Caller) -> Result<Progress, Errno> {
        let area = me.area();
        if !area.need_first().is(RESIZE) {
            return Err(Errno::EINVAL);
        }
        let inode = area.need_of().get().ok_or(Errno::EINVAL)?;
        let number = area.need_count().get() as i32;
        let (goal, end) = taken(area);
        let goal = Goal::from_number(goal as i32).ok_or(Errno::EINVAL)?;
        let mut end = end as u64;
        let mut seen = Seen::by(me);
        if goal == Goal::Gap {
            // Whole pages, so that a ticket says how far it goes in one word.
            end = end.next_multiple_of(PAGE_BYTES.into());
            // The write that comes next asks that by itself.
            seen = Seen::NOTHING;
        }
        if goal == Goal::Cut {
            // Its own cut has changed what the page has seen.
            seen = Seen::NOTHING;
        }
        let plan = Plan {
            file: Whose { inode, number },
            goal,
            end,
            old: 0,
            losses: 0,
            cursor: NOWHERE,
            seen,
        };
        plan.save(area);
        Ok(plan.progress())
    }
    #[inline(always)]
    fn load(area: &Area) -> Result<Plan, Errno> {
        let stage = area.stage();
        let (goal, losses) = (stage.long(slot::GOAL), stage.long(slot::LOSSES));
        Ok(Plan {
            file: Whose {
                inode: InodeId::from_word(high(goal)).ok_or(Errno::EINVAL)?,
                number: high(losses),
            },
            goal: Goal::from_number(goal as i32).ok_or(Errno::EINVAL)?,
            end: stage.long(slot::END),
            old: stage.long(slot::OLD),
            losses: losses as u32,
            cursor: stage.long(slot::CURSOR),
            seen: Seen::load(area),
        })
    }
    #[inline(always)]
    fn save(&self, area: &Area) {
        let stage = area.stage();
        let Whose { inode, number } = self.file;
        stage.put_long(slot::GOAL, pair(self.goal as u32, inode.word()));
        stage.put_long(slot::END, self.end);
        stage.put_long(slot::OLD, self.old);
        stage.put_long(slot::CURSOR, self.cursor);
        stage.put_long(slot::LOSSES, pair(self.losses, number));
        self.seen.save(area);
    }
    /// The file has the length that the call wants. The rest is for the homes.
    #[inline(always)]
    fn is_published(&self) -> bool {
        self.goal == Goal::Clear
    }
    #[inline(always)]
    fn progress(&self) -> Progress {
        match self.goal {
            Goal::Clear => Progress::Published,
            Goal::Cut => Progress::Shorter,
            Goal::Size | Goal::Grow | Goal::Gap => Progress::More,
        }
    }
}

impl Seen {
    const NOTHING: Seen = Seen {
        since: 0,
        own: 0,
        changed: 0,
    };
    /// What the call before this one has compared with the file, see `expect`.
    #[inline(always)]
    fn by(me: Caller) -> Seen {
        let asked = me.area().asked().at(0);
        if me.worker != Owner::PAGE || asked.file().get() == 0 {
            return Seen::NOTHING;
        }
        let since = asked.since().get();
        Seen {
            since,
            own: since,
            changed: asked.changed().get(),
        }
    }
    #[inline(always)]
    fn load(area: &Area) -> Seen {
        let stage = area.stage();
        Seen {
            since: stage.long(slot::SINCE) as i64,
            own: stage.long(slot::OWN) as i64,
            changed: stage.long(slot::CHANGED) as i64,
        }
    }
    #[inline(always)]
    fn save(self, area: &Area) {
        let stage = area.stage();
        stage.put_long(slot::SINCE, self.since as u64);
        stage.put_long(slot::OWN, self.own as u64);
        stage.put_long(slot::CHANGED, self.changed as u64);
    }
    /// This step has put a new stamp on the contents.
    #[inline(always)]
    fn has_changed(&mut self, row: &Inode) {
        if self.since != 0 {
            self.own = row.contents().get();
        }
    }
    /// Another length comes with another stamp, so that needs no look.
    #[inline(always)]
    fn is_still(self, row: &Inode) -> bool {
        let has_contents = self.since == 0 || row.contents().is(self.own);
        has_contents && (self.changed == 0 || row.changed().is(self.changed))
    }
}

/// The file of the call, and the open file if it has one.
#[derive(Clone, Copy)]
struct Target {
    inode: InodeId,
    handle: Option<HandleId>,
}
/// None when a handler has put something else there, or closed it. Only the
/// first step has looked at the kind of the file and at the rights, so nothing
/// else may be changed. One of `O_TRUNC` needs no right.
#[inline(always)]
fn target_of(me: Caller, fd: i32, file: Whose) -> Option<Target> {
    if fd == KEPT {
        let inode = me.thread.cuts().get().inode()?;
        return (Whose::of(inode) == file).then_some(Target {
            inode,
            handle: None,
        });
    }
    // The page can have made another call since the last step, which keeps its
    // own open file.
    if let Some(open) = me.thread.uses().get()
        && let Some(target) = opened_as(open, file)
    {
        return Some(target);
    }
    opened_as(me.descriptor(fd)?.file(), file)
}
#[inline(always)]
fn opened_as(open: FileId, file: Whose) -> Option<Target> {
    let handle = open.row().handle().get()?;
    let Some(Node::Stored(inode)) = handle.row().node().get() else {
        return None;
    };
    (Whose::of(inode) == file).then_some(Target {
        inode,
        handle: Some(handle),
    })
}

/// Says how far it is, see `Progress`. With `TRANSFER` the host clears that
/// range of the held home before anything else.
#[unsafe(no_mangle)]
pub extern "C" fn mapping_resize(caller: u32, fd: i32, action: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    run(&mut outside, me, fd, action).into()
}
#[inline(always)]
fn run(outside: &mut Outside, me: Caller, fd: i32, action: i32) -> Result<Progress, Refusal> {
    let area = me.area();
    let action = Resize::from_number(action).ok_or(Errno::EINVAL)?;
    if action == Resize::Begin {
        // One of the page stops without a word when somebody has the lock. The
        // pages of that go first, or nobody would know of them any more. The
        // tag is still there when this has to be made again.
        drop_charged(me.number())?;
        // It has no part yet, and a need would lose the state. So this only
        // keeps the plan, before the step takes the tag away.
        let progress = Plan::begin(me)?;
        access::begin_step(area);
        return Ok(progress);
    }
    access::begin_step(area);
    let caller = me.number();
    let done = match action {
        Resize::Abandon => return give_up(caller, fd).map(|()| Progress::Done),
        Resize::Ready => arm(me, fd).map(|()| Progress::Done),
        Resize::Begin | Resize::Continue => go_on(outside, me, fd),
    };
    if matches!(done, Err(Refusal::Errno(_))) {
        give_up(caller, fd)?;
    }
    done
}
#[inline(always)]
fn go_on(outside: &mut Outside, me: Caller, fd: i32) -> Result<Progress, Refusal> {
    let caller = me.number();
    let ms = host::now(outside);
    let done = write_edit::<false, _>(outside, me.worker, |edit| {
        take_step(edit, caller, fd, ms)
            .unpack()
            .map_err(Stopped::from)
    });
    let more = done.map_err(|stopped| match stopped {
        Stopped::Room(_) => Errno::ENOSPC.into(),
        Stopped::Halt(Halt::Refused(refusal)) => refusal,
        Stopped::Halt(Halt::Cold(_) | Halt::Torn) => ground::trap(),
    })?;
    if !more {
        return Ok(Progress::Done);
    }
    // The step has left the plan on the stage.
    Ok(Plan::load(me.area())?.progress())
}

/// The plan stays on the stage between two calls. A function of its own: the
/// closure of an edit that has all of this would need a stack in memory.
#[inline(never)]
fn take_step(edit: Edit, caller: u32, fd: i32, ms: f64) -> Packed<Result<bool, Halt>> {
    Packed::new(one_step(edit, Caller::of(caller), fd, ms))
}
#[inline(always)]
fn one_step(edit: Edit, me: Caller, fd: i32, ms: f64) -> Result<bool, Halt> {
    let mut plan = Plan::load(me.area())?;
    if plan.is_published() {
        let more = plan.clear_behind(edit, me)?;
        plan.save(me.area());
        return Ok(more);
    }
    let target = target_of(me, fd, plan.file).ok_or(Errno::EBADF)?;
    let more = plan.step(edit, me, target, ms).map_err(|halt| match halt {
        Halt::Cold(page) => Need::Page(target.inode, page).note(me.area()).into(),
        halt => halt,
    })?;
    // The stage is no part of the edit, but nothing can fail any more.
    plan.save(me.area());
    Ok(more)
}

/// The call ends without its size, or its program is told to stop. The pages
/// that it has charged go. A length that is published stays.
#[inline(never)]
fn give_up(caller: u32, fd: i32) -> Result<(), Refusal> {
    let (me, mut outside) = begin(caller);
    let plan = match Plan::load(me.area()) {
        Ok(plan) => plan,
        Err(errno) => {
            drop_charged(caller)?;
            return Err(errno.into());
        }
    };
    // Then it holds nothing. The page can end here while somebody has the lock.
    if plan.is_published() {
        return Ok(());
    }
    drop_charged(caller)?;
    if plan.has_cut() {
        return lock::with(&mut outside, me.worker, |locked| {
            end_short(locked, caller, fd);
            Ok(())
        });
    }
    let Plan { file, seen, .. } = plan;
    if target_of(me, fd, file).is_none() {
        return Ok(());
    }
    if fd == KEPT {
        // The page names no version beside a path.
        return lock::with(&mut outside, me.worker, |locked| {
            end_cut(locked, me.thread);
            Ok(())
        });
    }
    if seen.since == seen.own {
        return Ok(());
    }
    edit(&mut outside, me.worker, |edit| {
        give_stamp_back(edit, caller, fd);
        Ok(())
    })
}

/// When nobody has changed the file, the page can make the same call again. A
/// function of its own for the same reason as `take_step`.
#[inline(never)]
fn give_stamp_back(edit: Edit, caller: u32, fd: i32) {
    let me = Caller::of(caller);
    let Ok(Plan { file, seen, .. }) = Plan::load(me.area()) else {
        return;
    };
    let Some(Target { inode, .. }) = target_of(me, fd, file) else {
        return;
    };
    let contents = inode.row().contents();
    if contents.is(seen.own) {
        edit.open(inode);
        edit.set(contents, seen.since);
        dirty_inode(edit, inode);
    }
}

/// The cut ends on the way. The file is shorter by it, and those who watch the
/// file have to hear of that.
#[inline(never)]
fn end_short(locked: Locked, caller: u32, fd: i32) {
    let me = Caller::of(caller);
    let Ok(Plan { file, .. }) = Plan::load(me.area()) else {
        return;
    };
    if let Some(target) = target_of(me, fd, file) {
        return publish(locked, me, target);
    }
    if let Some(inode) = file.there() {
        tell(locked, told::WRITTEN, inode, By::Unknown, 0);
    }
}

/// What a write looks at in its own edit. The host makes that write next. This
/// takes no lock: the write compares the file, its size and its losses.
#[inline(always)]
fn arm(me: Caller, fd: i32) -> Result<(), Refusal> {
    let area = me.area();
    let plan = Plan::load(area)?;
    if plan.goal != Goal::Gap {
        return Err(Errno::EINVAL.into());
    }
    let Plan {
        file,
        end,
        old,
        losses,
        ..
    } = plan;
    let Target { inode, .. } = target_of(me, fd, file).ok_or(Errno::EBADF)?;
    put(area, losses, old as f64);
    area.need_of().put(Some(inode));
    area.need_count().put(pages_of(end as f64));
    area.need_first().put(READY);
    Ok(())
}

impl Plan {
    #[inline(always)]
    fn step(&mut self, edit: Edit, me: Caller, target: Target, ms: f64) -> Result<bool, Halt> {
        let inode = target.inode;
        let live = inode.row().size().get() as u64;
        self.follow(inode, live);
        // All of a cut that has begun comes before what others do now. It only
        // takes more away, and is over when there is nothing to take.
        if self.has_cut() && live < self.end {
            publish(*edit, me, target);
            self.clear_later();
            return Ok(true);
        }
        // Under the same lock as the new length, or it could cut off what
        // somebody has written since.
        if !self.seen.is_still(inode.row()) {
            return Err(Errno::EAGAIN.into());
        }
        let grows = matches!(self.goal, Goal::Grow | Goal::Gap);
        if grows && self.prepare(edit, me, target, ms)? {
            self.seen.has_changed(inode.row());
            return Ok(true);
        }
        if self.goal == Goal::Gap {
            return Ok(false);
        }
        let more = writes::resize(edit, me.process, inode, self.end as f64, ms)?;
        if grows {
            publish(*edit, me, target);
            return Ok(false);
        }
        if more && inode.row().size().is(live as f64) {
            // It has only freed pages behind the end, so far.
            self.seen.has_changed(inode.row());
            return Ok(true);
        }
        // The page has seen a file that is there no more, and can't get its
        // stamp back.
        self.seen = Seen::NOTHING;
        self.old = if self.has_cut() {
            self.old.max(live)
        } else {
            live
        };
        self.goal = Goal::Cut;
        if !more {
            publish(*edit, me, target);
            self.clear_later();
        }
        Ok(true)
    }
    /// The file is shorter by this call, and not yet as short as it has to be.
    #[inline(always)]
    fn has_cut(&self) -> bool {
        self.goal == Goal::Cut
    }
    /// The file has its length. The homes come next.
    #[inline(always)]
    fn clear_later(&mut self) {
        self.goal = Goal::Clear;
        self.cursor = self.end;
    }

    /// Clears the next home of a file that has its length. The call holds
    /// nothing any more, so others can have closed the file or removed it.
    #[inline(always)]
    fn clear_behind(&mut self, edit: Edit, me: Caller) -> Result<bool, Refusal> {
        let Some(inode) = self.file.there() else {
            return Ok(false);
        };
        let live = inode.row().size().get() as u64;
        self.clear(edit, me, inode, self.cursor.max(live), self.old)
    }

    /// A plan for another size, or after a loss of pages, begins anew.
    #[inline(always)]
    fn follow(&mut self, inode: InodeId, live: u64) {
        let losses = inode.losses().get();
        let grows = matches!(self.goal, Goal::Grow | Goal::Gap);
        let is_same = grows && self.old == live && self.losses == losses;
        if is_same || self.has_cut() {
            return;
        }
        if self.goal != Goal::Gap {
            let is_longer = self.end > live;
            self.goal = if is_longer { Goal::Grow } else { Goal::Size };
            if !is_longer {
                return;
            }
        }
        self.old = live;
        self.losses = losses;
        self.cursor = NOWHERE;
    }

    /// Charges the pages and clears the homes. Answers whether there is more of
    /// that to do. If not, this same edit can show all up to the end.
    #[inline(always)]
    fn prepare(&mut self, edit: Edit, me: Caller, target: Target, ms: f64) -> Result<bool, Halt> {
        let inode = target.inode;
        let row = inode.row();
        if self.goal == Goal::Grow {
            seals::allow_size(edit.quiet(), inode, self.end as f64)?;
        }
        if !row.aux().is(0) {
            return Err(Errno::EIO.into());
        }
        let volume = row.volume().get();
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0).into());
        }
        if self.cursor == NOWHERE {
            if reserve(edit, me.number(), target, self.old, self.end, ms).unpack()? {
                return Ok(true);
            }
            self.cursor = self.old;
        }
        if self.clear(edit, me, inode, self.cursor, self.end)? {
            return Ok(true);
        }
        self.cursor = self.cursor.max(self.end);
        // A part that came meanwhile begins with zeros behind the end, but
        // nobody has charged pages for it.
        reserve(edit, me.number(), target, self.old, self.end, ms).unpack()
    }

    /// Has the host clear the next home in this range, if there is one.
    #[inline(always)]
    fn clear(
        &mut self,
        edit: Edit,
        me: Caller,
        inode: InodeId,
        from: u64,
        end: u64,
    ) -> Result<bool, Refusal> {
        let Some(part) = access::first(edit.quiet(), inode, from, end)? else {
            return Ok(false);
        };
        part.require(edit.quiet(), me)?;
        let Part {
            start, end: until, ..
        } = part;
        let (from, end) = (from.max(start), end.min(until));
        part.transfer(me.area(), from, (end - from) as u32, 0);
        self.cursor = until;
        Ok(true)
    }
}

/// Charges the next batch, if a page is missing, and notes that: whoever ends
/// the call before its time has to find those pages.
#[inline(never)]
fn reserve(
    edit: Edit,
    caller: u32,
    Target { inode, handle }: Target,
    from: u64,
    end: u64,
    ms: f64,
) -> Packed<Result<bool, Halt>> {
    let charged = Exposed { inode, from, end }.reserve(edit, ms);
    if matches!(charged, Ok(true)) {
        let thread = Caller::of(caller).thread;
        note_charged(edit, thread, inode, handle.is_none());
    }
    Packed::new(charged)
}

/// The file has the length that the call wants. Those who watch it hear of that
/// with the same edit, and the call needs neither the file nor its pages.
#[inline(always)]
fn publish(locked: Locked, me: Caller, target: Target) {
    let Target { inode, handle } = target;
    match handle {
        Some(handle) => {
            tell_open(locked, told::WRITTEN, inode, handle);
            end_charged(locked, me.thread, inode);
        }
        None => {
            tell(locked, told::WRITTEN, inode, By::Unknown, 0);
            end_cut(locked, me.thread);
        }
    }
}
