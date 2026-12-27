//! Puts a call to the simulator before every access to memory in a finished module, so that one Worker can be stopped, or
//! others can go on, between any two of them. The rest of the code stays as it is: a page loads the module without the calls.
//!
//! Usage: pauses IN.wasm OUT.wasm SITES.json [loads]
//!
//! What the new module imports, all from `sim`. An address is where the access is about to happen.
//! - `pause(site, address)` before a store, an atomic access and a fence, and with `loads` before a plain load.
//! - `copy(site, to, from, bytes)` and `fill(site, to, value, bytes)` *instead of* the instructions, so that others can go on, or
//!   the Worker can end, when a part of the bytes is there. They know only the first memory, so a copy to another one is refused.
//! - `notify(site, address, count) -> woken` and `wait(site, address, expected, nanoseconds) -> result` *instead of* the
//!   instructions too, because the simulator keeps its own list of who sleeps. `wait64` has an `i64` for `expected`.
mod lines;
use lines::{DEBUG, Lines, Place, Sections};
use std::{collections::HashMap, env, error::Error, fs};
use wasm_encoder::reencode::{Error as Failed, Reencode, utils};
use wasm_encoder::{
    CodeSection, EntityType, Function, ImportSection, Instruction, Module, NameSection,
    TypeSection, ValType,
};
use wasmparser::{MemArg, Name, Operator, Parser, Payload};

/// Imports of the simulator, in the order in which they are added.
#[derive(Clone, Copy, PartialEq)]
enum Import {
    Pause,
    Copy,
    Fill,
    Notify,
    Wait,
    Wait64,
}
const I32: ValType = ValType::I32;
const I64: ValType = ValType::I64;
const IMPORTS: [(&str, &[ValType], &[ValType]); 6] = [
    ("pause", &[I32, I32], &[]),
    ("copy", &[I32, I32, I32, I32], &[]),
    ("fill", &[I32, I32, I32, I32], &[]),
    ("notify", &[I32, I32, I32], &[I32]),
    ("wait", &[I32, I32, I32, I64], &[I32]),
    ("wait64", &[I32, I32, I64, I64], &[I32]),
];
const ADDED: u32 = IMPORTS.len() as u32;

/// One access: how it counts for the simulator, what it does, and the operands above the address.
struct Access {
    kind: &'static str,
    at: Option<MemArg>,
    operands: &'static [ValType],
    instead: Option<Import>,
}
const LOAD: &str = "load";
const STORE: &str = "store";
const ATOMIC: &str = "atomic";
const BULK: &str = "bulk";

