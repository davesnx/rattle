# rattle-wasm

`rattle-wasm` adds WebAssembly to [Anthropic's Rattle](https://github.com/anthropics/rattle), a Rust-like language for writing programs and proving what they do. You can compile a Rattle library to Wasm, [compress a file in your browser](rattle/examples/zlib/README.md#run-lean-zip-in-a-browser), then run the same bytes in a WebAssembly interpreter written in Rattle itself.

| Part | What it does |
| --- | --- |
| [Backend](rattle/compiler/cli/rattle/src/build/wasm.rt) | `rattle build --unproved --target wasm-js` compiles the functions you export and the code they call into a `.wasm` file. |
| [Runner](rattle/tools/wasm/README.md#what-is-proved) | `rattle_wasm` validates the module and calls an export by name. We proved how the interpreter handles results, traps and step limits against a [model of Wasm](rattle/logic/wasm/src/Lib.antt) in [AnTT](antt/README.md), Rattle's proof assistant. |
| [Output checker](rattle/logic/wasm-output/src/Lib.antt) | For supported examples, it proves that when Rattle's intermediate representation (MIR) returns a value, the named export can return the same value in that model. |

## Run a Rattle function in Wasm

How much space should you reserve to compress 65,535 bytes? Build the [size calculation](rattle/examples/zlib/zip/src/bound.rt) from the zlib example and ask the runner.

You'll need [x86-64 Linux with AVX2 and Bazelisk installed as `bazel`](rattle/README.md#getting-started). If `rattle/build/rattle` is missing, [build the compiler](rattle/README.md#building-from-source) first. The initial bootstrap takes about four to six hours on 12 cores with 32 GiB of memory.

From the repository root:

```sh
cd rattle
build/rattle build --unproved --target wasm-js --crate-name zip \
  --wasm-export compress_bound --output build/bound.wasm \
  zip=examples/zlib/zip/src/wasm.rt
bazel build //tools/wasm/cli:rattle_wasm
bazel-bin/tools/wasm/cli/rattle_wasm run --invoke compress_bound build/bound.wasm 65535
```

The runner prints `65551`. That's the buffer capacity in bytes. The compressed stream can be shorter. You can [call the same file from Node.js](rattle/examples/zlib/README.md#compute-the-compression-bound-with-wasm-js) or [build the full codec](rattle/examples/zlib/README.md#compress-and-decompress-with-wasm-js).

**What this run checks.** You exercised the backend and interpreter on one input. `--unproved` skips proofs. The [separate proof for `compress_bound`](rattle/logic/wasm-output/src/CompressBound.antt) applies to a decoded module with the full codec's wrapper, which resets the heap. The standalone build above omits that reset.

## Give your agent a first task

Open the checkout in your coding agent. [AGENTS.md](AGENTS.md) points it to the [Rattle](skills/rattle/SKILL.md) and [AnTT](skills/antt/SKILL.md) skills. If your agent loads skills from its own directory, copy both folders from [`skills/`](skills/) there, including their supporting files.

With Node.js 22 installed, give your agent this prompt:

> Read AGENTS.md and both skills. Check for `rattle/build/rattle` before starting a bootstrap. Follow the root README to build `compress_bound` once. Run that same `.wasm` file in `rattle_wasm` and Node.js for inputs 65534, 65535 and 65536. Why does the recommended buffer grow by six bytes when the input grows by one? Show the commands, the results and the line of Rattle that explains the jump. Tell me which claims you tested and which have a proof.

For a change of your own, give the agent an export name, its contract and a boundary case. Ask it to keep the contract fixed and report any open proof goals. The [Wasm integration tests](rattle/tests/unproved/wasm.test.mjs) show how to exercise an export from JavaScript.

## Decisions we made

**Choose the target before evaluating constants.** The machine running the compiler has 64-bit pointers. `wasm-js` has 32-bit pointers. Even a constant like the size of `usize` depends on that choice. We use the target's layout when computing constants, placing data in memory and emitting instructions.

**Start from exports.** A browser calls a library many times and chooses the order. We let the caller name each entry point with `--wasm-export` at build time and `--invoke` at run time. There's no need for a synthetic `main`.

**Share one Wasm model.** The runner and checker need to agree on what the bytes mean. Keeping their proofs separate lets us ask two different questions: did the interpreter follow the module, and did the compiler preserve the program? We limited the [supported instructions and host features](rattle/tools/wasm/README.md#the-profile) to a subset we could model and exercise with zlib.

**Start fresh after a trap.** A Wasm trap stops execution but leaves earlier memory writes in place. The [JavaScript adapter](rattle/examples/zlib/browser/codec.mjs) discards the instance after a trap and creates a new one on the next call. For ordinary errors, like a short output buffer, it keeps partial output private and reuses the instance.

## Scope and license

This is research software. The proofs cover the [interpreter library](rattle/tools/wasm/README.md#what-is-trusted) and [specific output checks](rattle/logic/wasm-output/src/Lib.antt). They don't certify arbitrary compiler output, the [full Wasm codec](rattle/logic/wasm-output/README.md) or a browser's engine. Rattle and AnTT have [known safety gaps](rattle/docs/THREAT_MODEL.md). Keep them out of production and use trusted inputs and caches only.

See [upstream Rattle](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/README.md) for the original project and acknowledgments.

Copyright 2026 Anthropic PBC. [Apache License 2.0](LICENSE), except where a folder's license or notice says otherwise. See [NOTICE](NOTICE).
