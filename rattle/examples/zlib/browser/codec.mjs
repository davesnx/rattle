export function codec(module) {
    if (WebAssembly.Module.imports(module).length)
        throw new TypeError("Incompatible zip.wasm: unexpected imports");
    if (typeof BigInt !== "function" || typeof DataView.prototype.setBigUint64 !== "function")
        throw new TypeError("The stage-0 codec requires BigInt and DataView.setBigUint64");

    function instantiate() {
        const wasm = new WebAssembly.Instance(module).exports;
        const functions = { alloc: 2, reset: 0, compress_bound: 1, encode: 3, decode: 2 };
        if (!(wasm.memory instanceof WebAssembly.Memory) || !(wasm.memory.buffer instanceof ArrayBuffer)
            || Object.entries(functions).some(([name, arity]) =>
                typeof wasm[name] !== "function" || wasm[name].length !== arity)
            || wasm.compress_bound(0n) !== 11n || wasm.compress_bound(65535n) !== 65551n)
            throw new TypeError("Incompatible stage-0 zip.wasm exports");
        return wasm;
    }
    const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
    let instance = instantiate(), busy = false;

    function invoke(wasm, input, size, level, capacity) {
        if (level !== null) {
            const bound = wasm.compress_bound(BigInt(size));
            if (bound !== BigInt(6 + size + 5 * (Math.floor(size / 65535) + 1)))
                throw new Error("Invalid compression bound");
            if (capacity != null && capacity < bound) return -1;
            capacity = Number(bound);
        }

        const args = wasm.alloc(32, 8);
        const source = wasm.alloc(size, 1);
        const output = wasm.alloc(capacity, 1);
        const buffer = wasm.memory.buffer;
        if (![args, source, output].every(Number.isSafeInteger) || args <= 0 || args % 8 !== 0
            || source < args + 32 || output < source + size || output > buffer.byteLength - capacity)
            throw new Error("Invalid allocation in zip.wasm");
        const view = new DataView(buffer, args, 32);
        [source, size, output, capacity].forEach((n, i) => view.setBigUint64(i * 8, BigInt(n), true));
        new Uint8Array(buffer, source, size).set(input);
        const length = level === null ? wasm.decode(args, args + 16) : wasm.encode(args, level, args + 16);
        if (!Number.isInteger(length) || length < (level === null ? -2 : -1) || length > capacity)
            throw new Error("Invalid output length");
        return length < 0 ? length : new Uint8Array(wasm.memory.buffer, output, length).slice();
    }

    function run(input, level, capacity) {
        if (busy) throw new Error("Codec already in use");
        if (Reflect.get(typedArray, Symbol.toStringTag, input) !== "Uint8Array"
            || !(Reflect.get(typedArray, "buffer", input) instanceof ArrayBuffer))
            throw new TypeError("Expected an unshared Uint8Array");
        const size = Reflect.get(typedArray, "length", input);
        const maxInputMiB = level === null ? 32 : 16;
        if (size > maxInputMiB * 1024 * 1024) throw new RangeError(`Input exceeds ${maxInputMiB} MiB`);
        if (capacity != null && (!Number.isInteger(capacity) || capacity < 0 || capacity > 32 * 1024 * 1024))
            throw new RangeError("Output capacity must be between 0 and 32 MiB");

        let result;
        busy = true;
        try {
            const wasm = instance ??= instantiate();
            result = invoke(wasm, input, size, level, capacity);
            wasm.reset();
        } catch (error) {
            instance = undefined;
            throw error;
        } finally {
            busy = false;
        }
        if (result === -1) throw new RangeError("Output buffer too small");
        if (result === -2) throw new Error("Invalid zlib stream");
        return result;
    }

    return {
        compress(input, level = 6, capacity) {
            if (!Number.isInteger(level) || level < 0 || level > 10) throw new RangeError("Expected a level from 0 to 10");
            return run(input, level, capacity);
        },
        decompress(input, capacity) {
            if (capacity == null) throw new TypeError("Specify a decompression limit");
            return run(input, null, capacity);
        },
    };
}
