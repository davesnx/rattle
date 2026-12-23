// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const compiler = resolve(process.env.RATTLE ?? "build/rattle");
const tree = readFileSync("tests/wasm-gc-tree.rt", "utf8");

function sections(bytes) {
    const result = new Map();
    let pos = 8;
    while (pos < bytes.length) {
        const id = bytes[pos++];
        let length = 0;
        for (let shift = 0; ; shift += 7) {
            const byte = bytes[pos++];
            length |= (byte & 127) << shift;
            if (!(byte & 128)) break;
        }
        result.set(id, bytes.subarray(pos, pos + length));
        pos += length;
    }
    assert.equal(pos, bytes.length);
    return result;
}

test("a reborrow edits the managed child and leaves a copy independent", t => {
    const cwd = mkdtempSync(join(tmpdir(), "rattle-gc-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const output = join(cwd, "out");
    const args = ["build", "--unproved", "--crate-name", "app", "--library-crates", "core", "--output", output];
    const app = join(cwd, "app.rt");
    writeFileSync(app, tree + "fn main() -> u8 { (tree(0) + tree(41) + tree(99)) as u8 }\n");
    const native = spawnSync(compiler, [...args, `core=${resolve("library/core/src/lib.rt")}`, "app=app.rt,core"],
        { cwd, encoding: "utf8" });
    assert.equal(native.status, 0, native.stderr);
    const expected = spawnSync(output).status;
    assert.equal(expected, 149);
    writeFileSync(app, `#![targets("wasm-js")]\n${tree}
pub fn leak(n: u32) -> usize { &raw const n as usize }
`);
    function build(target, name, failure) {
        const run = spawnSync(compiler, [
            ...args, "--incremental", "--target", target, "--wasm-export", name,
            `core=${resolve("examples/zlib/wasm/core.rt")}`, "app=app.rt,core",
        ], { cwd, encoding: "utf8", input: "\n" });
        assert.ifError(run.error);
        if (failure) {
            assert.notEqual(run.status, 0);
            assert.match(run.stderr, failure);
            assert(!existsSync(output));
            return;
        }
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stdout, "ok\nok\n");
        assert.match(run.stderr, /no theorem covers it/);
        const bytes = readFileSync(output);
        const module = new WebAssembly.Module(bytes);
        assert.deepEqual(WebAssembly.Module.imports(module), []);
        const { exports } = new WebAssembly.Instance(module);
        const parts = sections(bytes);
        assert.equal(parts.has(5), target === "wasm-js");
        if (target === "wasm-gc") {
            assert.deepEqual(Object.keys(exports), [name]);
            assert.equal(parts.get(1)[1], 0x5f);
            for (const op of [0, 1, 2, 5]) assert(parts.get(10).includes(Buffer.from([0xfb, op])));
        }
        if (name === "tree") {
            assert.equal(exports.tree(0) + exports.tree(41) + exports.tree(99), expected);
            assert.throws(() => exports.tree(-1), WebAssembly.RuntimeError);
            assert.equal(exports.tree(41), 44);
        } else {
            assert.equal(exports.single(123), 123);
        }
        return bytes;
    }
    build("wasm-gc", "tree");
    const gc = build("wasm-gc", "single");
    build("wasm-js", "single");
    assert.deepEqual(build("wasm-gc", "single"), gc);
    build("wasm-gc", "leak", /managed references have no byte address/);
});

test("AnTT checks relocation of a live field path", () => {
    const result = spawnSync(process.env.ANTT ?? "build/cargo/release/antt",
        ["check", "compiler/backend/wasm/gc/src"], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
});
