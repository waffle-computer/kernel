//! A seal belongs to the inode. Each mutation checks it under the lock that
//! publishes the change, including after a wait for pages.
use super::object;
use crate::attributes::node_behind;
use crate::calls::begin;
use abi::layout::{Errno, FileKind, store};
use abi::{Answer, Refusal, Small};
use ground::ids::{InodeId, Node};
use ground::lock::{self, Locked, Quiet};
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

/// The six bits fit in a byte, so a result and its error tag fit one register.
struct Seals(u8);
impl Small for Seals {
    #[inline(always)]
    fn small(self) -> u32 {
        u32::from(self.0)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn get_seals(caller: u32, fd: i32) -> Answer {
    seals(caller, fd, None)
}
#[unsafe(no_mangle)]
pub extern "C" fn add_seals(caller: u32, fd: i32, bits: u32) -> Answer {
    seals(caller, fd, Some(bits))
}

#[inline(always)]
fn seals(caller: u32, fd: i32, add: Option<u32>) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, move |locked| {
        let file = me.file(fd)?;
        if !file.kind().is(FileKind::Regular) {
            return Err(Errno::EINVAL.into());
        }
        let Node::Stored(inode) = node_behind(file)? else {
            return Err(Errno::EINVAL.into());
        };
        if add.is_some() && !file.flags().get().may_write() {
            return Err(Errno::EPERM.into());
        }
        if add.is_some_and(|bits| bits & !ALL != 0) {
            return Err(Errno::EINVAL.into());
        }
        let Some(row) = object(locked.quiet(), inode).filter(|row| !row.name().is(None)) else {
            // A named tmpfs file always starts sealed against adding seals.
            if inode.row().volume().is(store::FIRST_VOLUME) {
                return Err(Errno::EINVAL.into());
            }
            if add.is_some() {
                return Err(Refusal::from(Errno::EPERM));
            }
            return Ok(Seals(SEAL as u8));
        };
        if let Some(bits) = add {
            add_to(locked, row, inode.row().mode().get(), bits)?;
        }
        Ok(Seals(row.seals().get() as u8))
    })
    .into()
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
        let Node::Stored(inode) = node_behind(file)? else {
            return Err(Errno::EINVAL.into());
        };
        let row = object(locked.quiet(), inode)
            .filter(|row| !row.name().is(None))
            .ok_or(Errno::EINVAL)?;
        if !file.refs().is(1) || !inode.row().opens().is(1) {
            return Err(Errno::EBUSY.into());
        }
        let handle = file.handle().get().ok_or(Errno::EBADF)?.row();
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
