//! A seal belongs to the inode. Each mutation checks it under the lock that
//! publishes the change, including after a wait for pages.
use super::object;
use crate::calls::{Caller, begin};
use abi::layout::{Errno, FileKind, store};
use abi::{Answer, Refusal, Small};
use ground::ids::{InodeId, Node};
use ground::lock::{self, Locked, Quiet};
use ground::packed::Packed;
use ground::tables::memory_objects::MemoryObject;
use ground::tables::store::Mode;

pub const SEAL: u32 = 1;
const SHRINK: u32 = 2;
const GROW: u32 = 4;
const WRITE: u32 = 8;
const FUTURE_WRITE: u32 = 16;
pub const EXEC: u32 = 32;
const CONTENTS: u32 = SHRINK | GROW | WRITE | FUTURE_WRITE;
const ALL: u32 = SEAL | CONTENTS | EXEC;
const EXECUTE: u32 = 0o111;

struct Seals(u32);
impl Small for Seals {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn get_seals(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let inode = sealable(locked.quiet(), caller, fd, false).unpack()?;
        // A named tmpfs file always starts sealed against adding seals.
        let seals = match object(locked.quiet(), inode) {
            Some(row) if !row.name().is(None) => row.seals().get(),
            _ => SEAL,
        };
        Ok::<_, Refusal>(Seals(seals))
    })
    .into()
}

#[unsafe(no_mangle)]
pub extern "C" fn add_seals(caller: u32, fd: i32, bits: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let inode = sealable(locked.quiet(), caller, fd, true).unpack()?;
        if bits & !ALL != 0 {
            return Err(Refusal::from(Errno::EINVAL));
        }
        let row = object(locked.quiet(), inode)
            .filter(|row| !row.name().is(None))
            .ok_or(Errno::EPERM)?;
        add_to(locked, row, inode.row().mode().get(), bits)?;
        Ok(())
    })
    .into()
}

#[inline(never)]
fn sealable(quiet: Quiet, caller: u32, fd: i32, adding: bool) -> Packed<Result<InodeId, Refusal>> {
    Packed::new(inode_of(quiet, Caller::of(caller), fd, adding))
}

#[inline(always)]
fn inode_of(quiet: Quiet, me: Caller, fd: i32, adding: bool) -> Result<InodeId, Refusal> {
    let file = me.file(fd)?;
    if !file.kind().is(FileKind::Regular) {
        return Err(Errno::EINVAL.into());
    }
    if adding && !file.flags().get().may_write() {
        return Err(Errno::EPERM.into());
    }
    let Node::Stored(inode) = file.open_handle(quiet).open_node(quiet) else {
        return Err(Errno::EINVAL.into());
    };
    if inode.row().volume().is(store::FIRST_VOLUME) {
        return Err(Errno::EINVAL.into());
    }
    Ok(inode)
}

#[inline(always)]
fn add_to(locked: Locked, row: &MemoryObject, mode: Mode, mut bits: u32) -> Result<(), Errno> {
    let old = row.seals().get();
    if old & SEAL != 0 {
        return Err(Errno::EPERM);
    }
    if bits & EXEC != 0 && mode.bits() & EXECUTE != 0 {
        bits |= CONTENTS;
    }
    if bits & !old & WRITE != 0 && !row.writers().is(0) {
        return Err(Errno::EBUSY);
    }
    locked.set(row.seals(), old | bits);
    Ok(())
}

#[inline(always)]
pub fn allow_write(quiet: Quiet, inode: InodeId, end: f64) -> Result<(), Errno> {
    let Some(row) = object(quiet, inode) else {
        return Ok(());
    };
    let seals = row.seals().get();
    if seals & (WRITE | FUTURE_WRITE) != 0 || seals & GROW != 0 && end > inode.row().size().get() {
        return Err(Errno::EPERM);
    }
    Ok(())
}

#[inline(always)]
pub fn allow_size(quiet: Quiet, inode: InodeId, size: f64) -> Result<(), Errno> {
    let Some(row) = object(quiet, inode) else {
        return Ok(());
    };
    let old = inode.row().size().get();
    let seals = row.seals().get();
    if size > old && seals & GROW != 0 || size < old && seals & SHRINK != 0 {
        return Err(Errno::EPERM);
    }
    Ok(())
}

#[inline(always)]
pub fn allow_mode(quiet: Quiet, inode: InodeId, mode: Mode) -> Result<(), Errno> {
    if (inode.row().mode().get().bits() ^ mode.bits()) & EXECUTE != 0
        && object(quiet, inode).is_some_and(|row| row.seals().get() & EXEC != 0)
    {
        return Err(Errno::EPERM);
    }
    Ok(())
}

/// The page has finished writing a private transfer file. No other descriptor
/// may share the open description whose rights are being reduced.
#[unsafe(no_mangle)]
pub extern "C" fn finish_memfd(caller: u32, fd: i32) -> Answer {
    use abi::layout::{access, open_flag};
    use ground::ids::Owner;
    use ground::tables::files::FileFlags;

    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, move |locked| {
        if me.worker != Owner::PAGE {
            return Err(Refusal::from(Errno::EPERM));
        }
        let file = me.file(fd)?;
        if !file.kind().is(FileKind::Regular) || !file.flags().get().may_write() {
            return Err(Errno::EBADF.into());
        }
        let handle = file.open_handle(locked.quiet());
        let Node::Stored(inode) = handle.open_node(locked.quiet()) else {
            return Err(Errno::EINVAL.into());
        };
        let row = object(locked.quiet(), inode)
            .filter(|row| !row.name().is(None))
            .ok_or(Errno::EINVAL)?;
        if !file.refs().is(1) || !inode.row().opens().is(1) {
            return Err(Errno::EBUSY.into());
        }
        let handle = handle.row();
        add_to(
            locked,
            row,
            inode.row().mode().get(),
            SEAL | WRITE | GROW | SHRINK,
        )?;
        locked.set(handle.position(), 0.0);
        locked.set(handle.flags(), open_flag::READ);
        locked.set(file.flags(), FileFlags::new(0, access::READ, false));
        Ok(())
    })
    .into()
}
