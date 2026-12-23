// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

const start = 16 * 1024 * 1024;
const capacity = 64 * 1024 * 1024;
const active = new Set();
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

function view(value) {
    if (Reflect.get(typedArray, Symbol.toStringTag, value) !== "Uint8Array") {
        throw new TypeError("expected a Uint8Array");
    }
    const buffer = Reflect.get(typedArray, "buffer", value);
    if (!(buffer instanceof ArrayBuffer) || buffer.resizable) {
        throw new TypeError("expected fixed unshared storage");
    }
    return new Uint8Array(buffer, Reflect.get(typedArray, "byteOffset", value),
        Reflect.get(typedArray, "byteLength", value));
}

function overlaps(a, b) {
    return a.buffer === b.buffer && a.length > 0 && b.length > 0 &&
        a.byteOffset < b.byteOffset + b.length && b.byteOffset < a.byteOffset + a.length;
}

export function bindBuffers(module) {
    const names = new Set(WebAssembly.Module.customSections(module, "rattle.buffers.v1")
        .map(section => decoder.decode(section)));
    if (!names.size) throw new TypeError("missing Rattle buffer bindings");
    let wasm, busy = false;

    function call(name, input, output, argument) {
        if (busy) throw new TypeError("buffer binding is busy");
        if (!names.has(name)) throw new TypeError("unsupported buffer export");
        const source = view(input), target = view(output);
        const size = source.length + target.length;
        if (size > capacity) throw new RangeError("buffers exceed 64 MiB");
        if (overlaps(source, target)) throw new TypeError("overlapping buffers");
        for (const other of active) {
            if (overlaps(source, other.target) || overlaps(target, other.source) || overlaps(target, other.target)) {
                throw new TypeError("conflicting buffer access");
            }
        }
        const access = { source, target };
        active.add(access);
        busy = true;
        try {
            wasm ??= new WebAssembly.Instance(module).exports;
            const fn = wasm[name];
            const args = [start, source.length, start + source.length, target.length];
            if (fn.length === 5) {
                const n = typeof argument === "function" ? argument() : argument;
                if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError("expected a u32");
                args.push(n);
            } else if (argument !== undefined || fn.length !== 4) {
                throw new TypeError("wrong buffer export arity");
            }
            const memory = wasm.memory;
            const extra = start + size - memory.buffer.byteLength;
            if (extra > 0) memory.grow(Math.ceil(extra / 65536));
            const staging = new Uint8Array(memory.buffer, start, size);
            staging.set(source);
            staging.set(target, source.length);
            const length = fn(...args);
            if (!Number.isInteger(length) || length > target.length) throw new RangeError("invalid output length");
            if (length >= 0) target.set(new Uint8Array(memory.buffer, args[2], length));
            return length;
        } catch (error) {
            wasm = undefined;
            throw error;
        } finally {
            busy = false;
            active.delete(access);
        }
    }

    function text(name, value, limit, argument) {
        if (typeof value !== "string" || !value.isWellFormed()) throw new TypeError("invalid Unicode string");
        if (!Number.isInteger(limit) || limit < 0 || limit > capacity - value.length) {
            throw new RangeError("invalid UTF-8 output capacity");
        }
        const input = encoder.encode(value);
        if (input.length + limit > capacity) throw new RangeError("buffers exceed 64 MiB");
        const output = new Uint8Array(limit);
        const length = call(name, input, output, argument);
        if (length < 0) throw new RangeError(`buffer export failed: ${length}`);
        return decoder.decode(output.subarray(0, length));
    }

    return Object.freeze({ call, text });
}
