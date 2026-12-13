fn main() {
    // Preparation alone must never opt the runtime into creating a child.
    assert_eq!(unsafe { libc::fork() }, -1);
    assert_eq!(unsafe { *libc::__errno_location() }, libc::ENOSYS);
    println!("fork refused");
}
