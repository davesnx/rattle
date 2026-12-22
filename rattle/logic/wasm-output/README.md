# Checking the zlib WebAssembly exports against MIR

From `rattle/`, run `node examples/zlib/browser/build.mjs` with a compiler
built from this checkout. The [browser build](../../examples/zlib/browser/build.mjs)
uses `--wasm-check codec` to check all four exports and their reachable
bodies before writing `zip.wasm`. The build uses `--unproved` to skip
proofs of the codec source.

The compiler checks the final bytes against packed MIR and asks AnTT to
check the proposed memory layouts against the quoted type declarations.
Run the command from `rattle/` so AnTT can read this checkout's `antt/lib`
and `logic` directories. The layout cache lives at `<output>.layouts`.
The browser build excludes it from the package.

For `--wasm-check compress_bound`, the [checker](../../compiler/backend/wasm/src/lib.rt)
requires the heap reset from the full module and checks the wrapper and
both reachable functions. It compares
the compiler's packed MIR for `compress_bound` and `stored_size` with
the functions used in the [proof](src/CompressBound.antt). It accepts
two instruction sequences for `stored_size` and single-byte call indices.
The compiler supplies the export's function ID and the two MIR lookups.
The theorem assumes those lookups agree with the quoted program. This
option skips the AnTT layout check for the buffer exports.

## What acceptance means

For each requested export, assume the arguments and starting store satisfy
the wrapper's preconditions. For every returning MIR run with the placement
and allocation choices below, exhibit a Wasm `Invocation` with the same
result and related final store. The input bytes stay unchanged, the output
bytes agree with MIR, and the stack pointer returns to its initial value.

This direction of simulation leaves open whether every possible Wasm
execution agrees with MIR. It says nothing about faults or aborts. For
example, `core::zeros` aborts when allocation returns null. Proving that
the Wasm traps there needs an outcome beyond the returning runs described
by `Ends` and `Invocation`.

## Check the delivered bytes

All four exports use the same module, packed MIR, declarations and
requested export map. The trust boundary includes the compiler's quotation
of MIR, its map from item IDs to packed definitions, and the local AnTT
sources used for layout checking.

1. Decode and validate the entire module through [`tools/wasm`](../../tools/wasm/proofs/Bridge.antt)
   and its `decodes-of` theorem. Resolve the requested names to wrappers.
2. Follow direct calls from each wrapper. Check each instance (function ID
   and concrete generic arguments) against its index, parameter types and
   result types. Check the emitter's suggested layouts and indices. Require
   a derivation for every body in the table, including recursive callees.
3. For each direct call, supply [`CallSite`](src/Rules.antt) evidence that
   `read_callee` resolves the MIR terms in the caller's context to the
   linked function ID and concrete arguments. [`Linking`](src/Linking.antt)
   uses those arguments in `context_of` when it checks the callee's body.
   `Linking.entered` handles the extra reservation for type tables.
   [`First.two-lengths`](src/First.antt) checks two specializations of
   `len` and `swapped-lengths` rejects calling the wrong one even when
    the instruction sequences are identical.
4. Derive `Emits` for each body and compose the simulations with `Linking`.
   Reject missing instances, unsupported statements and unmatched instructions.

[`Graph`](../../compiler/backend/wasm/specs/Lib.antt) pairs each body's
MIR calls in traversal order with the decoded `call` indices. It rejects
extra or missing calls. `site` gives `CallSite` for each position and
`Ports` links the three wrappers to the same table. The checker verifies
scalar parameter and result types. For generic types it checks the
proposed count of `i32` words against the signature. Deriving that count
from the concrete field layout remains open.

For general function bodies, `segment` walks the packed statements
and the instruction bytes together. It checks scalar field
projections, multiword assignments, direct calls and returns. It also checks structs
of three or more words, including nested records and
the order of the words read from or written to locals. For element addresses
it checks pointer operations, the size of the generic `u8`, `u16` or `u32`
element, casts and both direct and checked `usize` and `u32` arithmetic.
For checked `u64` addition it checks the carry test against the left
operand and verifies that the scratch local holds the sum.
For checked `u64` multiplication it checks the zero case and the division
test for overflow. The checksum code also uses `u64` shifts, remainder and
checked narrowing to `u32`.
It reads local indices with the proved unsigned LEB128 decoder, including
scratch locals used for overflow checks. Shifts check the amount guard when
present. The unary rules check boolean negation and `usize::leading_zeros`.
Loads and stores require the right opcode for the element width.