macro_rules! accesses {
    ($op:expr; $($kind:ident, $operands:expr => $($name:ident)+;)+) => {
        match $op {
            $($(Operator::$name { memarg, .. } => Some(Access { kind: $kind, at: Some(*memarg), operands: $operands, instead: None }),)+)+
            Operator::MemoryAtomicNotify { memarg } => Some(Access { kind: ATOMIC, at: Some(*memarg), operands: &[I32], instead: Some(Import::Notify) }),
            Operator::MemoryAtomicWait32 { memarg } => Some(Access { kind: ATOMIC, at: Some(*memarg), operands: &[I32, I64], instead: Some(Import::Wait) }),
            Operator::MemoryAtomicWait64 { memarg } => Some(Access { kind: ATOMIC, at: Some(*memarg), operands: &[I64, I64], instead: Some(Import::Wait64) }),
            Operator::AtomicFence { .. } => Some(Access { kind: ATOMIC, at: None, operands: &[], instead: None }),
            Operator::MemoryCopy { dst_mem: 0, src_mem: 0 } => Some(Access { kind: BULK, at: None, operands: &[], instead: Some(Import::Copy) }),
            Operator::MemoryFill { mem: 0 } => Some(Access { kind: BULK, at: None, operands: &[], instead: Some(Import::Fill) }),
            _ => None,
        }
    };
}
fn access(op: &Operator) -> Option<Access> {
    accesses! { op;
        LOAD, &[] => I32Load I64Load F32Load F64Load I32Load8S I32Load8U I32Load16S I32Load16U I64Load8S I64Load8U I64Load16S I64Load16U I64Load32S I64Load32U
            V128Load V128Load8x8S V128Load8x8U V128Load16x4S V128Load16x4U V128Load32x2S V128Load32x2U V128Load8Splat V128Load16Splat V128Load32Splat V128Load64Splat
            V128Load32Zero V128Load64Zero;
        LOAD, &[ValType::V128] => V128Load8Lane V128Load16Lane V128Load32Lane V128Load64Lane;
        STORE, &[I32] => I32Store I32Store8 I32Store16;
        STORE, &[I64] => I64Store I64Store8 I64Store16 I64Store32;
        STORE, &[ValType::F32] => F32Store;
        STORE, &[ValType::F64] => F64Store;
        STORE, &[ValType::V128] => V128Store V128Store8Lane V128Store16Lane V128Store32Lane V128Store64Lane;
        ATOMIC, &[] => I32AtomicLoad I64AtomicLoad I32AtomicLoad8U I32AtomicLoad16U I64AtomicLoad8U I64AtomicLoad16U I64AtomicLoad32U;
        ATOMIC, &[I32] => I32AtomicStore I32AtomicStore8 I32AtomicStore16 I32AtomicRmwAdd I32AtomicRmwSub I32AtomicRmwAnd I32AtomicRmwOr I32AtomicRmwXor I32AtomicRmwXchg;
        ATOMIC, &[I64] => I64AtomicStore I64AtomicStore8 I64AtomicStore16 I64AtomicStore32 I64AtomicRmwAdd I64AtomicRmwSub I64AtomicRmwAnd I64AtomicRmwOr I64AtomicRmwXor I64AtomicRmwXchg;
        ATOMIC, &[I32, I32] => I32AtomicRmwCmpxchg;
        ATOMIC, &[I64, I64] => I64AtomicRmwCmpxchg;
    }
}

struct Pauses {
    loads: bool,
    types: u32,
    /// Functions that the module imports itself. The new ones come after them, and every other function moves up.
    imported: u32,
    /// How many parameters each function of its own has, and the number of the one that comes next.
    parameters: Vec<u32>,
    function: u32,
    code_start: u64,
    sites: Vec<Site>,
}
struct Site {
    function: u32,
    /// From the start of the code section of the module without pauses, as `wasm-tools print -p` counts within a file.
    offset: u64,
    kind: &'static str,
    op: String,
}
type Outcome<T> = Result<T, Failed<String>>;

/// Where a function keeps an access's operands while the simulator is asked. Two of each type are enough for all of them.
struct Spare {
    first: u32,
}
const SPARE: [ValType; 5] = [I32, I64, ValType::F32, ValType::F64, ValType::V128];
impl Spare {
    fn address(&self) -> u32 {
        self.first
    }
    fn operand(&self, ty: ValType, index: usize) -> u32 {
        let kind = SPARE
            .iter()
            .position(|spare| *spare == ty)
            .expect("a type that is stored") as u32;
        self.first + 1 + kind * 2 + index as u32
    }
}

