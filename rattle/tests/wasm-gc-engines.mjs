// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bindObjects } from "../library/wasm-gc/objects.mjs";

const budgets = { median: 1.25, p95: 1.5, bytes: 1.10, startup: 2, startupSlackMs: 1,
    controlMedian: 10, controlP95: 15 };

function measure(bytes, objects, buffers, bindObjects, bindBuffers, reverse) {
    function check(ok, message) {
        if (!ok) throw new Error(message);
    }
    const now = () => performance.now();
    const tick = now();
    let elapsed = 0;
    while (!elapsed) elapsed = now() - tick;
    const samples = {};
    function instance(name) {
        return new WebAssembly.Instance(new WebAssembly.Module(bytes[name])).exports;
    }
    const startupMs = {};
    const linearBytes = {};
    const exports = {};
    const order = ["linear", "mixed", "tree", "scalar", "objects"];
    if (reverse) order.reverse();
    for (const name of order) {
        const start = now();
        const wasm = exports[name] = instance(name);
        startupMs[name] = now() - start;
        linearBytes[name] = wasm.memory?.buffer.byteLength ?? 0;
    }
    const { tree, scalar, mixed, linear } = exports;
    check(!tree.memory && !exports.objects.memory, "unexpected linear memory");
    check(tree.tree(41) === 44 && scalar.tree(41) === 44, "tree");
    for (const n of [4294967293, 4294967295]) {
        try {
            tree.tree(n);
            throw new Error("missing overflow");
        } catch (e) {
            if (!(e instanceof WebAssembly.RuntimeError)) throw e;
        }
    }
    check(tree.tree(0) === 3, "recovery");
    const module = new WebAssembly.Module(bytes.objects);
    const handles = objects(module).join();
    check(handles === "3,16,42,26,4294967295,4294967285", handles);
    function pair(name, control, managed, count) {
        function batch(fn, size) {
            let sum = 0;
            const start = now();
            for (let i = 0; i < size; i++) sum = (sum + fn(i)) | 0;
            return { ms: now() - start, sum };
        }
        const rows = [];
        for (let i = -3; i < 11; i++) {
            const swapped = Boolean(i % 2) !== reverse;
            const a = swapped ? managed : control, b = swapped ? control : managed;
            const x = batch(a, count), y = batch(b, count);
            check(x.sum === y.sum, `${name} checksum`);
            if (i < 0) {
                if (Math.min(x.ms, y.ms) < 8 && i < -1) count *= 4;
            } else {
                rows.push(swapped ? [y.ms, x.ms] : [x.ms, y.ms]);
            }
        }
        samples[name] = { count, rows };
    }
    const bound = bindObjects(module);
    const handle = bound.create(0);
    const raw = exports.objects;
    let owner = raw.object_create(0);
    pair("tree", i => scalar.tree(i), i => tree.tree(i), 100000);
    pair("objects", i => {
        owner = raw.object_edit(owner, i + 100);
        const result = raw.object_read(owner);
        owner = result[0];
        return result[1];
    }, i => {
        bound.edit(handle, i + 100);
        return bound.read(handle);
    }, 10000);
    check(bound.release(handle) === raw.object_release(owner), "release");
    const start = 16777216;
    const packed = start + bytes.input.length;
    const decoded = packed + bytes.input.length + 128;
    function resident(wasm) {
        const missing = decoded + bytes.input.length - wasm.memory.buffer.byteLength;
        if (missing > 0) wasm.memory.grow(Math.ceil(missing / 65536));
        new Uint8Array(wasm.memory.buffer).set(bytes.input, start);
        const encode = () => wasm.compress_level(start, bytes.input.length, packed, decoded - packed, 6);
        const size = encode();
        const decode = () => wasm.decompress(packed, size, decoded, bytes.input.length);
        check(size > 0 && decode() === bytes.input.length, "resident length");
        const memory = new Uint8Array(wasm.memory.buffer);
        check(bytes.input.every((v, i) => memory[decoded + i] === v), "resident bytes");
        return { encode, decode, packed: memory.slice(packed, packed + size) };
    }
    const a = resident(linear), b = resident(mixed);
    check(a.packed.length === b.packed.length && a.packed.every((v, i) => v === b.packed[i]), "codec mismatch");
    pair("encode", a.encode, b.encode, 8);
    pair("decode", a.decode, b.decode, 32);
    const residentBytes = [linear, mixed].map(w => w.memory.buffer.byteLength);
    const codec = buffers(bytes.mixed);
    check(codec === "utf8,copy-back,conflicts,recovery,zlib,tree", codec);
    return { startupMs, observedTickMs: elapsed, linearBytes, residentBytes, samples, handles, codec, tree: tree.tree(41),
        packedBytes: a.packed.length, copiesPerTimedCall: 0 };
}

