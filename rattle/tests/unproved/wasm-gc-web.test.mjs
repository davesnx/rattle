// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { bindObjects } from "../../library/wasm-gc/objects.mjs";
import { bindBuffers } from "../../library/wasm-gc/buffers.mjs";

const qualification = process.env.WASM_GC_REPORT ? {} : null;

function objects(module) {
    function rejects(call, message) {
        try {
            call();
        } catch (error) {
            if (typeof message === "string" ? error.message.includes(message) : error instanceof message) return;
            throw error;
        }
        throw new Error(`expected ${message}`);
    }
    const api = bindObjects(module);
    const a = api.create(3);
    const b = api.create(7);
    if (Reflect.ownKeys(a).length || !Object.isFrozen(a)) throw new Error("exposed owner");
    rejects(() => bindObjects(module).read(a), "foreign");
    rejects(() => api.edit({}, 5), "foreign");
    const results = [api.read(a)];
    api.edit(a, 12);
    api.edit(a, n => {
        rejects(() => api.edit(a, 90), "busy");
        rejects(() => api.release(a), "busy");
        rejects(() => api.read(a), "busy");
        api.edit(b, 42);
        return n + 4;
    });
    rejects(() => api.edit(a, () => { throw new Error("callback"); }), "callback");
    rejects(() => api.edit(a, () => -1), "u32");
    results.push(api.read(a), api.read(b), api.release(a));
    const c = api.create(0xffffffff);
    rejects(() => api.read(a), "stale");
    rejects(() => api.edit(a, 0), "stale");
    rejects(() => api.release(a), "stale");
    rejects(() => api.edit(b, 99), WebAssembly.RuntimeError);
    rejects(() => api.read(b), "stale");
    return [...results, api.read(c), api.release(c)];
}

function exercise(bytes) {
    const module = new WebAssembly.Module(bytes);
    const { exports } = new WebAssembly.Instance(module);
    const values = [0, 1, 2, 3].map(exports.local);
    values.push(exports.boxed(0), exports.boxed(1), exports.boxed(2), exports.number(10));
    for (const kind of [0, 1, 2]) values.push(exports.variant(kind));
    values.push(exports.view(1, 3, 1), exports.view(2, 4, 0), exports.view(0, 4, 3));
    for (const call of [
        () => exports.local(4), () => exports.local(-1),
        () => exports.view(1, 3, 2), () => exports.view(1, 3, -1),
        () => exports.view(1, 1, 0), () => exports.view(3, 2, 0),
        () => exports.view(0, 5, 0),
    ]) {
        try {
            call();
            throw new Error("expected a bounds trap");
        } catch (error) {
            if (!(error instanceof WebAssembly.RuntimeError)) throw error;
        }
    }
    return [...values, exports.local(1), exports.repeated(3), exports.view(1, 3, 1), ...objects(module)].join(",");
}

