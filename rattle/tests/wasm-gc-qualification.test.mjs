// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

if (process.env.WASM_GC_REPORT) await import("./unproved/wasm-gc-web.test.mjs");

test("the checked tree borrow follows MIR even when both field indices validate", t => {
    const dir = mkdtempSync(join(tmpdir(), "gc-check-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const src = join(dir, "src");
    mkdirSync(src);
    writeFileSync(join(dir, "antt-project.json"), JSON.stringify({
        name: "Candidate",
        mounts: { std: resolve("antt/lib"), WasmGC: resolve("compiler/backend/wasm/gc") },
        "native-extensions": ["nat"],
    }));
    const source = `#![targets("wasm-js")]\n${readFileSync("tests/wasm-gc-tree.rt", "utf8")}`;
    const app = join(dir, "app.rt");
    const wasm = join(dir, "tree.wasm");
    const cert = join(dir, "tree.cert");
    function build(output, ...args) {
        const result = spawnSync(process.env.RATTLE ?? "build/rattle", [
            "build", "--unproved", "--target", "wasm-gc", "--crate-name", "app",
            "--library-crates", "core", "--wasm-export", "tree", "--output", output,
            ...args, "core=examples/zlib/wasm/core.rt", `app=${app},core`,
        ], { encoding: "utf8" });
        assert.ifError(result.error);
        return result;
    }
    function check(accept, executionOnly = false) {
        const result = build(cert, "--wasm-tree-candidate", wasm);
        assert.equal(result.status, 0, result.stderr);
        const lib = join(src, "Lib.antt");
        if (executionOnly) {
            const candidate = readFileSync(cert, "utf8").split("\nchecked :")[0];
            writeFileSync(lib, `${candidate}\nexecution : Agreement candidate 1 2 1\nexecution n = refl\n`);
        } else {
            copyFileSync(cert, lib);
        }
        const proof = spawnSync(process.env.ANTT ?? "build/cargo/release/antt",
            ["check", "--no-cache", src], { encoding: "utf8" });
        assert.ifError(proof.error);
        const log = proof.stdout + proof.stderr;
        assert.equal(proof.status, accept ? 0 : 1, log);
        if (accept) {
            assert(log.includes(`${executionOnly ? 2 : 4} declaration(s) admitted, 0 rejected, 0 with holes`), log);
        } else {
            assert.match(log, executionOnly ? /in `execution`/ : /in `checked`/, log);
        }
    }
    function run(bytes) {
        assert(WebAssembly.validate(bytes));
        return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.tree;
    }
    writeFileSync(app, source);
    const original = build(wasm);
    assert.equal(original.status, 0, original.stderr);
    const bytes = readFileSync(wasm);
    const tree = run(bytes);
    assert.equal(tree(4294967292) >>> 0, 4294967295);
    assert.throws(() => tree(4294967293), WebAssembly.RuntimeError);
    assert.throws(() => tree(4294967295), WebAssembly.RuntimeError);
    assert.equal(tree(41), 44);
    check(true);
    check(true, true);
    const wrongReturn = Buffer.from(bytes);
    assert.deepEqual([...wrongReturn.subarray(387, 390)], [0x20, 1, 0x0f]);
    wrongReturn[388] = 0;
    assert.equal(run(wrongReturn)(41), 41);
    writeFileSync(wasm, wrongReturn);
    check(false, true);
    t.diagnostic("return local 1 → 0: engine returns 41 instead of 44; execution proof alone rejects");
    const borrow = Buffer.from([0x20, 2, 0xfb, 22, 2, 0xfb, 2, 2, 1, 0x21, 10]);
    const start = bytes.indexOf(borrow);
    assert(start >= 0);
    assert.equal(bytes.lastIndexOf(borrow), start);
    bytes[start + 8] = 0;
    const left = run(bytes);
    assert.equal(left(41), 45);
    assert.equal(left(4294967291) >>> 0, 4294967295);
    assert.throws(() => left(4294967292), WebAssembly.RuntimeError);
    assert.throws(() => left(4294967294), WebAssembly.RuntimeError);
    writeFileSync(wasm, bytes);
    check(false);
    writeFileSync(app, source.replace("&mut root.right", "&mut root.left"));
    check(true);
    writeFileSync(app, source.replace("saved.right", "saved.left"));
    const unsupported = build(cert, "--wasm-tree-candidate", wasm);
    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /unsupported managed tree MIR/);
    assert(!existsSync(cert));
    t.diagnostic(`tree(41): 44 → 45, byte ${start + 8}: 1 → 0; both validate, only matching MIR accepted`);
});
