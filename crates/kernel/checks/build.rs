fn main() {
    let arguments = [
        "--import-memory=kernel,memory",
        "--shared-memory",
        // `core` as it is shipped was built without atomics. We use no atomics of its own, so the linker need not mind.
        "--no-check-features",
        // Data of the module would begin at the end of all the memory that it asks for. So with a single `static`, also one that
        // begins as zeros, there is no module.
        "--global-base=65536",
        "--initial-memory=65536",
        "--max-memory=4294967296",
        "-zstack-size=0",
    ];
    for argument in arguments {
        println!("cargo::rustc-link-arg-cdylib={argument}");
    }
}
