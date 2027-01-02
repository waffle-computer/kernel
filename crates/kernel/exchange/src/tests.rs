use std::convert::Infallible;
use std::io::Write;
use std::process::{Command, Stdio};
use wasm_encoder::reencode::{Error, Reencode};
use wasm_encoder::{CodeSection, Instruction, Module};
use wasmparser::{FunctionBody, Parser};

fn run(script: &str, bytes: &[u8]) {
    let mut test = Command::new("bun")
        .arg(script)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    test.stdin.take().unwrap().write_all(bytes).unwrap();
    assert!(test.wait().unwrap().success());
}

#[test]
fn exchange_on_real_shared_memories() {
    let bytes = super::module();
    println!("exchange module: {} bytes", bytes.len());
    run("test.ts", &bytes);
}

// Only the tests re-encode the finished module. merge itself never calls home.mark,
// so its host can observe memory immediately after each CAS without changing the ABI.
struct Observe;

impl Reencode for Observe {
    type Error = Infallible;

    fn parse_function_body(
        &mut self,
        code: &mut CodeSection,
        body: FunctionBody<'_>,
    ) -> Result<(), Error<Self::Error>> {
        let mut function = self.new_function_with_parsed_locals(&body)?;
        let mut ops = body.get_operators_reader()?;
        while !ops.eof() {
            let op = self.parse_instruction(&mut ops)?;
            function.instruction(&op);
            let bytes = match op {
                Instruction::I64AtomicRmwCmpxchg(_) => 8,
                Instruction::I64AtomicRmw32CmpxchgU(_) => 4,
                Instruction::I64AtomicRmw16CmpxchgU(_) => 2,
                Instruction::I64AtomicRmw8CmpxchgU(_) => 1,
                _ => continue,
            };
            function.instructions().i32_const(bytes).call(super::MARK);
        }
        code.function(&function);
        Ok(())
    }
}

#[test]
fn aligned_neighbors_stay_whole_during_a_collision() {
    let mut observed = Module::new();
    Observe
        .parse_core_module(&mut observed, Parser::new(0), &super::module())
        .unwrap();
    run("observe.ts", &observed.finish());
}
