//! Set file times and compare libc's flat stat fields with std on Linux and Waffle.
use std::fs::{self, File, FileTimes};
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, symlink};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FILE: &str = "times-file";
const LINK: &str = "times-link";
const NANOS: u32 = 999_999_999;
/// Both ends of a second, and both sides of the last signed 32-bit second.
const ACCESSED: [Duration; 3] = [
    Duration::new(0, 1),
    Duration::new(i32::MAX as u64, NANOS),
    Duration::new(2_200_000_001, 456_789_012),
];
const MODIFIED: [Duration; 3] = [
    Duration::new(1, NANOS),
    Duration::new(i32::MAX as u64 + 1, 0),
    Duration::new(2_300_000_002, 123_456_789),
];

type Time = (i64, i64);

fn check(result: libc::c_int) -> io::Result<()> {
    if result == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

fn flat(file: &File) -> io::Result<[Time; 3]> {
    let mut stat = MaybeUninit::<libc::stat>::uninit();
    // A successful fstat initializes every public field.
    let stat = unsafe {
        check(libc::fstat(file.as_raw_fd(), stat.as_mut_ptr()))?;
        stat.assume_init()
    };
    let libc::stat {
        st_atime,
        st_atime_nsec,
        st_mtime,
        st_mtime_nsec,
        st_ctime,
        st_ctime_nsec,
        ..
    } = stat;
    Ok([
        (st_atime as i64, st_atime_nsec as i64),
        (st_mtime as i64, st_mtime_nsec as i64),
        (st_ctime as i64, st_ctime_nsec as i64),
    ])
}

fn std_times(meta: &fs::Metadata) -> [Time; 3] {
    [
        (meta.atime(), meta.atime_nsec()),
        (meta.mtime(), meta.mtime_nsec()),
        (meta.ctime(), meta.ctime_nsec()),
    ]
}

fn pair(time: Duration) -> Time {
    (time.as_secs() as i64, i64::from(time.subsec_nanos()))
}

fn exact(file: &File, accessed: Duration, modified: Duration) -> io::Result<()> {
    let before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    file.set_times(
        FileTimes::new()
            .set_accessed(UNIX_EPOCH + accessed)
            .set_modified(UNIX_EPOCH + modified),
    )?;
    let raw = flat(file)?;
    assert_eq!(raw[..2], [pair(accessed), pair(modified)]);
    // The system changes this one. Linux may use the start of its current clock tick.
    let changed = raw[2].0;
    let now = before.as_secs() as i64;
    assert!((now - 1..now + 60).contains(&changed), "{changed} at {now}");
    let meta = file.metadata()?;
    assert_eq!(std_times(&meta), raw);
    assert_eq!(meta.accessed()?, UNIX_EPOCH + accessed);
    assert_eq!(meta.modified()?, UNIX_EPOCH + modified);
    Ok(())
}

fn link_times() -> io::Result<()> {
    let time = |seconds, nanos| libc::timespec {
        tv_sec: seconds,
        tv_nsec: nanos,
    };
    let times = [time(789_012, 1), time(345_678, 999_999_999)];
    let path = c"times-link";
    unsafe {
        check(libc::utimensat(
            libc::AT_FDCWD,
            path.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        ))?;
        let mut stat = MaybeUninit::<libc::stat>::uninit();
        check(libc::lstat(path.as_ptr(), stat.as_mut_ptr()))?;
        let stat = stat.assume_init();
        assert_eq!((stat.st_atime, stat.st_atime_nsec), (789_012, 1));
        assert_eq!((stat.st_mtime, stat.st_mtime_nsec), (345_678, 999_999_999));
    }
    let link = std_times(&fs::symlink_metadata(LINK)?);
    assert_eq!(link[..2], [(789_012, 1), (345_678, 999_999_999)]);
    Ok(())
}

fn main() -> io::Result<()> {
    let file = File::create_new(FILE)?;
    for (accessed, modified) in ACCESSED.into_iter().zip(MODIFIED) {
        exact(&file, accessed, modified)?;
    }
    symlink(FILE, LINK)?;
    let target = std_times(&file.metadata()?);
    link_times()?;
    assert_eq!(std_times(&file.metadata()?), target);
    fs::remove_file(LINK)?;
    fs::remove_file(FILE)?;
    println!("times ok");
    Ok(())
}