For branches, `segment` compares the ends of both arms with the instruction
boundaries found by `check_arm`. A loop must end in a branch back to its
start. `destination` counts every Wasm label and only the blocks and loops
in MIR. This accounts for the extra Wasm label when an exit crosses an `if`.
The checker requires `unreachable; end` at the function boundary, including
when all returns are inside a loop.

For `zeros`, the checker also matches the MIR that rounds the byte count
up to whole pages and the instructions that allocate and clear them.
The three buffer exports require a declared memory maximum of 8192 pages.
`derived-row` uses that limit, the checked instructions and the program
lookup to establish the row for each of these instances.

`compress` forwards to `compress_level` with level zero. For `decompress`,
the checker matches the MIR and bytes for the header, payload slice, initial
decoder state, scratch allocations and block loop. It checks `Bits.take`
and dispatch to stored, fixed and dynamic block handlers. The remaining
instructions, including the trailer checks, go through the same body checker
as the handlers. It also checks the slice helper and both ways of releasing the two
stack frames, including the early return of `-2` for inputs shorter than
eight bytes. In the dynamic block reader, [`Fill`](src/Fill.antt) checks the 19-byte code
length order, and `indexing` checks the bounds test and address calculation.

[`Wrapper.with-helpers`](src/Wrapper.antt) builds a table from `Rows`.
For each linked instance, supply either a full row or the function lookup
and a `Helper` proof. The latter uses `Length`, `SliceCopy` or `BinaryLeaf`
from the checker. [`Linking.leaf-row`](src/Linking.antt) turns the proof
into a row that works in any caller's table. `verified` requires evidence
for every table entry. [`Layouts.Valid`](src/Layouts.antt) and
`checked-records` discharge the `Records` premise by resolving each accessed
field against the program declarations in its concrete instance. The
compiler supplies candidate offsets. `check-layouts` checks both the field
type and the sum of the offsets on the projection path. For a whole
record store, [`Records.supported`](src/Records.antt) walks the layout
of each field. The checker accepts contiguous four-byte words in records
up to 56 bytes, with an optional final boolean byte and trailing padding.
`Scatter` checks the store offsets, including a final Boolean and word
whose memory order reverses their declaration order.

## Rules available for other exports

[`Rules`](src/Rules.antt) tracks the number of words in each argument,
local and result. `Places` consumes `local.set` instructions in reverse
order for assignments, struct construction and calls. [`Twice.pair-call`](src/Twice.antt)
returns both words and `reversed-pair` rules out swapping their destinations.
`Unpacks` checks projections against the field widths recorded at
construction, including when stores separate the projections.
After a `switch`, the checker can also follow projections from a
five-word result when every arm constructs the same five scalar fields.
`returns-split` and `Receive` carry the same information
across a call for four-word results. The checker requires those results
to consist of two two-word fields. Other scalar projections require fewer
than three words in the source. Nested fields can themselves contain
records. General nested projections and the `i32`
and `i64` layouts of every instance remain open.
[`Operators`](src/Operators.antt) covers selected
wide arithmetic, bit operations, checked and elided arithmetic and casts.
[`Slot.wide-access`](src/Slot.antt) checks 16- and 32-bit loads and stores
through direct pointers. `Slot.field-access` checks a store and a load
of the fourth `u32` at offset 12, both as a memory instruction offset and
as an explicit address addition. The checker handles word and boolean
fields. It checks a slice load against two word loads, or checks a load
of either component on its own. It also checks the six loads of `Tokens`
against a single MIR read of the record. Pointer loads preserve
the MIR pointer's provenance. `sink-verdicts` checks that `Sink`'s fourth
field starts at byte 16 and rejects byte 12.

[`Operators.layout-storage`](src/Operators.antt) uses the concrete type
and layout in the caller's context to determine a frame's size and alignment.
`framed` tracks the total reserved space across nested frames. A branch
inside a frame must target a label inside that frame.
[`Fill.nested-verdicts`](src/Fill.antt) checks a
return from two 16-byte frames and rejects restoring just 16 bytes.

