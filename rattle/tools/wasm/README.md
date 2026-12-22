# Wasm runner and interpreter

This crate validates a WebAssembly module and runs its exports. It supports a profile of the [Core specification](https://www.w3.org/TR/2026/CRD-wasm-core-2-20261211/), which is the part that Rattle's own `wasm-js` backend emits. Its contracts relate each call to [a model of that profile](../../logic/wasm/src/Lib.antt), written in AnTT.

```rattle
let module = Module::validate(bytes)?;
let mut instance = module.instantiate()?;
instance.write_memory(address, input)?;
let result = instance.invoke("sum", &[Value::I32(address), Value::I32(length)])?;
```

## Run an export

```sh
rattle_wasm run [--interpret] [--budget N] --invoke NAME FILE [ARG...]
```

Pass decimal `i32` or `i64` arguments. Each invocation starts with fresh globals and memory. The default budget is 1,000,000 units. Use `--budget` for larger workloads.

On x86-64 Linux, `//tools/wasm/cli:rattle_wasm` validates the module and compiles it to a native executable on the first call. **The native compiler is unproved. Run it only in a sandbox.** Use `--interpret` to skip compilation and the cache. The separate `//tools/wasm/cli:interpreter` target runs the interpreter without linking the native compiler or its Rust host.

The runner reuses up to 64 executables in `$XDG_CACHE_HOME/rattle_wasm` (default `~/.cache/rattle_wasm`). It checks the module bytes, export index and runner identity on each lookup. Arguments and the budget can change between calls. The runner falls back to the interpreter if compilation, cache access or execution fails. On a native trap it repeats the call in the interpreter to report the fault and location.

## The profile

A module is refused as `Unsupported`, and not as `Invalid` or `Malformed`, if it is outside the profile. The first four cases below are valid Wasm, and [a test](tests/src/lib.rt) keeps them apart from invalid modules.

- **Sections**: types, functions, one memory, globals, exports, the data count, code and data. Imports, tables, a start function and elements are unsupported, and so are tags. Custom sections are skipped.
- **Types**: `i32` and `i64` in signatures, locals and globals. `f32`, `f64`, `v128` and references are unsupported. A block's type is empty or one value, so a block can't name a function type.
- **Globals and data**: an initializer is one `i32.const` or `i64.const`, and one that reads a global is unsupported. Data segments are active, in memory 0.
- **Exports**: functions, the memory and globals, each name once.
- **Instructions**:
  - `unreachable`, `block`, `loop`, `if`, `else`, `end`, `br`, `br_if`, `return`, `call`, `drop` and untyped `select`.
  - Locals and globals: `get`, `set` and `local.tee`.
  - Every integer load and store, `memory.size`, `memory.grow`, `memory.copy` and `memory.fill`.
  - `i32.const` and `i64.const`.
  - On both widths: `eqz`, `eq`, `ne`, `lt_u`, `gt_u`, `le_u`, `ge_u`, `clz`, `ctz`, `add`, `sub`, `mul`, `div_u`, `rem_u`, `and`, `or`, `xor`, `shl` and `shr_u`.
  - `i32.lt_s`, `i32.wrap_i64`, `i64.extend_i32_s`, `i64.extend_i32_u` and `i32.extend8_s`.
  - `f32.convert_i32_s` and `i32.reinterpret_f32`, the only float instructions.
- **Any other opcode is `Unsupported`,** including bytes that the specification doesn't define.

`invoke` refuses an export with more than one result (`Fault::Results`), though functions inside the module may have several.

## Limits

These are the host's, not Wasm's. Validation reports the first group as `Kind::Limit`, and a call reports the second as a `Fault`.

| Limit | Value |
|---|---|
| Module size | 1 MiB |
| Entries in a section | 4,096 |
| Parameters, or results, of a type | 128 |
| Locals of a function | 4,096 |
| Locals of a module | 65,536 |
| Nested blocks | 256 |
| Operands on a frame's stack (`OperandLimit`) | 4,096 |
| Call frames (`FrameLimit`) | 128 |
| Memory (`MemoryLimit`, or `memory.grow` returns -1) | 8,192 pages, 512 MiB |
| Work in `invoke` (`Budget`) | 1,000,000 |

`invoke_with_budget` takes its own budget. Each instruction costs 1. A call also costs the callee's locals, `memory.grow` its pages, and `memory.copy` and `memory.fill` their bytes.

## What the host supplies

- **The bytes** of one module. Nothing is linked or imported.
- **An export's name and arguments.** A wrong count or type is `Arity` or `ArgumentType`, and an unknown name is `MissingExport`.
- **Memory**, through `read_memory`, `write_memory` and `grow_memory` between calls. A copy out of bounds is `HostBounds` and changes nothing.

An instance keeps its globals and memory from one call to the next, also after a trap. The model has no clocks, files or other host services.

## What is proved

The claims are the `ensures` clauses in [`src/lib.rt`](src/lib.rt) and [`src/execute.rt`](src/execute.rt), about the model's `Decodes`, `Valid`, `Instantiated`, `Written`, `Invocation` and `Run`. They say nothing of what a guest computes.

- **`validate`**: if it accepts, the bytes decode completely to a model module, which is valid, and every body is typed against its signature.
- **`instantiate`**: if it returns an instance, its globals and memory are the model's store after instantiation.
- **`write_memory`, `read_memory`, `grow_memory`**: a successful copy is the model's write, or reads the model's bytes, and a failed one leaves memory as it was. A successful growth appends zeroed pages.
- **`invoke_with_budget`, `invoke`**: from the instance's store, with the arguments' bits,
  - a result is the model's `Invocation` to that result and the new store, in at most `budget` steps;
  - `Unreachable`, `DivideByZero` or `MemoryBounds` is a model run that faults with the new store, which keeps the writes made before the trap;
  - `Budget` is a prefix of a model run;
  - `InvalidState` never happens if the store fits the model (each global's bits fit its type, memory bytes are below 256 and pages stay within the maximum), the memory's maximum is below 2^32 pages, and the arguments' bits fit the export's parameter types.

For a sequence of calls and host copies, chain each claim's final store to the next one's start.

**Not proved**: that a valid module with enough resources is never refused. A call may still return `Results`, `FrameLimit`, `OperandLimit` or `MemoryLimit`, and the contracts say nothing about those. The model also lets `memory.grow` fail at any time, as the specification does.

The interpreter library has no `unproved` code, axioms or unchecked cases. The claims above exclude the command's `#[unconfined]` I/O, native lowering, executable cache and child process.

## What is trusted

The claim is about native code, so it has the limits of [the compiler's theorem](../../compiler/backend/refinement/README.md#limits) and [its trusted base](../../docs/THREAT_MODEL.md#what-is-trusted). The interpreter may abort for lack of stack or memory, and nothing bounds its time.

It also trusts the model itself: that `logic/wasm` says what the Core specification says for this profile. No proof connects the two. Browsers, Node and Wasmtime are different implementations, and [`tests/compare.mjs`](tests/compare.mjs) only compares this interpreter with Node and Wasmtime on its own calls.

## With the compiler's checker

The compiler's output checker, which is later work, will prove that the bytes Rattle emits behave as their MIR does, in this same model. Its claim and the interpreter's compose only when all of these agree:

- **The byte list.** Both are about one exact list. The checker compares the delivered file byte for byte, and `validate` decodes all of it.
- **The model's revision.** Both libraries are built against the same `logic/wasm`. A change to a rule or a signature there is a change to both claims.
- **Export identities.** An export is a name, and the model's `Exported` finds its function through the module's export list. The interpreter runs whatever the bytes map a name to. Two exports with one signature can be swapped and stay valid, so the checker has to compare each name's function with the one the compiler meant, and reject a mismatch. That test belongs to the checker's library and is not in this crate.
- **The ABI.** Arguments and results are the bits of `i32` and `i64` values. What a pointer, a length or a status means is the checker's claim, with the layout of the stack, the heap and the statics.
- **Host assumptions.** The checker's claim assumes what the host wrote before a call and how much memory it grew. Those have to be the `write_memory` and `grow_memory` calls actually made, within the limits above. The checker's claim is that a run exists, and this interpreter may still stop early at a limit or its budget.
