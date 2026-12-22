import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { constants, deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import { compare } from "./benchmark.mjs";

const directory = process.env.ZLIB_PACKAGE;
const path = name => directory ? join(directory, name) : new URL(name, import.meta.url);
const { codec, load } = await import(path("codec.mjs"));
const module = new WebAssembly.Module(readFileSync(path("zip.wasm")));
const zip = directory ? await load() : codec(module);
const text = new TextEncoder().encode("Rattle 🐍 → Wasm\0\n".repeat(72));
const repeated = new TextEncoder().encode("The quick brown fox jumps over the lazy dog.\n".repeat(2000));

test("an unrelated Wasm module is rejected before the first request", () => {
    const empty = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    assert.throws(() => codec(empty), /Incompatible/);
});

test("the codec runs without host imports and computes its own buffer bounds", () => {
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    const { compress_bound } = new WebAssembly.Instance(module).exports;
    assert.equal(compress_bound(directory ? 0 : 0n), directory ? 11 : 11n);
    assert.equal(compress_bound(directory ? 65535 : 65535n), directory ? 65551 : 65551n);
});

if (directory) test("the package rejects incompatible metadata and mismatched files", async t => {
    const copy = mkdtempSync(join(tmpdir(), "rattle-codec-"));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    const manifest = JSON.parse(readFileSync(path("manifest.json")));
    const adapter = readFileSync(path("codec.mjs"), "utf8");
    const write = (name, data) => writeFileSync(join(copy, name), data);
    write("codec.mjs", adapter);
    write("zip.wasm", readFileSync(path("zip.wasm")));
    const { load } = await import(join(copy, "codec.mjs"));
    for (const change of [{ abi: 2 }, { limits: { ...manifest.limits, stack: 0 } }, { status: "checked" }]) {
        write("manifest.json", JSON.stringify({ ...manifest, ...change }));
        await assert.rejects(load(), /Incompatible zlib package/);
    }
    write("manifest.json", JSON.stringify(manifest));
    write("codec.mjs", adapter + "\n");
    await assert.rejects(load(), /Incompatible zlib package/);
    write("codec.mjs", adapter);
    write("zip.wasm", new Uint8Array(0));
    await assert.rejects(load(), /Incompatible zlib package/);
});

if (directory) test("qualification checks the version, memory limit and raw compress export independently", async t => {
    const root = mkdtempSync(join(tmpdir(), "rattle-qualify-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const copy = join(root, basename(directory));
    cpSync(directory, copy, { recursive: true });
    const { manifest } = await import(path("codec.mjs"));
    async function replace(wasm) {
        const updated = await manifest(readFileSync(path("codec.mjs")), wasm);
        writeFileSync(join(copy, "zip.wasm"), wasm);
        writeFileSync(join(copy, "manifest.json"), JSON.stringify(updated, null, 2) + "\n");
        const files = ["zip.wasm", "codec.mjs", "worker.mjs", "index.html", "benchmark.mjs",
            "src/lib.rt", "src/decode.rt", "manifest.json"].map(file => readFileSync(join(copy, file)));
        const digest = await crypto.subtle.digest("SHA-256", Buffer.concat(files));
        return join(root, `v1-${Buffer.from(digest).toString("hex")}`);
    }
    function reject(dir, message) {
        const run = spawnSync(process.execPath, [join(import.meta.dirname, "qualify.mjs"), dir], { encoding: "utf8" });
        assert.equal(run.status, 1, run.stderr);
        assert.match(run.stderr, message);
    }
    const smaller = readFileSync(path("zip.wasm"));
    const memory = smaller.indexOf(Buffer.from("0506010181028040", "hex"));
    assert.ok(memory > 0);
    smaller[memory + 7] = 32;
    const limited = await replace(smaller);
    reject(copy, /Package contents differ from the version name/);
    renameSync(copy, limited);
    reject(limited, /memory maximum/);
    renameSync(limited, copy);

    const wasm = readFileSync(path("zip.wasm"));
    const index = name => {
        const entry = Buffer.from(String.fromCharCode(name.length) + name + "\0");
        const start = wasm.indexOf(entry);
        assert.ok(start > 0);
        return start + entry.length;
    };
    wasm[index("compress")] = wasm[index("decompress")];
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm));
    assert.equal(exports.compress, exports.decompress);
    const renamed = await replace(wasm);
    renameSync(copy, renamed);
    reject(renamed, /Unexpected raw compress result/);
});

test("only the supplied view's actual bytes enter the stream", () => {
    zip.compress(new Uint8Array(128).fill(17), 0);
    const input = new Uint8Array(100).subarray(10, 74);
    Object.defineProperty(input, "length", { value: 128 });
    assert.deepEqual(new Uint8Array(inflateSync(zip.compress(input, 0))), new Uint8Array(64));
    const stream = deflateSync(text);
    Object.defineProperty(stream, "length", { get() { throw new Error("Unexpected getter"); } });
    assert.deepEqual(zip.decompress(stream, text.length), text);
    assert.throws(() => zip.compress(new Uint8Array(new SharedArrayBuffer(1))), TypeError);
});

test("recoverable errors reuse the instance, while a trap replaces it", t => {
    const Instance = WebAssembly.Instance;
    let allocations = 0, trap = false;
    const instances = t.mock.method(WebAssembly, "Instance", function (module) {
        const wasm = new Instance(module).exports;
        return { exports: { ...wasm,
            alloc(size, align) {
                allocations++;
                return wasm.alloc(size, align);
            },
            compress_bound(n) {
                if (trap) {
                    if (directory) wasm.decompress(0, 1, 0, 1);
                    else wasm.alloc(512 * 1024 * 1024, 1);
                }
                return wasm.compress_bound(n);
            },
        } };
    });
    const adapter = codec(module);
    const valid = deflateSync(text);
    assert.throws(() => adapter.compress(text, 6, text.length + 10), /Output buffer too small/);
    assert.equal(allocations, 0);
    assert.throws(() => adapter.decompress(valid, text.length - 1), /Output buffer too small/);
    assert.throws(() => adapter.decompress(new Uint8Array(), 0), /Invalid zlib stream/);
    assert.deepEqual(adapter.decompress(valid, text.length), text);
    assert.equal(instances.mock.callCount(), 1);
    trap = true;
    assert.throws(() => adapter.compress(text), WebAssembly.RuntimeError);
    trap = false;
    assert.deepEqual(adapter.decompress(valid, text.length), text);
    assert.equal(instances.mock.callCount(), 2);
});

test("nested calls and overlapping allocations cannot enter the codec", t => {
    const Instance = WebAssembly.Instance;
    let nested = true, overlap = false;
    function checkNested() {
        if (nested) {
            nested = false;
            assert.throws(() => adapter.compress(text), /already in use/);
        }
    }
    t.mock.method(WebAssembly, "Instance", function (module) {
        const wasm = new Instance(module).exports;
        return { exports: { ...wasm,
            compress_level(src, size, dst, capacity, level) {
                checkNested();
                return wasm.compress_level(src, size, overlap ? src : dst, capacity, level);
            },
            alloc(size, align) {
                checkNested();
                return overlap ? 32 : wasm.alloc(size, align);
            },
        } };
    });
    const adapter = codec(module);
    const stream = adapter.compress(text);
    overlap = true;
    assert.throws(() => adapter.compress(text), directory ? WebAssembly.RuntimeError : /Invalid allocation/);
    overlap = false;
    assert.deepEqual(adapter.decompress(stream, text.length), text);
});

function roundTrip(input, level) {
    const stream = zip.compress(input, level);
    assert.deepEqual(zip.decompress(stream, input.length), input);
    const { buffer, engine } = inflateSync(stream, { info: true });
    assert.equal(engine.bytesWritten, stream.length);
    assert.deepEqual(new Uint8Array(buffer), input);
    return stream;
}

test("all eleven levels produce zlib streams and repeat on the same instance", () => {
    for (let level = 0; level <= 10; level++) {
        const stream = roundTrip(text, level);
        assert.deepEqual(zip.compress(text, level), stream);
        if (level === 6) assert.ok(stream.length < text.length);
    }
});

test("empty, single-byte and multiblock input survive memory growth and reuse", () => {
    let seed = 1;
    const binary = new Uint8Array(70001).map(() => (seed = Math.imul(seed, 1664525) + 1013904223) >>> 24);
    const retained = zip.compress(text);
    for (const input of [new Uint8Array(), Uint8Array.of(255), binary, repeated]) {
        for (let level = 0; level <= 10; level++) roundTrip(input, level);
        for (const level of [0, 6])
            assert.deepEqual(zip.decompress(deflateSync(input, { level }), input.length), input);
    }
    assert.deepEqual(zip.decompress(retained, text.length), text);
});

test("stored, fixed and dynamic zlib blocks fit exactly after a short-buffer error", () => {
    const options = [{ level: 0 }, { strategy: constants.Z_FIXED }, { level: 6 }];
    for (const [type, settings] of options.entries()) {
        const stream = deflateSync(repeated, settings);
        assert.equal((stream[2] >> 1) & 3, type);
        assert.throws(() => zip.decompress(stream, repeated.length - 1), /Output buffer too small/);
        assert.deepEqual(zip.decompress(stream, repeated.length), repeated);
    }
});

test("nine-bit fixed literals cross byte boundaries and recover after truncation", () => {
    const input = Uint8Array.from({ length: 8 }, (_, i) => 144 + i);
    const stream = deflateSync(input, { strategy: constants.Z_FIXED });
    assert.equal((stream[2] >> 1) & 3, 1);
    const truncated = Buffer.concat([stream.subarray(0, -6), stream.subarray(-4)]);
    assert.throws(() => zip.decompress(truncated, input.length), /Invalid zlib stream/);
    assert.deepEqual(zip.decompress(stream, input.length), input);
});

test("a fixed block after a dynamic block uses the fixed tables again", () => {
    const input = Buffer.concat([repeated, repeated, repeated]);
    const frame = deflateSync(input);
    const fixed = { strategy: constants.Z_FIXED };
    const blocks = [fixed, { level: 6 }, fixed].map((options, i) =>
        deflateRawSync(repeated, i === 2 ? options : { ...options, finishFlush: constants.Z_FULL_FLUSH }));
    assert.deepEqual(blocks.map(block => (block[0] >> 1) & 3), [1, 2, 1]);
    const stream = Buffer.concat([frame.subarray(0, 2), ...blocks, frame.subarray(-4)]);
    assert.deepEqual(inflateSync(stream), input);
    assert.deepEqual(zip.decompress(stream, input.length), new Uint8Array(input));
});

test("invalid streams and short output buffers fail without spoiling the next call", () => {
    const valid = deflateSync(text);
    const corrupt = valid.slice().map((byte, i) => i === valid.length - 1 ? byte ^ 1 : byte);
    for (const bad of [new Uint8Array(), valid.subarray(0, 1), corrupt, valid.subarray(0, -1), Uint8Array.of(...valid, 0)]) {
        assert.throws(() => zip.decompress(bad, text.length), /Invalid zlib stream|Output buffer too small/);
        assert.deepEqual(zip.decompress(valid, text.length), text);
    }
    assert.throws(() => zip.compress(text, 6, 2), /Output buffer too small/);
    assert.throws(() => zip.decompress(valid, text.length - 1), /Output buffer too small/);
    assert.throws(() => zip.decompress(valid, 2 ** 32), RangeError);
    assert.throws(() => zip.decompress(valid, 32 * 1024 * 1024 + 1), RangeError);
    assert.throws(() => zip.compress(new Uint8Array(16 * 1024 * 1024 + 1)), RangeError);
    assert.throws(() => zip.decompress(new Uint8Array(32 * 1024 * 1024 + 1), 0), RangeError);
    assert.throws(() => zip.compress(text, 11), RangeError);
    assert.deepEqual(zip.decompress(valid, text.length), text);
});

test("paired comparisons distinguish faster throughput, slower calls and uncertain results", () => {
    const pairs = Array.from({ length: 10 }, (_, i) => [100, i % 2 ? 120 : 80]);
    assert.equal(compare(pairs, "ms").decision, "rerun");
    assert.equal(compare(Array(10).fill([100, 110]), "µs", 95).decision, "loss");
    assert.equal(compare(Array(10).fill([100, 112]), "MiB/s").decision, "gain");
    assert.throws(() => compare([[0, 1]], "ms"), /clock resolution/);
});

test("small-call percentiles pool timings and resample whole paired rounds", () => {
    const rounds = [[[1, 3, 20], [1, 2, 10]], [[4, 5, 6], [4, 5, 6]]];
    const median = compare(rounds, "µs");
    assert.equal(median.base, 4.5);
    assert.equal(median.candidate, 4.5);
    const tail = compare(rounds, "µs", 95);
    assert.deepEqual([tail.base, tail.candidate, tail.low, tail.high], [20, 10, 1, 2]);
    assert.throws(() => compare([[[1], [1, 2]]], "µs"), /paired measurements/);
});