async function browser(executable, args, page) {
    const route = `/${randomUUID()}`;
    let child, timer;
    const server = createServer();
    try {
        return await new Promise((resolve, reject) => {
            server.on("error", reject);
            server.on("request", async (req, res) => {
                if (req.url !== route) return res.writeHead(404).end();
                if (req.method === "GET") return res.writeHead(200, { "Content-Type": "text/html" }).end(page);
                try {
                    let body = "";
                    for await (const chunk of req) body += chunk;
                    res.end();
                    resolve(JSON.parse(body));
                } catch (e) { reject(e); }
            });
            server.listen(0, "127.0.0.1", () => {
                const url = `http://127.0.0.1:${server.address().port}${route}`;
                child = spawn(executable, [...args, url], { detached: true, stdio: "ignore" });
                child.on("error", reject);
                child.on("exit", code => reject(new Error(`${executable} exited ${code}`)));
                timer = setTimeout(() => reject(new Error(`${executable} timed out`)), 120000);
            });
        });
    } finally {
        clearTimeout(timer);
        server.close();
        server.closeAllConnections();
        if (child?.pid && child.exitCode === null) process.kill(-child.pid, "SIGTERM");
    }
}

function summarize(result) {
    const ratios = {};
    for (const [name, { rows, count }] of Object.entries(result.samples)) {
        const [control, gc] = [0, 1].map(i => rows.map(row => row[i]).sort((a, b) => a - b));
        assert.equal(rows.length, 11);
        assert(control[5] > 0 && gc[5] > 0);
        const median = gc[5] / control[5], p95 = gc[10] / control[10];
        const codec = name === "encode" || name === "decode";
        ratios[name] = { median, p95, medianNs: [control[5], gc[5]].map(ms => ms * 1e6 / count),
            withinBudget: median <= (codec ? budgets.median : budgets.controlMedian) &&
                p95 <= (codec ? budgets.p95 : budgets.controlP95) };
    }
    return ratios;
}

