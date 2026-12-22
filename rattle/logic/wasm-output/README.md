# Checking the zlib WebAssembly exports against MIR

Add `--wasm-check compress_bound` to the compiler arguments in the
[browser build](../../examples/zlib/browser/build.mjs) to check that
export before writing `zip.wasm`. The build still uses `--unproved`.
When all three buffer exports are present, the checker also verifies their
signatures, wrapper instructions and call targets in the same validated
module. It checks direct calls in every body, the forwarding call from
`compress` to `compress_level` at level zero, and `decompress` through
the end of its block loop. It checks `Bits.take`, the
`u8` and `u32` instances of `core::zeros` and slice `len`, the payload
slice helper, `copy_from_slice` and selected min, max and wrapping
arithmetic helpers. Only `compress_bound` has a complete proof for every
reachable function.

The [checker](../../compiler/backend/wasm/src/lib.rt) validates the final
bytes and checks the wrapper and both reachable functions. It compares
the compiler's packed MIR for `compress_bound` and `stored_size` with
the functions used in the [proof](src/CompressBound.antt). It accepts
two instruction sequences for `stored_size` and single-byte call indices.
The compiler supplies the export's function ID and the two MIR lookups.
The theorem assumes those lookups agree with the quoted program.

## What acceptance means

The goal for each export is the following. Assume the arguments and starting store satisfy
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

To extend the check to the remaining exports, use the same module and
the compiler's packed MIR, declarations and requested export map.
The trust boundary includes the compiler's quotation of MIR.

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

[`Decompress`](src/Decompress.antt) and [`Dispatch`](src/Dispatch.antt)
cover the decoder's first 1,096 instruction bytes. They check the two
stack allocations, the call to `len`, the minimum
length of eight bytes, both header reads, and the method, window, dictionary
and divisibility checks. An invalid header returns `-2` after releasing both
frames. The payload starts after the two-byte header and ends before the
four-byte checksum. `range-leaf` covers all 191 instruction bytes of the
slice helper, including the empty range. The decoder constructs `Bits`
from that slice, position zero and a clear failure flag. It constructs
`Window` from the output slice and an initial end of zero. The checker
matches both records' stack stores, the three calls to `core::zeros`, the
initial `have_fixed` flag and the final 19 bytes of frame cleanup.

At the start of each block the checker matches the call to `bits.take(3)`
and the shift `head >> 1`. It checks that the decoder loads `Bits.failed`
at byte offset 12. If the flag is set or the block type is 3, the decoder
releases both frames and returns `-2`.

[`Take`](src/Take.antt) covers all 444 instruction bytes of `Bits.take`.
It checks the input slice and position loads, the short-input path that
sets `failed`, and the loop that assembles bits across byte boundaries.
`reader-row` links the calls to `len` and `min` given `ReaderTypes` and
the function lookup.

The block loop calls `stored` for type 0. For type 2 it calls `dynamic`
and clears `have_fixed`. For type 1 it calls `fixed` only when the tables
need rebuilding. Both coded paths call `compressed`. The checker matches
the four call targets and their arguments, propagation of a nonzero
status, and the exit on the final block. The four callees still need
their own body proofs.

[`Records.decoder-layouts`](src/Records.antt) derives the 16-byte `Bits` and
12-byte `Window` layouts and the encoding of their initialized fields.
[`decoder-row`](../../compiler/backend/wasm/specs/Lib.antt) still requires
`DecoderTypes` evidence for the program's declarations, generic arguments
and type depth, plus a derivation of the code after the loop that checks
input consumption and the Adler-32 trailer. `encoder-row`
checks the forwarding body given the compiler's function lookup.

[`Wrapper.with-helpers`](src/Wrapper.antt) builds a table from `Rows`.
For each linked instance, supply either a full row or the function lookup
and a `Helper` proof. The latter uses `Length`, `SliceCopy`, `Subrange` or `BinaryLeaf`
from the checker. [`Linking.leaf-row`](src/Linking.antt) turns the proof
into a row that works in any caller's table. The list of arithmetic
functions comes from the emitter, so its checks alone cannot establish
that every reachable function has a row.

## Rules available for other exports

[`Rules`](src/Rules.antt) tracks the number of words in each argument,
local and result. `Places` consumes `local.set` instructions in reverse
order for assignments, struct construction and calls. [`Twice.pair-call`](src/Twice.antt)
returns both words and `reversed-pair` rules out swapping their destinations.
Struct construction flattens nested fields in declaration order. Each
struct needs at least two fields. The direct field rule requires a two-word
pair so the field index selects the right word. For fields in memory,
`FieldAt` checks the byte offset against the layout. `Bits.take` uses
this rule for the two words of the input slice, the position and the
failure flag. Single-field structs, direct projections from wider
structs and checking the `i32` and `i64` layouts of every
instance remain open. [`Operators`](src/Operators.antt) covers selected
wide arithmetic, bit operations, checked and elided arithmetic and casts.
[`Slot.wide-access`](src/Slot.antt) checks 16- and 32-bit loads and stores
through direct pointers at offset zero. For whole records, `FieldStores`
checks the source word, width and offset of each store. `RecordLayout`
relates those words to initialized MIR bytes. For example, `Bits` uses
three four-byte stores and a byte store at offset 12. The proof preserves
memory outside the record and leaves its three padding bytes unconstrained.

[`Operators.layout-storage`](src/Operators.antt) uses the concrete type
and layout in the caller's context to determine a frame's size and alignment.
`framed` tracks the total reserved space across nested frames entered
outside control labels. [`Fill.nested-verdicts`](src/Fill.antt) checks a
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

The decoder allocates 320 bytes for code lengths, then 304 and 48 `u32`
elements for the two symbol tables. The checker verifies the complete
260-byte body of each `core::zeros` specialization. It checks the element
size, rounding to whole pages, the call to `usize::max` for the one-page
minimum, the mapping instructions, the null check and the returned slice.
`zeros-row` and `maximum-row` use the checked calls and the program's
function lookups to supply rows for these helpers.

[`Wrapper.refines`](src/Wrapper.antt) takes a checked table of the reachable
functions. For either buffer signature it proves the wrapper resets the heap,
passes both slices to the body and returns with the stack pointer restored.
[`Stack.buffered-result`](src/Stack.antt) gives unchanged input bytes and
agreement on initialized output bytes. The compiler still needs to derive the
table for each of the three buffer exports.

## Calls on one instance

[`Sequence.sequence`](src/Sequence.antt) composes returning calls given
`Verified`. The compiler's `verified` theorem constructs it from the
`compress_bound` proof, `Ports` and the missing `Rows` proofs. The idle store has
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

The [compiler tests](../../tests/unproved/wasm.test.mjs) change the decoder's
minimum length, read `stream[0]` twice, and change `% 31` to `% 30` in
separate builds. Other tests move either payload boundary, change how the
slice helper handles an empty range, or change the initial values of
`Bits.pos`, `Bits.failed` or `Window.end`. Allocation tests change each
table length, the `have_fixed` flag, page rounding, the null check and
the comparison in `usize::max`. Block tests change the bit count, shift,
reserved type or `||` in the error condition. They also change the reader's
failure flag, shifts and position update, the block type comparisons,
table reuse and argument order, error propagation and the final-block
exit. Each build produces valid Wasm without
the check. With the check enabled, the compiler rejects each change and
leaves no output file.
