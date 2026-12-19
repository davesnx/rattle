const now = () => performance.now();
const KiB = 1024;

async function hash(bytes) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function read(url) {
    if (url.protocol === "file:") return (await import("node:fs")).readFileSync(url);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`Cannot load ${url}: ${response.status}`);
    return response.arrayBuffer();
}

async function load(directory) {
    const base = new URL(directory, import.meta.url);
    const adapter = new URL("codec.mjs", base);
    const { codec } = await import(adapter);
    const bytes = await read(new URL("zip.wasm", base));
    const module = await WebAssembly.compile(bytes);
    return { adapter, bytes, module, zip: codec(module) };
}

async function transform(bytes, stream) {
    const result = new Blob([bytes]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(result).arrayBuffer());
}

async function check(plain, output, decode) {
    if (!(output instanceof Uint8Array)) throw new Error("Incorrect benchmark output: expected a Uint8Array");
    const decoded = decode ? output : await transform(output, new DecompressionStream("deflate"));
    if (plain.length !== decoded.length || plain.some((byte, i) => byte !== decoded[i]))
        throw new Error("Incorrect benchmark output");
}

export async function first(directory, input, direction, level = 6) {
    if (!(input instanceof Uint8Array) || input.length !== 4 * KiB || !["encode", "decode"].includes(direction))
        throw new Error("Expected a 4 KiB input and encode or decode");
    const decode = direction === "decode";
    const stream = decode && await transform(input, new CompressionStream("deflate"));
    const start = now();
    const { zip, bytes, adapter } = await load(directory);
    const output = decode ? zip.decompress(stream, input.length) : zip.compress(input, level);
    const ms = now() - start;
    const packed = decode ? stream : output;
    await check(input, output, decode);
    return { direction, level: decode ? null : level, ms, moduleBytes: bytes.byteLength,
        packedBytes: packed.length, adapterHash: await hash(await read(adapter)),
        moduleHash: await hash(bytes), inputHash: await hash(input), streamHash: await hash(packed) };
}

function resident(wasm, input, level, capacity) {
    wasm.reset();
    const args = wasm.alloc(32, 8);
    const source = wasm.alloc(input.length, 1);
    const output = wasm.alloc(capacity, 1);
    const view = new DataView(wasm.memory.buffer, args, 32);
    [source, input.length, output, capacity].forEach((n, i) => view.setBigUint64(i * 8, BigInt(n), true));
    new Uint8Array(wasm.memory.buffer, source, input.length).set(input);
    const start = now();
    const length = level === null ? wasm.decode(args, args + 16) : wasm.encode(args, level, args + 16);
    const ms = now() - start;
    if (length < 0 || length > capacity) throw new Error(`Unexpected codec result: ${length}`);
    return { ms, result: new Uint8Array(wasm.memory.buffer, output, length).slice() };
}

function statistic(samples, percentile) {
    const sorted = samples.toSorted((a, b) => a - b);
    if (percentile === 95) return sorted[Math.ceil(0.95 * sorted.length) - 1];
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function compare(pairs, unit, percentile = 50) {
    if (!["MiB/s", "ms", "µs"].includes(unit) || ![50, 95].includes(percentile))
        throw new Error("Expected MiB/s, ms or µs and percentile 50 or 95");
    if (!pairs.length || pairs.some(pair => pair.length !== 2 || pair.some(n => !Number.isFinite(n) || n <= 0)))
        throw new Error("Expected positive paired measurements. Check clock resolution.");
    const values = samples => [0, 1].map(i => statistic(samples.map(pair => pair[i]), percentile));
    const ratio = ([base, candidate]) => unit === "MiB/s" ? candidate / base : base / candidate;
    const [base, candidate] = values(pairs);
    let seed = 1;
    const intervals = Array.from({ length: 2000 }, () => {
        const sample = pairs.map(() => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return pairs[Math.floor(seed / 2 ** 32 * pairs.length)];
        });
        return ratio(values(sample));
    }).sort((a, b) => a - b);
    const low = intervals[49], high = intervals[1949];
    const decision = low > 1.05 ? "gain" : high < 0.95 ? "loss" : low < 0.95 ? "rerun" : "within tolerance";
    return { unit, percentile, base, candidate, ratio: ratio([base, candidate]), low, high, decision };
}

export async function warm(baseline, candidate, input, level = 6) {
    const rounds = 10, warmup = 3, size = 64 * KiB;
    if (!(input instanceof Uint8Array) || input.length < (rounds + warmup) * size)
        throw new Error("Supply at least 832 KiB of input as a Uint8Array");
    const builds = [], instances = [], rows = [], samples = [];
    for (const directory of [baseline, candidate]) {
        const { bytes, module, zip, adapter } = await load(directory);
        instances.push({ zip, wasm: new WebAssembly.Instance(module).exports });
        builds.push({ adapter: adapter.href, adapterHash: await hash(await read(adapter)),
            moduleBytes: bytes.byteLength, moduleHash: await hash(bytes) });
    }
    for (const length of [size, 4 * KiB, 32 * KiB]) {
        const throughput = length === size;
        const unit = throughput ? "MiB/s" : "µs";
        const measurements = new Map();
        for (let round = -warmup; round < rounds; round++) {
            const offset = (round + warmup) * size;
            const plain = input.subarray(offset, offset + length);
            const stream = await transform(plain, new CompressionStream("deflate"));
            for (const direction of ["encode", "decode"]) {
                const decode = direction === "decode";
                for (const path of throughput ? ["js", "resident"] : ["js"]) {
                    const pair = [], packedBytes = [];
                    for (const index of round % 2 ? [1, 0] : [0, 1]) {
                        const { zip, wasm } = instances[index];
                        let result, ms;
                        if (path === "resident") {
                            const capacity = decode ? length : Number(wasm.compress_bound(BigInt(length)));
                            ({ result, ms } = resident(wasm, decode ? stream : plain, decode ? null : level, capacity));
                        } else {
                            const start = now();
                            result = decode ? zip.decompress(stream, length) : zip.compress(plain, level);
                            ms = now() - start;
                        }
                        const packed = decode ? stream : result;
                        await check(plain, result, decode);
                        pair[index] = ms;
                        packedBytes[index] = packed.length;
                    }
                    if (round < 0) continue;
                    samples.push({ round, direction, path, length, ms: pair, packedBytes });
                    const key = `${direction}:${path}`;
                    if (!measurements.has(key)) measurements.set(key, []);
                    measurements.get(key).push(pair.map(ms => throughput ? length * 1000 / (ms * KiB ** 2) : ms * 1000));
                }
            }
        }
        for (const [key, pairs] of measurements) {
            const [direction, path] = key.split(":");
            for (const percentile of throughput ? [50] : [50, 95])
                rows.push({ direction, path, length, level: direction === "encode" ? level : null,
                    ...compare(pairs, unit, percentile) });
        }
    }
    return { builds, level, inputHash: await hash(input.subarray(0, (rounds + warmup) * size)), rows, samples };
}