impl Pauses {
    fn call(&self, import: Import) -> Instruction<'static> {
        Instruction::Call(self.imported + import as u32)
    }
    fn site(&mut self, op: &Operator, kind: &'static str, offset: u64) -> i32 {
        let text = format!("{op:?}");
        self.sites.push(Site {
            function: self.function,
            offset,
            kind,
            op: text.split([' ', '{']).next().unwrap_or_default().to_owned(),
        });
        self.sites.len() as i32 - 1
    }
    /// Ask before `op`, or instead of it. Answers whether `op` itself still has to come.
    fn ask(
        &mut self,
        f: &mut Function,
        spare: &Spare,
        op: &Operator,
        access: &Access,
        offset: u64,
    ) -> bool {
        let site = self.site(op, access.kind, offset);
        for (index, ty) in access.operands.iter().enumerate().rev() {
            f.instruction(&Instruction::LocalSet(spare.operand(*ty, index)));
        }
        let Some(at) = access.at else {
            self.ask_bulk(f, spare, access, site);
            return access.instead.is_none();
        };
        f.instruction(&Instruction::LocalSet(spare.address()));
        if access.instead.is_none() {
            f.instruction(&Instruction::LocalGet(spare.address()));
        }
        f.instruction(&Instruction::I32Const(site));
        f.instruction(&Instruction::LocalGet(spare.address()));
        f.instruction(&Instruction::I32Const(at.offset as i32));
        f.instruction(&Instruction::I32Add);
        if access.instead.is_none() {
            f.instruction(&self.call(Import::Pause));
        }
        for (index, ty) in access.operands.iter().enumerate() {
            f.instruction(&Instruction::LocalGet(spare.operand(*ty, index)));
        }
        let Some(instead) = access.instead else {
            return true;
        };
        f.instruction(&self.call(instead));
        false
    }
    fn ask_bulk(&self, f: &mut Function, spare: &Spare, access: &Access, site: i32) {
        let Some(bulk) = access.instead else {
            // A fence.
            f.instruction(&Instruction::I32Const(site));
            f.instruction(&Instruction::I32Const(0));
            f.instruction(&self.call(Import::Pause));
            return;
        };
        let operands = [
            spare.address(),
            spare.operand(I32, 0),
            spare.operand(I32, 1),
        ];
        for local in operands.iter().rev() {
            f.instruction(&Instruction::LocalSet(*local));
        }
        f.instruction(&Instruction::I32Const(site));
        for local in operands {
            f.instruction(&Instruction::LocalGet(local));
        }
        f.instruction(&self.call(bulk));
    }
}
/// Nothing in the core may catch what the simulator throws.
fn refuse(op: &Operator) -> Outcome<()> {
    let text = format!("{op:?}");
    if text.starts_with("Try")
        || text.starts_with("Catch")
        || text.starts_with("Throw")
        || text.starts_with("Rethrow")
    {
        return Err(Failed::UserError(format!(
            "{text} could catch the end of a Worker"
        )));
    }
    if text.contains("memarg") || text.starts_with("Memory") && !text.starts_with("MemorySize") {
        return Err(Failed::UserError(format!("no pause is known for {text}")));
    }
    Ok(())
}

impl Reencode for Pauses {
    type Error = String;

    fn function_index(&mut self, func: u32) -> Outcome<u32> {
        Ok(if func < self.imported {
            func
        } else {
            func + ADDED
        })
    }
    fn parse_type_section(
        &mut self,
        types: &mut TypeSection,
        section: wasmparser::TypeSectionReader<'_>,
    ) -> Outcome<()> {
        utils::parse_type_section(self, types, section)?;
        self.types = types.len();
        for (_, parameters, results) in IMPORTS {
            types
                .ty()
                .function(parameters.iter().copied(), results.iter().copied());
        }
        Ok(())
    }
    fn parse_import_section(
        &mut self,
        imports: &mut ImportSection,
        section: wasmparser::ImportSectionReader<'_>,
    ) -> Outcome<()> {
        utils::parse_import_section(self, imports, section)?;
        for (index, (name, _, _)) in IMPORTS.iter().enumerate() {
            imports.import("sim", name, EntityType::Function(self.types + index as u32));
        }
        Ok(())
    }
    fn parse_custom_section(
        &mut self,
        module: &mut Module,
        section: wasmparser::CustomSectionReader<'_>,
    ) -> Outcome<()> {
        // They would be wrong for the new code, and each site says already where it comes from.
        if section.name().starts_with(DEBUG) {
            return Ok(());
        }
        utils::parse_custom_section(self, module, section)
    }
    fn parse_custom_name_subsection(
        &mut self,
        names: &mut NameSection,
        section: Name<'_>,
    ) -> Outcome<()> {
        // The new imports have names already. Only those of functions help here.
        if matches!(section, Name::Function(_)) {
            utils::parse_custom_name_subsection(self, names, section)
        } else {
            Ok(())
        }
    }
    fn parse_function_body(
        &mut self,
        code: &mut CodeSection,
        body: wasmparser::FunctionBody<'_>,
    ) -> Outcome<()> {
        let mut locals = Vec::new();
        let mut first = self.parameters[(self.function - self.imported) as usize];
        for group in body.get_locals_reader()? {
            let (count, ty) = group?;
            first += count;
            locals.push((count, self.val_type(ty)?));
        }
        locals.push((1, I32));
        locals.extend(SPARE.map(|ty| (2, ty)));
        let mut f = Function::new(locals);
        let spare = Spare { first };
        let mut reader = body.get_operators_reader()?;
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset()?;
            let known = access(&op);
            if known.is_none() {
                refuse(&op)?;
            }
            let wanted = known.filter(|access| access.kind != LOAD || self.loads);
            let stays = match wanted {
                Some(access) => self.ask(&mut f, &spare, &op, &access, offset - self.code_start),
                None => true,
            };
            if stays {
                f.instruction(&self.instruction(op)?);
            }
        }
        code.function(&f);
        self.function += 1;
        Ok(())
    }
}

