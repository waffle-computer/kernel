use crate::errors::expect;
use rustix::fd::AsFd;
use rustix::fs::{
    ABS, Access, AtFlags, CWD, Dir, FallocateFlags, FileType, FlockOperation, Mode, OFlags,
    SeekFrom, StatVfsMountFlags, Timespec, Timestamps, UTIME_OMIT,
};
use rustix::io::{Errno, dup, fcntl_dupfd_cloexec, fcntl_getfd};
use std::io;

pub fn failure<T>(result: rustix::io::Result<T>, code: Errno) {
    expect(result.map_err(io::Error::from), code.raw_os_error());
}

fn names<Fd: AsFd>(folder: Fd) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in Dir::read_from(folder)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name != "." && name != ".." {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

fn entries<Fd: AsFd + Copy>(folder: Fd) -> io::Result<()> {
    let flags = OFlags::CREATE | OFlags::EXCL | OFlags::RDWR | OFlags::CLOEXEC;
    let file = rustix::fs::openat(folder, "file", flags, Mode::RUSR | Mode::WUSR)?;
    failure(
        rustix::fs::openat(folder, "file", flags, Mode::empty()),
        Errno::EXIST,
    );
    assert_eq!(rustix::io::write(&file, b"contents")?, 8);
    rustix::fs::mkdirat(folder, "nested", Mode::RWXU)?;
    rustix::fs::symlinkat("file", folder, "link")?;
    rustix::fs::linkat(folder, "file", folder, "second", AtFlags::empty())?;
    rustix::fs::mkfifoat(folder, "pipe", Mode::RUSR | Mode::WUSR)?;
    assert_eq!(names(folder)?, ["file", "link", "nested", "pipe", "second"]);
    assert_eq!(
        rustix::fs::readlinkat(folder, "link", Vec::new())?.as_bytes(),
        b"file"
    );

    let kind = |name, flags| {
        rustix::fs::statat(folder, name, flags).map(|stat| FileType::from_raw_mode(stat.st_mode))
    };
    assert_eq!(kind("link", AtFlags::empty())?, FileType::RegularFile);
    let link = kind("link", AtFlags::SYMLINK_NOFOLLOW)?;
    assert_eq!(link, FileType::Symlink);
    assert_eq!(kind("pipe", AtFlags::empty())?, FileType::Fifo);
    assert_eq!(kind("nested", AtFlags::empty())?, FileType::Directory);
    assert_eq!(rustix::fs::fstat(&file)?.st_nlink, 2);

    rustix::fs::renameat(folder, "second", folder, "file2")?;
    failure(
        rustix::fs::renameat(folder, "second", folder, "third"),
        Errno::NOENT,
    );
    failure(
        rustix::fs::unlinkat(folder, "file", AtFlags::REMOVEDIR),
        Errno::NOTDIR,
    );
    rustix::fs::unlinkat(folder, "nested", AtFlags::REMOVEDIR)?;
    for name in ["file", "file2", "link", "pipe"] {
        rustix::fs::unlinkat(folder, name, AtFlags::empty())?;
    }
    assert!(names(folder)?.is_empty());
    Ok(())
}

fn descriptors<Fd: AsFd + Copy>(folder: Fd) -> io::Result<()> {
    let flags = OFlags::CREATE | OFlags::RDWR | OFlags::CLOEXEC;
    let file = rustix::fs::openat(folder, "data", flags, Mode::RUSR | Mode::WUSR)?;
    rustix::fs::ftruncate(&file, 10)?;
    assert_eq!(rustix::fs::seek(&file, SeekFrom::End(-4))?, 6);
    assert_eq!(rustix::fs::tell(&file)?, 6);
    assert_eq!(rustix::io::ioctl_fionread(&file)?, 4);
    failure(rustix::fs::seek(&file, SeekFrom::Current(-7)), Errno::INVAL);

    let copy = dup(&file)?;
    assert_eq!(rustix::fs::tell(&copy)?, 6);
    let copy = fcntl_dupfd_cloexec(&file, 20)?;
    assert!(fcntl_getfd(&copy)?.contains(rustix::io::FdFlags::CLOEXEC));
    let mode = rustix::fs::fcntl_getfl(&file)? & OFlags::ACCMODE;
    assert_eq!(mode, OFlags::RDWR);
    rustix::fs::fcntl_setfl(&file, OFlags::APPEND)?;
    assert!(rustix::fs::fcntl_getfl(&file)?.contains(OFlags::APPEND));

    // A second open of the file competes for the lock. A copy of the first would share it.
    let other = rustix::fs::openat(folder, "data", OFlags::RDWR, Mode::empty())?;
    rustix::fs::flock(&file, FlockOperation::LockExclusive)?;
    let attempt = FlockOperation::NonBlockingLockShared;
    failure(rustix::fs::flock(&other, attempt), Errno::WOULDBLOCK);
    rustix::fs::flock(&file, FlockOperation::Unlock)?;
    rustix::fs::flock(&other, attempt)?;
    rustix::fs::fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive)?;
    rustix::fs::fcntl_lock(&file, FlockOperation::Unlock)?;

    // Path descriptors name a file without opening it for reading.
    let path = rustix::fs::openat(folder, "data", OFlags::PATH, Mode::empty())?;
    assert_eq!(
        rustix::fs::fstat(&path)?.st_ino,
        rustix::fs::fstat(&file)?.st_ino
    );
    failure(rustix::io::read(&path, &mut [0u8; 1]), Errno::BADF);

    rustix::fs::fsync(&file)?;
    rustix::fs::fdatasync(&file)?;
    rustix::fs::sync();
    let space = rustix::fs::fallocate(&file, FallocateFlags::empty(), 0, 4096);
    // The kernel has no way to reserve space yet and says so.
    #[cfg(target_family = "wasm")]
    failure(space, Errno::NOSYS);
    #[cfg(not(target_family = "wasm"))]
    space?;
    rustix::fs::unlinkat(folder, "data", AtFlags::empty())?;
    Ok(())
}

