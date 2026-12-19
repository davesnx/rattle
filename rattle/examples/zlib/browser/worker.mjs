import { codec } from "./codec.mjs";

async function load() {
    const response = await fetch("./zip.wasm");
    if (!response.ok) throw new Error("Build zip.wasm before starting the demo.");
    return codec(await WebAssembly.compile(await response.arrayBuffer()));
}

let zip;

function check(actual, input) {
    if (actual.length !== input.length || actual.some((byte, i) => byte !== input[i]))
        throw new Error("The decoded bytes differ from the input.");
}

async function convert(data, transform) {
    const stream = new Blob([data]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

self.onmessage = async ({ data: { input, level } }) => {
    try {
        zip ??= await load();
        const start = performance.now();
        const packed = zip.compress(input, level);
        const split = performance.now();
        const restored = zip.decompress(packed, input.length);
        const end = performance.now();
        check(restored, input);
        const interop = typeof CompressionStream === "function" && typeof DecompressionStream === "function";
        if (interop) {
            check(await convert(packed, new DecompressionStream("deflate")), input);
            const external = await convert(input, new CompressionStream("deflate"));
            check(zip.decompress(external, input.length), input);
        }
        self.postMessage({ packed, encode: split - start, decode: end - split, interop }, [packed.buffer]);
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