[`Branch`](src/Branch.antt) checks a `switch` whose arm exits across the
`if` and `block` labels. Its default arm uses `memory.copy`. The copy proof
reads from the original store, including for overlapping ranges. The rule
requires a nonzero count. `Branch.copy-emits` derives this fact from the
length guard in `copy_from_slice` and preserves it through the assignments
that prepare both pointers. A zero count skips the copy.

## Memory during one call

Use a single relation for stack, host buffers and heap. The
[emitter](../../compiler/cli/rattle/src/build/wasm/memory.rt) partitions
linear memory as follows:

| Region | Rule |
| --- | --- |
| Stack | Global 0 starts at 16 MiB. Place frames according to [`Placed`](src/Runs.antt), with eight-byte rounding and a 64-byte guard. |
| Host buffers | Each starts at or above 16 MiB and ends within both current memory and 80 MiB. Two nonempty buffers must be disjoint. Empty buffers may share an address. |
| Heap | The wrapper resets global 1 to page 1280 (80 MiB), even if memory is smaller. The limit is 8192 pages (512 MiB). |

Model the input and output as separate MIR blocks with matching pointer
provenance and initial bytes. The input is read-only. Assume the host
meets the buffer bounds and aliasing checks.

For a successful `map_pages`, place the MIR block at the current heap
cursor in bytes. Advance by the requested size rounded up to 64 KiB pages.
Grow memory only when needed. Zero the requested bytes even when reusing
dirty memory. Match a null result only for a rejected size, exceeding the
limit or a refused `memory.grow`. A valid request that fits in existing
memory cannot fail arbitrarily.

[`Runs.Matches`](src/Runs.antt) constrains each mapping choice using the
initial page count and the heap blocks from this call. [`Stack.choose-map`](src/Stack.antt)
relates that choice to the current memory size. [`Allocate.buffered-site`](src/Allocate.antt)
supplies the instruction proof for `Rules.maps`. The MIR target permits
mapping, unmapping and remapping. The emitter and checker cover only mapping.

[`Wrapper.refines`](src/Wrapper.antt) takes a checked table of the reachable
functions. For either buffer signature it proves the wrapper resets the heap,
passes both slices to the body and returns with the stack pointer restored.
[`Stack.buffered-result`](src/Stack.antt) gives unchanged input bytes and
agreement on initialized output bytes.

## Calls on one instance

[`Sequence.sequence`](src/Sequence.antt) composes returning calls given
`Verified`. The compiler's `verified` theorem constructs it from the
`compress_bound` proof, `Ports`, `Graph` and the checked layouts.
`Sequences` in the [checker contract](../../compiler/backend/wasm/specs/Lib.antt)
relates finite sequences of returning MIR calls to Wasm invocations. The idle store has
the stack pointer at 16 MiB and byte-valued memory covering the stack,
in whole pages up to 512 MiB. Each wrapper resets the heap, so the previous
cursor can have any value. A call preserves these conditions and never
shrinks memory. `Runs` requires the next MIR call to return for every
related store left by the previous call. The theorem excludes traps and
host changes to memory between calls.

## Acceptance tests

Start with `compress_bound` in the [full browser build](../../examples/zlib/browser/build.mjs).
Building it alone omits the heap reset. In a 33,103-byte build, 93 bodies
and four wrappers gave these direct-call closures. Resolve the indices
afresh for each build.

| Export | Wrapper index in this build | Reachable functions including wrapper |
| --- | ---: | ---: |
| `compress_bound` | 94 | 3 |
| `decompress` | 96 | 24 |
| `compress_level` | 95 | 84 |
| `compress` | 93 | 85 |

For `compress_bound`, check the reset, the call through body 1 to body 4,
unsigned division by 65535, checked multiplication and checked addition.
Change the multiplier in [`stored_size`](../../examples/zlib/zip/src/bound.rt)
from 5 to 4 in the binary while keeping MIR fixed. Both modules instantiate,
but the result at input 0 changes from 11 to 10 and at 65535 from 65551 to
65549. Require rejection of this mutation and a changed heap reset.

Then check `decompress`, `compress_level` and `compress`. Exercise dirty
page reuse, growth, refusal and the memory limit. Reject a wrong callee,
wrong branch depth and reversed copy operands. Completion requires all
four exports checked together against the same module and MIR.