test("managed object handles, Box moves and Drop, enums, arrays and subslices in Node and Chromium", t => {
    const cwd = mkdtempSync(join(tmpdir(), "rattle-array-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const source = `
use alloc::boxed::Box;

#[derive(Clone, Copy)]
pub struct Leaf { value: u32 }
#[derive(Clone, Copy)]
pub struct Tree { left: Leaf, right: Leaf }
pub fn object_create(n: u32) -> Box<Tree> {
    Box::new(Tree { left: Leaf { value: 10 }, right: Leaf { value: n } })
}
pub fn object_read(tree: Box<Tree>) -> (Box<Tree>, u32) {
    let n = tree.right.value;
    (tree, n)
}
pub fn object_edit(mut tree: Box<Tree>, n: u32) -> Box<Tree> {
    tree.right.value = n;
    if n == 99 {
        tree.left.value = 0;
        tree.right.value = n / tree.left.value;
    }
    tree
}
pub fn object_release(tree: Box<Tree>) -> u32 {
    tree.right.value ^ tree.left.value
}

struct Tracked<'a> { trace: &'a mut u32, value: u32 }
impl Drop for Tracked<'_> {
    fn drop(&mut self) {
        *self.trace = *self.trace * 10 + self.value;
    }
}
fn pass(b: Box<Tracked<'_>>) -> Box<Tracked<'_>> { b }
fn edit_box(trace: &mut u32, mode: u32) {
    let b = Box::new(Tracked { trace, value: 3 });
    let mut moved = pass(b);
    moved.value += 1;
    if mode == 0 { return; }
    if mode == 1 {
        let mut inner = *moved;
        inner.value += 2;
    } else {
        moved.value += 3;
    }
}
pub fn boxed(mode: u32) -> u32 {
    let mut trace = 1;
    edit_box(&mut trace, mode);
    edit_box(&mut trace, 0);
    trace
}
pub fn number(n: u32) -> u32 {
    let mut value = Box::new(n);
    *value += 5;
    *value
}
#[derive(Clone, Copy)]
enum Choice<T> { Empty, One(T), Pair(T, T) }
fn make(kind: u32) -> Choice<u64> {
    match kind {
        0 => Choice::Empty,
        1 => Choice::One(7),
        _ => Choice::Pair(3, 10),
    }
}
fn score(value: Choice<u64>) -> u32 {
    match value {
        Choice::Empty => 1,
        Choice::One(x) => x as u32,
        Choice::Pair(x, y) => (x as u32) * 2 + y as u32,
    }
}
fn change(value: &mut Choice<u64>) {
    match value {
        Choice::Empty => *value = Choice::One(5),
        Choice::One(x) => *x += 2,
        Choice::Pair(_, y) => *y += 4,
    }
}
pub fn variant(kind: u32) -> u32 {
    let mut value = make(kind);
    let saved = value;
    change(&mut value);
    score(value) + score(saved)
}
fn set(x: &mut u8) { *x = 40; }
fn edit(bytes: &mut [u8], i: usize) { set(&mut bytes[i]); }
fn narrow(bytes: &mut [u8], a: usize, b: usize, i: usize) {
    edit(&mut bytes[a..b], i);
}
fn read(bytes: &[u8]) -> u32 { bytes[1] as u32 }
fn second(bytes: &[u8]) -> u32 { read(&bytes[1..3]) }
pub fn view(a: usize, b: usize, i: usize) -> u32 {
    let mut bytes = [1u8, 2, 3, 4];
    let saved = bytes;
    narrow(&mut bytes, a, b, i);
    second(&bytes) + second(&saved)
}
pub fn local(i: usize) -> u32 {
    let mut bytes = [1u8, 2, 3, 4];
    let copy = bytes;
    set(&mut bytes[i]);
    bytes[i] as u32 + copy[i] as u32
}
pub fn repeated(i: usize) -> u32 {
    let mut bytes = [7u8; 4];
    set(&mut bytes[i]);
    bytes[0] as u32 + bytes[3] as u32
}
`;
    const compiler = resolve(process.env.RATTLE ?? "build/rattle");
    const app = join(cwd, "app.rt");
    writeFileSync(app, `${source}
fn main() -> u8 {
    let (tree, n) = object_read(object_edit(object_create(3), 12));
    let (tree, m) = object_read(object_edit(tree, n + 4));
    if m != 16 || object_release(tree) != 26 { return 3; }
    if boxed(0) != 144 || boxed(1) != 164 || boxed(2) != 174 || number(10) != 15 { return 2; }
    if variant(0) != 6 || variant(1) != 16 || variant(2) != 36 { return 1; }
    (view(1, 3, 1) + view(2, 4, 0) + view(0, 4, 3)) as u8
}
`);
    const native = spawnSync(compiler, [
        "build", "--unproved", "--crate-name", "app", "--library-crates", "core,os,access,heap,global,alloc,std",
        "--output", "native", `core=${resolve("library/core/src/lib.rt")}`,
        `os=${resolve("library/os/src/lib.rt")},core`,
        `access=${resolve("library/access/src/lib.rt")},core,os`,
        `heap=${resolve("library/heap/src/lib.rt")},core,access,os`,
        `global=${resolve("library/global/src/lib.rt")},core`,
        `alloc=${resolve("library/alloc/src/lib.rt")},core,global`,
        `std=${resolve("library/std/src/lib.rt")},core,access,alloc,global,heap,os`,
        "app=app.rt,core,alloc,std",
    ], { cwd, encoding: "utf8" });
    assert.equal(native.status, 0, native.stderr);
    assert.equal(spawnSync(join(cwd, "native")).status, 43 + 43 + 6);
    const build = (output, ...names) => spawnSync(compiler, [
        "build", "--unproved", "--target", "wasm-gc", "--crate-name", "app",
        "--library-crates", "core,alloc", "--output", output,
        ...names.flatMap(name => ["--wasm-export", name]),
        `core=${resolve("examples/zlib/wasm/core.rt")}`,
        `alloc=${resolve("examples/zlib/wasm/alloc.rt")},core`, "app=app.rt,core,alloc",
    ], { cwd, encoding: "utf8" });
    writeFileSync(app, `#![targets("wasm-js")]
use alloc::boxed::Box;
pub fn reuse(n: u32) -> u32 {
    let original = Box::new(n);
    let moved = original;
    *original + *moved
}
`);
    const rejected = build("reuse.wasm", "reuse");
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /value may have been moved/);
    const names = ["object_create", "object_edit", "object_read", "object_release"];
    const web = `#![targets("wasm-js")]\n${source}`;
    writeFileSync(app, web.replace("object_release(tree: Box<Tree>)", "object_release(tree: Box<Leaf>)")
        .replace("tree.right.value ^ tree.left.value", "tree.value"));
    const mismatch = build("mismatch.wasm", ...names);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /invalid managed object signature for `object_release`/);
    writeFileSync(app, web);
    const result = build("module.wasm", "local", "repeated", "view", "variant", "boxed", "number", ...names);
    assert.equal(result.status, 0, result.stderr);
    const bytes = readFileSync(join(cwd, "module.wasm"));
    assert(bytes.includes(Buffer.from([0xfb, 8])));
    assert(bytes.includes(Buffer.from([0xfb, 11])));
    const expected = "41,42,43,44,144,164,174,15,6,16,36,43,43,6,42,47,43,3,16,42,26,4294967295,4294967285";
    assert.equal(exercise(bytes), expected);
    if (qualification) {
        qualification.objects = bytes;
        const linear = spawnSync(compiler, [
            "build", "--unproved", "--target", "wasm-js", "--crate-name", "app",
            "--library-crates", "core,alloc", "--output", "linear.wasm",
            ...names.flatMap(name => ["--wasm-export", name]),
            `core=${resolve("examples/zlib/wasm/core.rt")}`,
            `alloc=${resolve("examples/zlib/wasm/alloc.rt")},core`, "app=app.rt,core,alloc",
        ], { cwd, encoding: "utf8" });
        assert.equal(linear.status, 1, linear.stderr);
        qualification.objectDiagnostic = linear.stderr.trim();
    }
    browserCheck(t, cwd, bytes, exercise, expected);
});

