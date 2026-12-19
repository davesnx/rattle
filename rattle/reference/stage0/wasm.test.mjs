import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

function workspace(t) {
    const path = mkdtempSync(`${tmpdir()}/rattle-wasm-`);
    t.after(() => rmSync(path, { recursive: true }));
    return path;
}

test("stage 0 compiles enum and slice operations from Rattle", async t => {
    const cwd = workspace(t);
    writeFileSync(`${cwd}/crates`, "core core/lib.rt\napp app/lib.rt\n");
    mkdirSync(`${cwd}/core`);
    writeFileSync(`${cwd}/core/lib.rt`, `
#[lang = "drop"]
pub trait Drop<level m> { fn drop(&mut self); }
#[lang = "copy"]
pub trait Copy {}
impl Copy for u8 {}
impl Copy for u16 {}
impl Copy for usize {}
impl Copy for i32 {}
#[intrinsic = "size_of"]
pub fn size_of<T>() -> usize;
#[lang = "non_null"]
pub struct NonNull<T>;
#[lang = "ref_slice"]
pub struct RefSlice<'a, T> { start: NonNull<T>, len: usize }
impl<T> Copy for RefSlice<'_, T> {}
#[lang = "mut_slice"]
pub struct MutSlice<'a, T> { start: NonNull<T>, len: usize }
`);
    mkdirSync(`${cwd}/app`);
    writeFileSync(`${cwd}/app/lib.rt`, `
pub enum Error { Invalid, TooSmall }
pub enum Status { Good(usize), Bad(Error) }
pub enum Maybe { Nothing, Some(&'static u8) }
pub fn size() -> usize { core::size_of::<Error>() }
pub fn bad() -> Status { Status::Bad(Error::TooSmall) }
pub fn good() -> Status { Status::Good(87) }
pub fn value(x: Status) -> usize {
    match x {
        Status::Good(n) => n,
        Status::Bad(Error::Invalid) => 12,
        Status::Bad(Error::TooSmall) => 13,
    }
}
pub fn empty() -> Maybe { Maybe::Nothing }
pub fn has(x: Maybe) -> u8 {
    match x { Maybe::Nothing => 0, Maybe::Some(_) => 1 }
}
pub fn pair(s: &[u8], i: usize) -> u16 {
    s[i] as u16 | (s[i + 1] as u16) << 8
}
pub fn reversed(s: &[u8], i: usize) -> u16 {
    s[i + 1] as u16 | (s[i] as u16) << 8
}
pub fn clear(s: &mut [u8], i: usize) -> u16 {
    let n = s[i] as u16 | (s[i + 1] as u16) << 8;
    s[i] = 0;
    n
}
`);
    const roots = ["size", "bad", "good", "value", "empty", "has", "pair", "reversed", "clear"];
    execFileSync(`${import.meta.dirname}/stage0.sh`, ["--unproved", "--wasm", "crates", "test.wasm",
        ...roots.map(name => `app::${name}`)], { cwd, env: { ...process.env, WORK: `${cwd}/work` } });
    const module = new WebAssembly.Module(readFileSync(`${cwd}/test.wasm`));
    await t.test("small tags, nested payloads and null pointer niches", () => {
        const w = new WebAssembly.Instance(module).exports;
        const p = w.alloc(16, 8);
        const bytes = new Uint8Array(w.memory.buffer, p, 16);
        assert.equal(w.size(), 1n);
        w.bad(p);
        assert.deepEqual([...bytes.slice(0, 2)], [1, 1]);
        assert.equal(w.value(p), 13n);
        w.good(p);
        assert.equal(new DataView(w.memory.buffer).getBigUint64(p + 8, true), 87n);
        assert.equal(w.value(p), 87n);
        bytes.fill(255);
        w.empty(p);
        assert.equal(w.has(p), 0);
        assert.equal(bytes[8], 255);
        new DataView(w.memory.buffer).setBigUint64(p, BigInt(p + 8), true);
        assert.equal(w.has(p), 1);
    });
    await t.test("unaligned pairs respect slice bounds, byte order and stores", () => {
        const w = new WebAssembly.Instance(module).exports;
        const p = w.alloc(20, 8);
        const view = new DataView(w.memory.buffer);
        view.setBigUint64(p, BigInt(p + 16), true);
        view.setBigUint64(p + 8, 3n, true);
        view.setUint16(p + 17, 0x1280, true);
        assert.equal(w.pair(p, 1n), 0x1280);
        assert.equal(w.reversed(p, 1n), 0x8012);
        assert.equal(w.clear(p, 1n), 0x1280);
        assert.equal(view.getUint8(p + 17), 0);
        assert.throws(() => w.pair(p, 2n), WebAssembly.RuntimeError);
    });
});

test("zlib wide loads stop at the slice end", {
    skip: !process.env.ZLIB_WORK && "Set ZLIB_WORK to the browser build's WORK directory",
}, t => {
    const output = `${workspace(t)}/loads.wasm`;
    const widths = [16, 32, 64];
    execFileSync(`${import.meta.dirname}/stage0.sh`, ["--unproved", "--wasm",
        `${import.meta.dirname}/../../examples/zlib/browser/crates`, output,
        ...widths.map(n => `bytes::load${n}`)], { env: { ...process.env, WORK: process.env.ZLIB_WORK } });
    const module = new WebAssembly.Module(readFileSync(output));
    for (const bits of widths) {
        const w = new WebAssembly.Instance(module).exports;
        const p = w.alloc(32, 8);
        const view = new DataView(w.memory.buffer);
        view.setBigUint64(p, BigInt(p + 16), true);
        view.setBigUint64(p + 8, 9n, true);
        view.setBigUint64(p + 17, 0xfedcba9876543210n, true);
        const last = 9 - bits / 8;
        const expected = bits === 64 ? view.getBigInt64(p + 16 + last, true)
            : bits === 32 ? view.getInt32(p + 16 + last, true) : view.getUint16(p + 16 + last, true);
        const load = w[`load${bits}`];
        assert.equal(load(p, BigInt(last)), expected);
        assert.throws(() => load(p, BigInt(last + 1)), WebAssembly.RuntimeError);
    }
});

for (const bits of [32, 64]) {
    test(`wrapping i${bits} division only traps on zero`, t => {
        const cwd = workspace(t);
        const ty = `int i${bits}`;
        writeFileSync(`${cwd}/Paths`, "(1, 102 ∷ []) ∷ []");
        writeFileSync(`${cwd}/Builtins`, "[]");
        writeFileSync(`${cwd}/Layouts`, "[]");
        writeFileSync(`${cwd}/Mir0`, `record { definitions = of_code 1 record {
            generics = record { parameter_count = 0; terms = [] };
            parameters = ${ty} ∷ ${ty} ∷ []; variables = ${ty} ∷ []; result = ${ty};
            body = seq (assign 2 (binary (div wrapping) (${ty}) (copy 0) (copy 1))) (seq (return (copy 2)) skip)
        } ∷ [] }`);
        execFileSync(process.execPath, [`${import.meta.dirname}/wasm.mjs`, "test.wasm", "f"], { cwd });
        const { f } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(`${cwd}/test.wasm`))).exports;
        const int = bits === 32 ? Number : BigInt;
        const min = int(-(2 ** (bits - 1)));
        assert.equal(f(min, int(-1)), min);
        assert.equal(f(int(21), int(-1)), int(-21));
        assert.equal(f(int(-21), int(2)), int(-10));
        assert.throws(() => f(min, int(0)), WebAssembly.RuntimeError);
    });
}
