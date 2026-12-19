# Compiling from source with AnTT

`stage0.sh` takes Rattle source to an x86-64 Linux executable, using only AnTT, Bash and the GNU utilities. The grammar's spec parses, the reference resolves, types and elaborates, the typed body's spec lowers to MIR, and [the backend](../../bootstrap/README.md) writes the machine code.

```sh
cat > crates <<END
core library/core/src/lib.rt
os library/os/src/lib.rt
access library/access/src/lib.rt os
heap library/heap/src/lib.rt os
global library/global/src/lib.rt
alloc library/alloc/src/lib.rt global
std library/std/src/lib.rt os access heap global alloc
app app/main.rt std
END
reference/stage0/stage0.sh --unproved crates ./app
```

Each line of `crates` has a crate's name, its root file relative to that list, and the earlier crates that it uses. The first is `core`. The last has `main`, which returns a `u8` or an `ExitCode`.

`core` alone takes a few minutes, and the compiler about two hours on 12 cores. Resolving `std`'s names takes 17 GB, whatever `JOB_MEMORY` is.

| Variable | Meaning | Default |
|---|---|---|
| `JOBS` | How many copies of AnTT run at once | 8 |
| `JOB_MEMORY` | How many GiB each may take. A batch that needs more is run again, with fewer jobs. | 4 |
| `MAX_TYPE_DEPTH`, `SEARCH_DEPTH`, `MAX_MACRO_DEPTH` | The limits, as the compiler's options of those names give them | The compiler's |
| `SKIPPED`, `UNCOMPILED` | Files that list the items which may be skipped, but for functions' bodies, and the functions which may be left uncompiled | Any may |
| `WORK` | A folder for the steps' results. A run goes on from what is there, so empty it when the source changes. | A new one |

A function, constant or static that the reference refuses is skipped with a note, and is an error only if the program needs it. The program has every static that isn't skipped, so it needs all that those name. So is a function, or any item outside the dialect, whose header is refused. So is an impl, but a function that calls through that overflows as it starts. A look-up passes over a refused header, which can be wrong code with only that note, so give `SKIPPED` where it matters.

A function with over 500 variables isn't checked after elaboration, so a bug of the reference that is an error in a short function can be wrong code in a long one.

Lowering's time and memory grow with the square of a function's length, and elaboration's with the product of a guarded pattern's alternatives. In a generic function, a constant array is built again each time that it is indexed.

It is only for programs that the compiler accepts and that don't panic. It checks no borrows, contracts, impl headers, exhaustiveness, `Send` or `Sync`, and an operator that overflows has no defined result, even in the Rust dialect. `bootstrap/README.md` lists what the backend leaves out.

## Experimental WebAssembly output

`stage0.sh --unproved --wasm CRATES OUTPUT CRATE::FUNCTION...` uses Node.js to emit a standalone Wasm module from the reference frontend's MIR. The named functions replace `main` as the roots. Give each a distinct final name and no generic parameters. See the [zlib example](../../examples/zlib/README.md#run-lean-zip-in-a-browser) for the build command and a JavaScript caller.

The [emitter](wasm.mjs) specializes direct calls and trait methods with known implementations. It supports a subset of MIR. Indirect calls, vector operations and Linux services are unsupported. The native backend's proof does not apply. Use the same assumptions as for the reference frontend above, and test each export.

For each reachable named type, AnTT computes the layout from the program's declarations. Use the resulting field offsets and tags when inspecting memory. An enum can store its tag in an unused field value, such as the null address of an optional reference. The [byte-load optimization](loads.mjs) combines adjacent little-endian reads into a single unaligned load with a slice bounds check.

From `rattle/`, run `node --test reference/stage0/wasm.test.mjs` with Node.js 22 and `antt` on `PATH` to check enum layouts, slice reads and wrapping division. To also test the 16-, 32- and 64-bit reads in zlib, set `ZLIB_WORK` to the absolute path of the `WORK` directory from the browser build. This lets the test reuse the compiled crates.

* The module uses 32-bit linear memory addresses. Rattle pointers and `usize` stay 64 bits to agree with constant evaluation. A byte slice is an address and a length, each eight bytes, little-endian. Pass the 32-bit address of this descriptor. Aggregate results use a final output address.
* Each instance has a 16 MiB stack and up to 512 MiB of linear memory in total. `alloc(size, alignment)` reserves bytes until `reset()`. Individual frees have no effect. Call `reset()` only when no live value refers to those allocations. Copy outputs before resetting and refresh JavaScript views after calls that may grow memory.
* Panics and exhausted memory can trap. Discard the instance after a trap. Earlier writes may still be visible.