function browserCheck(t, cwd, bytes, run, expected) {
    const page = join(cwd, "test.html");
    const bindings = readFileSync(resolve("library/wasm-gc/buffers.mjs")).toString("base64");
    writeFileSync(page, `<meta charset="utf-8"><body><script type="module">
        import { bindBuffers } from "data:text/javascript;base64,${bindings}";
        ${bindObjects}
        ${objects}
        const bytes = Uint8Array.from(atob("${bytes.toString("base64")}"), c => c.charCodeAt(0));
        document.body.textContent = (${run})(bytes);
    </script></body>`);
    const chrome = process.env.CHROMIUM ?? "chromium";
    t.diagnostic(`${process.version}; ${spawnSync(chrome, ["--version"], { encoding: "utf8" }).stdout}`);
    const browser = spawnSync(chrome, [
        "--headless", "--dump-dom", `--user-data-dir=${join(cwd, "profile")}`, `file://${page}`,
    ], { encoding: "utf8", timeout: 30000 });
    assert.ifError(browser.error);
    assert.equal(browser.status, 0, browser.stderr);
    assert(browser.stdout.includes(`<body>${expected}</body>`), browser.stdout.slice(0, 500));
}

function buffers(bytes) {
    function check(ok) {
        if (!ok) throw new Error("unexpected buffer result");
    }
    function rejects(fn, type) {
        try { fn(); } catch (error) {
            if (error instanceof type) return;
            throw error;
        }
        throw new Error(`expected ${type.name}`);
    }
    const module = new WebAssembly.Module(bytes);
    const api = bindBuffers(module), other = bindBuffers(module);
    const text = "\ufeffcafé\0東京🦀";
    check(api.text("transform", text, 64, 0) === text);
    check(api.text("transform", "", 0, 0) === "");
    rejects(() => api.text("transform", "\ud800", 4, 0), TypeError);
    rejects(() => api.text("transform", "x", 4, 3), TypeError);
    rejects(() => api.text("transform", text, 2, 0), RangeError);
    const data = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const src = data.subarray(0, 2), dst = data.subarray(2, 6);
    rejects(() => api.call("tree", src, dst), TypeError);
    rejects(() => api.call("transform", src, new Uint16Array(2), 0), TypeError);
    rejects(() => api.call("transform", src, dst, () => { throw new Error("cancel"); }), Error);
    rejects(() => api.call("transform", src, data.subarray(1), 0), TypeError);
    check(api.call("transform", src, dst, () => {
        rejects(() => api.call("transform", src, dst, 0), TypeError);
        rejects(() => other.call("transform", dst, src, 0), TypeError);
        rejects(() => other.call("transform", src, dst.subarray(1), 0), TypeError);
        check(data.join() === "1,2,3,4,5,6,7,8");
        return 1;
    }) === 2);
    check(data.join() === "1,2,4,6,5,6,7,8");
    check(api.call("transform", src, dst, 6) === 1);
    check(data.join() === "1,2,1,6,5,6,7,8");
    check(api.call("transform", src, dst, 4) === -1);
    rejects(() => api.call("transform", src, dst, 5), RangeError);
    check(data.join() === "1,2,1,6,5,6,7,8");
    const Original = WebAssembly.Instance;
    let created = 0;
    try {
        WebAssembly.Instance = class extends Original {
            constructor(...args) { super(...args); created++; }
        };
        check(api.call("transform", src, dst, 0) === 2);
        const before = created;
        rejects(() => api.call("transform", src, dst, 2), WebAssembly.RuntimeError);
        check(data.join() === "1,2,1,2,5,6,7,8");
        check(api.call("transform", src, dst, 1) === 2);
        check(created === before + 1);
    } finally {
        WebAssembly.Instance = Original;
    }
    const input = new TextEncoder().encode(text.repeat(5000));
    const compressed = new Uint8Array(input.length + 128);
    const plain = new Uint8Array(input.length);
    for (const level of [0, 6, 10]) {
        const n = api.call("compress_level", input, compressed, level);
        check(n > 0);
        plain.fill(0);
        check(api.call("decompress", compressed.subarray(0, n), plain) === input.length);
        check(input.every((b, i) => b === plain[i]));
    }
    const wasm = new WebAssembly.Instance(module).exports;
    check(wasm.memory instanceof WebAssembly.Memory && wasm.tree(9) === 11);
    check(wasm.compress_level(16777216, 2, 16777218, 32, 6) > 0);
    check(wasm.tree(12) === 14);
    return "utf8,copy-back,conflicts,recovery,zlib,tree";
}

