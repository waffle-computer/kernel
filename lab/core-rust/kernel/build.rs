fn main() {
    // `core` as it is shipped was built without atomics. We use no atomics of its own, so the linker need not mind.
    let arguments = [
        "--import-memory=kernel,memory",
        "--shared-memory",
        "--no-check-features",
        "--initial-memory=65536",
        "--max-memory=4294967296",
        "--export=__stack_pointer",
        "-zstack-size=0",
    ];
    for argument in arguments {
        println!("cargo::rustc-link-arg-cdylib={argument}");
    }
}