/// The names of the functions in a module, and what it says about its source.
#[derive(Default)]
struct Told<'a> {
    names: HashMap<u32, String>,
    sections: Sections<'a>,
}
/// What has to be known before the first function is written again.
fn look(wasm: &[u8], loads: bool) -> Result<(Pauses, Told<'_>), Box<dyn Error>> {
    let mut found = Pauses {
        loads,
        types: 0,
        imported: 0,
        parameters: Vec::new(),
        function: 0,
        code_start: 0,
        sites: Vec::new(),
    };
    let mut types = Vec::new();
    let mut told = Told::default();
    for payload in Parser::new(0).parse_all(wasm) {
        match payload? {
            Payload::TypeSection(section) => {
                for ty in section.into_iter_err_on_gc_types() {
                    types.push(ty?.params().len() as u32);
                }
            }
            Payload::ImportSection(section) => {
                for import in section.into_imports() {
                    found.imported += matches!(import?.ty, wasmparser::TypeRef::Func(_)) as u32;
                }
            }
            Payload::FunctionSection(section) => {
                for ty in section {
                    found.parameters.push(types[ty? as usize]);
                }
            }
            Payload::CodeSectionStart {
                unchecked_range, ..
            } => found.code_start = unchecked_range.start,
            Payload::CustomSection(section) if section.name().starts_with(DEBUG) => {
                told.sections.insert(section.name(), section.data());
            }
            Payload::CustomSection(section) => {
                let wasmparser::KnownCustom::Name(section) = section.as_known() else {
                    continue;
                };
                for name in section {
                    let Name::Function(all) = name? else { continue };
                    for name in all {
                        let name = name?;
                        told.names.insert(name.index, name.name.to_owned());
                    }
                }
            }
            _ => {}
        }
    }
    found.function = found.imported;
    Ok((found, told))
}

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = env::args().skip(1).collect();
    let [input, output, sites, rest @ ..] = arguments.as_slice() else {
        return Err("usage: pauses IN.wasm OUT.wasm SITES.json [loads]".into());
    };
    let wasm = fs::read(input)?;
    let (mut pauses, told) = look(&wasm, rest.iter().any(|word| word == "loads"))?;
    let mut module = Module::new();
    pauses
        .parse_core_module(&mut module, Parser::new(0), &wasm)
        .map_err(|error| format!("{error:?}"))?;
    fs::write(output, module.finish())?;
    let source = Lines::of(&told.sections)?;
    let written = pauses
        .sites
        .iter()
        .map(|site| line(site, &told.names, &source));
    let lines = written.collect::<Result<Vec<_>, _>>()?;
    fs::write(sites, format!("[\n{}\n]\n", lines.join(",\n")))?;
    println!("{} pauses", lines.len());
    Ok(())
}
fn line(
    site: &Site,
    names: &HashMap<u32, String>,
    source: &Lines<'_>,
) -> Result<String, Box<dyn Error>> {
    let name = names.get(&site.function).map_or("", String::as_str);
    let Place { line, within } = source.place(site.offset)?;
    let within = within.join("\",\"");
    let Site {
        function,
        offset,
        kind,
        op,
    } = site;
    Ok(format!(
        r#"{{"function":"{name}","index":{function},"offset":{offset},"kind":"{kind}","op":"{op}","line":"{line}","within":["{within}"]}}"#
    ))
}