export async function qualify(t, fixtures, objects, buffers) {
    const cwd = mkdtempSync(join(tmpdir(), "rattle-engines-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const { objectDiagnostic, ...bytes } = fixtures;
    function build(target, source) {
        writeFileSync(join(cwd, "app.rt"), `#![targets("wasm-js")]\n${source}`);
        return spawnSync(resolve(process.env.RATTLE ?? "build/rattle"), ["build", "--unproved",
            "--target", target, "--crate-name", "app", "--library-crates", "core", "--wasm-export",
            "tree", "--output", "out.wasm", `core=${resolve("examples/zlib/wasm/core.rt")}`, "app=app.rt,core"],
        { cwd, encoding: "utf8" });
    }
    const tree = readFileSync("tests/wasm-gc-tree.rt", "utf8");
    const linear = build("wasm-js", tree);
    assert.equal(linear.status, 1);
    assert.match(linear.stderr, /unsupported stack storage/);
    for (const [key, target, source] of [["tree", "wasm-gc", tree],
        ["scalar", "wasm-js", "pub fn tree(n: u32) -> u32 { n + 1 + 2 }"]]) {
        const result = build(target, source);
        assert.equal(result.status, 0, result.stderr);
        bytes[key] = readFileSync(join(cwd, "out.wasm"));
    }
    const input = Buffer.from("Rattle café 東京 🦀 ".repeat(2048)).subarray(0, 32768);
    const report = { budgets, unsupported: { tree: linear.stderr.trim(), objects: objectDiagnostic },
        controls: { tree: "scalar wasm-js n + 1 + 2", objects: "direct object_edit + object_read",
            encode: "resident wasm-js level 6", decode: "resident wasm-js level 6 stream" },
        artifacts: {}, engines: {}, columns: ["controlMs", "managedMs"], gcHeapBytes: "unavailable",
        promotion: "hold: fixture-specific proof and no equivalent linear object or tree baseline" };
    const encoded = {};
    for (const [name, data] of Object.entries({ ...bytes, input })) {
        report.artifacts[name] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
        encoded[name] = data.toString("base64");
    }
    const bindings = readFileSync("library/wasm-gc/buffers.mjs", "base64");
    for (const file of ["objects.mjs", "buffers.mjs"]) {
        const data = readFileSync(`library/wasm-gc/${file}`);
        report.artifacts[file] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    }
    report.codecSizeRatio = bytes.mixed.length / bytes.linear.length;
    report.sizeWithinBudget = report.codecSizeRatio <= budgets.bytes;
    const script = reverse => `
            const {bindBuffers} = await import("data:text/javascript;base64,${bindings}");
            const bytes = Object.fromEntries(Object.entries(${JSON.stringify(encoded)}).map(([k,v]) =>
                [k, Uint8Array.from(atob(v), c => c.charCodeAt(0))]));
            const bindObjects = ${bindObjects};
            const result = (${measure})(bytes, ${objects}, ${buffers}, bindObjects, bindBuffers, ${reverse});`;
    const page = reverse => `<meta charset="utf-8"><script type="module">
        try {
            ${script(reverse)}
            await fetch(location.href, {method:"POST",body:JSON.stringify({...result,ua:navigator.userAgent})});
        } catch (e) {
            await fetch(location.href, {method:"POST",body:JSON.stringify({error:String(e),stack:e.stack})});
        }
    </script>`;
    function node(reverse) {
        const child = spawnSync(process.execPath, ["--input-type=module"], {
            encoding: "utf8", input: `${script(reverse)}\nconsole.log(JSON.stringify(result));`, timeout: 120000,
        });
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr);
        return JSON.parse(child.stdout);
    }
    const save = () => writeFileSync(process.env.WASM_GC_REPORT, JSON.stringify(report, null, 2) + "\n");
    for (const [name, executable] of Object.entries({ node: process.execPath,
        chromium: process.env.CHROMIUM ?? "chromium", firefox: process.env.FIREFOX ?? "firefox",
        webkit: process.env.WEBKIT ?? "MiniBrowser" })) {
        const version = spawnSync(executable, ["--version"], { encoding: "utf8" });
        const engine = report.engines[name] = { version: version.stdout?.trim(), runs: [] };
        try {
            assert.ifError(version.error);
            assert(engine.version && version.status === 0, version.stderr);
            for (let run = 0; run < 2; run++) {
                const profile = join(cwd, name + run);
                mkdirSync(profile);
                const args = { chromium: ["--headless", `--user-data-dir=${profile}`],
                    firefox: ["--headless", "--no-remote", "--profile", profile], webkit: ["--private"] };
                const result = name === "node" ? node(run === 1)
                    : await browser(executable, args[name], page(run === 1));
                if (result.error) throw new Error(`${result.error}\n${result.stack}`);
                result.ratios = summarize(result);
                result.memoryWithinBudget = result.residentBytes[1] <= result.residentBytes[0] &&
                    result.linearBytes.mixed <= result.linearBytes.linear;
                engine.runs.push(result);
                const ratios = Object.entries(result.ratios).map(([name, { median, p95 }]) =>
                    `${name} ${median.toFixed(2)}/${p95.toFixed(2)}`);
                t.diagnostic(`${engine.version} run ${run + 1}, median/p95 ratios: ${ratios.join(", ")}`);
            }
            const startup = name => engine.runs.reduce((sum, r) => sum + r.startupMs[name], 0) / 2;
            engine.startupWithinBudget = startup("mixed") <= budgets.startup * startup("linear") + budgets.startupSlackMs;
        } catch (e) {
            engine.error = String(e);
            t.diagnostic(`${name}: ${engine.error}`);
        }
        save();
    }
    assert(Object.values(report.engines).every(e => e.runs.length === 2), "incomplete engine matrix");
}
