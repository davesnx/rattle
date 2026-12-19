import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { constants, deflateSync, inflateSync } from "node:zlib";
import { compare } from "./benchmark.mjs";
import { codec } from "./codec.mjs";

const module = new WebAssembly.Module(readFileSync(new URL("zip.wasm", import.meta.url)));
const zip = codec(module);
const text = new TextEncoder().encode("Rattle 🐍 → Wasm\0\n".repeat(72));
const repeated = new TextEncoder().encode("The quick brown fox jumps over the lazy dog.\n".repeat(2000));

test("an unrelated Wasm module is rejected before the first request", () => {
    const empty = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    assert.throws(() => codec(empty), /Incompatible/);
});

test("the codec runs without host imports and computes its own buffer bounds", () => {
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    const { compress_bound } = new WebAssembly.Instance(module).exports;
    assert.equal(compress_bound(0n), 11n);
    assert.equal(compress_bound(65535n), 65551n);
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
                if (trap) wasm.alloc(512 * 1024 * 1024, 1);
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
    t.mock.method(WebAssembly, "Instance", function (module) {
        const wasm = new Instance(module).exports;
        return { exports: { ...wasm, alloc(size, align) {
            if (nested) {
                nested = false;
                assert.throws(() => adapter.compress(text), /already in use/);
            }
            return overlap ? 32 : wasm.alloc(size, align);
        } } };
    });
    const adapter = codec(module);
    const stream = adapter.compress(text);
    overlap = true;
    assert.throws(() => adapter.compress(text), /Invalid allocation/);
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
