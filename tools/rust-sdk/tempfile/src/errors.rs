use std::io;

/// The exact error a call must fail with, by the name C gives it.
#[track_caller]
pub fn expect<T>(result: io::Result<T>, code: libc::c_int) {
    let error = result.err().expect("the call must fail");
    assert_eq!(error.raw_os_error(), Some(code), "{error}");
}

/// Both releases must read and write the errno that libc's own calls use.
pub fn round_trip() {
    let missing = c"no-such-file".as_ptr();
    unsafe {
        errno02::set_errno(errno02::Errno(0));
        assert_eq!(libc::unlink(missing), -1);
    }
    assert_eq!(errno02::errno().0, libc::ENOENT);
    assert_eq!(errno03::errno().0, libc::ENOENT);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ENOENT)
    );

    errno03::set_errno(errno03::Errno(libc::EEXIST));
    assert_eq!(errno02::errno().0, libc::EEXIST);
    errno02::set_errno(errno02::Errno(libc::EISDIR));
    assert_eq!(errno03::errno().0, libc::EISDIR);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::EISDIR)
    );

    // A closed descriptor sets errno again, over the value written above.
    assert_eq!(unsafe { libc::close(-1) }, -1);
    assert_eq!(errno02::errno().0, libc::EBADF);
    assert_eq!(errno03::errno().0, libc::EBADF);

    let text = "No such file or directory";
    assert_eq!(errno02::Errno(libc::ENOENT).to_string(), text);
    assert_eq!(errno03::Errno(libc::ENOENT).to_string(), text);
    println!("EEXIST {}", libc::EEXIST);
    println!("ENOENT {}", libc::ENOENT);
    println!("EISDIR {}", libc::EISDIR);
    println!("EBADF {}", libc::EBADF);
}