test("WasmGC UTF-8, mutable views, recovery and zlib in Node and Chromium", t => {
    const cwd = mkdtempSync(join(tmpdir(), "rattle-buffers-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "app.rt"), `#![targets("wasm-js")]
#[derive(Clone, Copy)]
struct Leaf { n: u32 }
#[derive(Clone, Copy)]
struct Tree { left: Leaf, right: Leaf }
fn touch(field: &mut u32) { *field += 1; }
pub fn tree(n: u32) -> u32 {
    let mut t = Tree { left: Leaf { n: 1 }, right: Leaf { n } };
    touch(&mut t.right.n);
    t.left.n + t.right.n
}
pub fn transform(input: &[u8], out: &mut [u8], mode: u32) -> i32 {
    if input.len() > out.len() { return -1; }
    let mut index = 0u32;
    while (index as usize) < input.len() {
        let i = index as usize;
        out[i] = if mode == 1 { (out[i] as u32 + input[i] as u32) as u8 } else { input[i] };
        touch(&mut index);
    }
    if mode == 2 { out[0] = 99; return input[input.len()] as u32 as i32; }
    if mode == 3 { out[0] = 255; }
    if mode == 4 { out[0] = 99; return -1; }
    if mode == 5 { out[0] = 99; return out.len() as i32 + 1; }
    if mode == 6 { return 1; }
    input.len() as i32
}
`);
    const names = ["tree", "transform", "compress_level", "decompress"];
    const build = (target, output, exports) => spawnSync(resolve(process.env.RATTLE ?? "build/rattle"), [
        "build", "--unproved", "--target", target, "--crate-name", "app",
        "--library-crates", "core", "--output", output,
        ...exports.flatMap(name => ["--wasm-export", name]),
        `core=${resolve("examples/zlib/wasm/core.rt")}`,
        `zip=${resolve("examples/zlib/zip/src/wasm.rt")}`,
        `checksum=${resolve("third_party/adler2/checksum/src/wasm.rt")},core`,
        `bytes=${resolve("examples/zlib/bytes/src/wasm.rt")},core`,
        `lean_blocks=${resolve("third_party/lean-zip/lean_blocks/src/wasm.rt")},core`,
        `lean_matches=${resolve("third_party/lean-zip/lean_matches/src/wasm.rt")},core,bytes,lean_blocks`,
        `lean_optimal=${resolve("third_party/lean-zip/lean_optimal/src/wasm.rt")},core,bytes,lean_blocks`,
        `decode=${resolve("examples/zlib/wasm/decode.rt")},core,checksum`,
        `encode=${resolve("examples/zlib/wasm/encode.rt")},core,zip,checksum,bytes,lean_blocks,lean_matches,lean_optimal`,
        "app=app.rt,core,encode,decode",
    ], { cwd, encoding: "utf8" });
    const result = build("wasm-gc", "mixed.wasm", names);
    assert.equal(result.status, 0, result.stderr);
    const bytes = readFileSync(join(cwd, "mixed.wasm"));
    const expected = "utf8,copy-back,conflicts,recovery,zlib,tree";
    assert.equal(buffers(bytes), expected);
    if (qualification) {
        const baseline = build("wasm-js", "linear.wasm", names.slice(1));
        assert.equal(baseline.status, 0, baseline.stderr);
        qualification.linear = readFileSync(join(cwd, "linear.wasm"));
        qualification.mixed = bytes;
    }
    browserCheck(t, cwd, bytes, buffers, expected);
});

if (qualification) test("qualify managed fixtures across four engines", async t => {
    const { qualify } = await import("../wasm-gc-engines.mjs");
    await qualify(t, qualification, objects, buffers);
});
