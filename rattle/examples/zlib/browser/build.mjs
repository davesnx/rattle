import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { manifest } from "./codec.mjs";

const root = resolve(import.meta.dirname, "../../..");
const output = join(root, "build/zlib");
await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, ".build-"));
try {
    const wasm = join(staging, "zip.wasm");
    const build = spawnSync(process.env.RATTLE ?? "build/rattle", [
        "build", "--unproved", "--target", "wasm-js", "--library-crates", "core", "--crate-name", "encode",
        "--wasm-export", "compress", "--wasm-export", "compress_bound",
        "--wasm-export", "compress_level", "--wasm-export", "decompress", "--wasm-check", "codec",
        "--output", wasm,
        "core=examples/zlib/wasm/core.rt",
        "zip=examples/zlib/zip/src/wasm.rt",
        "checksum=third_party/adler2/checksum/src/wasm.rt,core",
        "bytes=examples/zlib/bytes/src/wasm.rt,core",
        "lean_blocks=third_party/lean-zip/lean_blocks/src/wasm.rt,core",
        "lean_matches=third_party/lean-zip/lean_matches/src/wasm.rt,core,bytes,lean_blocks",
        "lean_optimal=third_party/lean-zip/lean_optimal/src/wasm.rt,core,bytes,lean_blocks",
        "decode=examples/zlib/wasm/decode.rt,core,checksum",
        "encode=examples/zlib/wasm/encode.rt,core,zip,checksum,lean_blocks,lean_matches,lean_optimal",
    ], { cwd: root, stdio: "inherit" });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error("Rattle failed to build zip.wasm");
    await rm(`${wasm}.layouts`, { recursive: true, force: true });

    const files = new Map([["zip.wasm", await readFile(wasm)]]);
    for (const name of ["codec.mjs", "worker.mjs", "index.html", "benchmark.mjs"]) {
        files.set(name, await readFile(new URL(name, import.meta.url)));
    }
    await mkdir(join(staging, "src"));
    files.set("src/lib.rt", await readFile(new URL("../wasm/encode.rt", import.meta.url)));
    files.set("src/decode.rt", await readFile(new URL("../wasm/decode.rt", import.meta.url)));
    const metadata = await manifest(files.get("codec.mjs"), files.get("zip.wasm"));
    files.set("manifest.json", Buffer.from(JSON.stringify(metadata, null, 2) + "\n"));
    for (const [name, bytes] of files) {
        if (name !== "zip.wasm") await writeFile(join(staging, name), bytes);
    }
    const hash = await crypto.subtle.digest("SHA-256", Buffer.concat([...files.values()]));
    const directory = join(output, `v${metadata.abi}-${Buffer.from(hash).toString("hex")}`);
    try {
        await rename(staging, directory);
    } catch (error) {
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
        for (const [name, bytes] of files) {
            if (!bytes.equals(await readFile(join(directory, name))))
                throw new Error(`Existing package differs at ${directory}/${name}`);
        }
    }
    console.log(directory);
} finally {
    await rm(staging, { recursive: true, force: true });
}