fn metadata<Fd: AsFd + Copy>(folder: Fd) -> io::Result<()> {
    let flags = OFlags::CREATE | OFlags::WRONLY | OFlags::CLOEXEC;
    let file = rustix::fs::openat(folder, "file", flags, Mode::RUSR | Mode::WUSR)?;
    rustix::fs::fchmod(&file, Mode::RUSR)?;
    let mode = |name| {
        rustix::fs::statat(folder, name, AtFlags::empty())
            .map(|stat| Mode::from_raw_mode(stat.st_mode))
    };
    assert_eq!(mode("file")?, Mode::RUSR);
    rustix::fs::chmodat(folder, "file", Mode::RWXU, AtFlags::empty())?;
    assert_eq!(mode("file")?, Mode::RWXU);
    rustix::fs::accessat(folder, "file", Access::EXEC_OK, AtFlags::empty())?;
    failure(
        rustix::fs::accessat(folder, "none", Access::EXISTS, AtFlags::empty()),
        Errno::NOENT,
    );

    let time = |tv_sec, tv_nsec| Timespec { tv_sec, tv_nsec };
    let modified = || -> io::Result<std::time::SystemTime> {
        std::fs::File::from(dup(&file)?).metadata()?.modified()
    };
    let expected = |sec, nsec| std::time::UNIX_EPOCH + std::time::Duration::new(sec, nsec);
    rustix::fs::futimens(
        &file,
        &Timestamps {
            last_access: time(1000, 1),
            last_modification: time(2000, 123_456_789),
        },
    )?;
    assert_eq!(modified()?, expected(2000, 123_456_789));
    // An omitted time stays as it was, which needs the C library's own marker value.
    let omitted = Timestamps {
        last_access: time(3000, 5),
        last_modification: time(0, UTIME_OMIT),
    };
    rustix::fs::utimensat(folder, "file", &omitted, AtFlags::empty())?;
    assert_eq!(modified()?, expected(2000, 123_456_789));

    let space = rustix::fs::fstatvfs(folder)?;
    assert!(space.f_bsize > 0 && space.f_namemax > 0);
    assert!(!space.f_flag.contains(StatVfsMountFlags::RDONLY));
    assert!(rustix::fs::fstatfs(folder)?.f_bsize > 0);
    let device = rustix::fs::makedev(0x12345, 0x6789a);
    assert_eq!(rustix::fs::major(device), 0x12345);
    assert_eq!(rustix::fs::minor(device), 0x6789a);
    rustix::fs::unlinkat(folder, "file", AtFlags::empty())?;
    Ok(())
}

pub fn check() -> io::Result<()> {
    rustix::fs::mkdir("system", Mode::RWXU)?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
    let folder = rustix::fs::openat(CWD, "system", flags, Mode::empty())?;
    entries(folder.as_fd())?;
    descriptors(folder.as_fd())?;
    metadata(folder.as_fd())?;
    // ABS refuses relative names. CWD resolves them.
    failure(
        rustix::fs::statat(ABS, "system", AtFlags::empty()),
        Errno::BADF,
    );
    rustix::fs::statat(CWD, "system", AtFlags::empty())?;
    rustix::fs::rmdir("system")?;
    Ok(())
}
