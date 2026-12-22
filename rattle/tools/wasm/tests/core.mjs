#!/usr/bin/env node
// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [, , driver, repo] = process.argv;
assert.ok(repo, "usage: bazel run //tools/wasm/tests:core -- /absolute/path/to/WebAssembly/spec");
const revision = "c92c47aa986f7e88a1bf355a17aaeeaa401f23ca";
const tree = `${revision}:test/core`;

function run(program, args, cwd) {
    const result = spawnSync(program, args, { cwd, encoding: "utf8", maxBuffer: 16 << 20 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${program}: ${result.signal ?? result.stderr}`);
    return result.stdout;
}

function* commands(source) {
    if (source.startsWith("(func")) {
        yield { text: source, line: 1, type: "module" };
        return;
    }
    let depth = 0;
    let comment = 0;
    let line = 1;
    let start, index;
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === "\n") line++;
        if (source.startsWith("(;", i)) {
            comment++;
            i++;
        } else if (comment) {
            if (source.startsWith(";)", i)) {
                comment--;
                i++;
            }
        } else if (source.startsWith(";;", i)) {
            while (i + 1 < source.length && source[i + 1] !== "\n") i++;
        } else if (ch === '"') {
            while (++i < source.length && source[i] !== '"') {
                if (source[i] === "\\") i++;
            }
        } else if (ch === "(" && depth++ === 0) {
            start = line;
            index = i;
        } else if (ch === ")" && --depth === 0) {
            const text = source.slice(index, i + 1);
            yield { text, line: start, type: text.match(/\b(module|assert_\w+|register|invoke)\b/)[1] };
        }
    }
    assert.equal(comment, 0);
    assert.equal(depth, 0);
}

function groups(source, report) {
    const chunks = [];
    const named = new Map();
    const registered = new Map();
    const shared = new Set();
    let current;
    for (const part of commands(source)) {
        const { text, type } = part;
        if (type === "register") {
            const [, key, name] = text.match(/^\(register\s+"([^"]+)"(?:\s+(\$[^\s()]+))?/);
            registered.set(key, name ? named.get(name) : current);
            continue;
        }
        for (const [, key] of text.matchAll(/\(import\s+"([^"]+)"/g)) {
            if (registered.has(key)) shared.add(registered.get(key));
        }
        if (type === "module") {
            current = [part];
            chunks.push(current);
            const name = text.match(/^\(module\s+(\$[^\s()]+)/)?.[1];
            if (name) named.set(name, current);
        } else if (/^\(assert_\w+\s+\(module\b/.test(text)) {
            chunks.push([part]);
        } else {
            const name = text.match(/\((?:invoke|get)\s+(\$[^\s()]+)/)?.[1];
            const group = name ? named.get(name) : current;
            assert.ok(group, `missing module at line ${part.line}`);
            if (shared.has(group)) report(part, "skipped", "state shared by linked modules");
            else group.push(part);
        }
    }
    return chunks;
}

function word(n) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    return bytes;
}

function encode({ field, args }) {
    const name = Buffer.from(field);
    const parts = [word(name.length), name, word(args.length)];
    for (const { type, value } of args) {
        if (type === "i32") {
            parts.push(word(32), word(Number(value)));
        } else {
            assert.equal(type, "i64");
            const bytes = Buffer.alloc(8);
            bytes.writeBigUInt64LE(BigInt(value));
            parts.push(word(64), bytes);
        }
    }
    return Buffer.concat(parts);
}

function reason(result) {
    if (result.startsWith("unsupported ")) return `outside profile at byte ${result.split(" ")[1]}`;
    if (result === "Results") return "multi-result invocation";
    if (/^(limit |MemoryLimit|Budget|FrameLimit|OperandLimit)/.test(result)) return `host limit: ${result}`;
}

function check(parts, report) {
    function skipGroup(detail) {
        for (const part of parts) {
            if (part.type.startsWith("assert_")) report(part, "skipped", detail);
        }
    }
    const source = parts.map(p => p.text).join("\n")
        .replace(/\\u\{[\da-fA-F]+(?:_[\da-fA-F]+)+\}/g, s => s.replaceAll("_", ""));
    if (parts[0].type === "assert_unlinkable") return skipGroup("linking");
    if (source.startsWith("(assert_malformed") && /\(module quote\b/.test(source)) return skipGroup("text module");
    if (!/\(module binary\b/.test(source) && /\(ref\s/.test(source)) return skipGroup("typed references");
    writeFileSync(join(dir, "test.wast"), source);
    const wabt = spawnSync("wast2json", ["--enable-all", "--no-check", "test.wast", "-o", "test.json"],
        { cwd: dir, encoding: "utf8" });
    if (wabt.error) throw wabt.error;
    if (wabt.status !== 0) {
        assert.equal(wabt.status, 1, wabt.stderr);
        const error = wabt.stderr.split("\n")[0].split("error: ")[1];
        assert.ok(error, wabt.stderr);
        if (error.includes("table elem type must be a reference type")) return skipGroup("tables");
        if (/\(import\b|\(module (?:instance|definition)\b/.test(source)) return skipGroup("linking");
        if (/\(table\b|\(rec\b|\b(?:return_)?call_ref\b|br_on_null|ref\.as_non_null|funcref|externref/.test(source)) {
            return skipGroup("tables or references");
        }
        if (/invalid int "0x1_0000_0000"|alignment must be power-of-two/.test(error)) {
            return skipGroup(`WABT host limit: ${error}`);
        }
        if (source.includes("(@")) return skipGroup(`WABT annotation syntax: ${error}`);
        if (source.includes('$"')) return skipGroup(`WABT quoted identifier: ${error}`);
        assert.fail(wabt.stderr);
    }
    const { commands } = JSON.parse(readFileSync(join(dir, "test.json")));
    assert.equal(commands.length, parts.length);
    for (const [i, command] of commands.entries()) command.line = parts[i].line;
    const [module, ...actions] = commands;
    const { type, filename } = module;
    if (module.module_type === "text") return skipGroup("text module");
    const args = [join(dir, filename)];
    const calls = [];
    if (type === "module" || type === "assert_uninstantiable") {
        let blocked;
        for (const command of actions) {
            const action = command.action;
            if (action.type !== "invoke") {
                report(command, "skipped", `host action: ${action.type}`);
                continue;
            }
            if (action.args.some(arg => !["i32", "i64"].includes(arg.type))) {
                blocked = "non-integer argument";
            }
            if (blocked) report(command, "skipped", blocked);
            else calls.push(command);
        }
        const path = join(dir, "trace");
        writeFileSync(path, Buffer.concat(calls.map(c => encode(c.action))));
        args.push(path);
    }
    const [status, ...results] = run(driver, args).trimEnd().split("\n");
    const skip = reason(status);
    if (type !== "module") {
        assert.equal(actions.length, 0);
        if (skip) return report(module, "skipped", skip);
        const want = type === "assert_uninstantiable" ? module.text : type.slice("assert_".length);
        const got = status.startsWith("DataBounds(") ? "out of bounds memory access" : status.split(" ")[0];
        report(module, got === want ? "passed" : "failed", `expected ${want}, got ${status}`);
        return;
    }
    if (status !== "instance") {
        if (!skip) report(module, "failed", status);
        for (const c of calls) report(c, "skipped", skip ?? `module failed: ${status}`);
        return;
    }
    let blocked;
    for (const c of calls) {
        if (blocked) {
            report(c, "skipped", blocked);
            continue;
        }
        const got = results.shift();
        assert.ok(got, `missing result for line ${c.line}`);
        blocked = reason(got);
        if (blocked) {
            report(c, "skipped", blocked);
            continue;
        }
        let ok;
        let want;
        if (c.type === "assert_return") {
            want = c.expected.map(v => `${v.type} ${v.value}`).join(", ") || "void";
            ok = got === want;
        } else if (c.type === "assert_trap") {
            want = c.text;
            ok = got === want;
        } else {
            assert.equal(c.type, "action");
            want = "successful invocation";
            ok = /^(void|i32 |i64 )/.test(got);
        }
        report(c, ok ? "passed" : "failed", `${c.action.field}: expected ${want}, got ${got}`);
    }
    assert.equal(results.length, 0);
}

const files = run("git", ["ls-tree", "--name-only", tree], repo).split("\n").filter(f => f.endsWith(".wast"));
assert.ok(files.length);
console.log(`WebAssembly/spec ${revision}, wast2json ${run("wast2json", ["--version"]).trim()}`);
const dir = mkdtempSync(join(tmpdir(), "rattle-core-"));
const total = { passed: 0, failed: 0, skipped: 0 };
const passed = {};
try {
    for (const file of files) {
        const counts = { passed: 0, failed: 0, skipped: 0 };
        const source = run("git", ["show", `${tree}/${file}`], repo);
        function report(c, outcome, detail) {
            if (!c.type.startsWith("assert_") && outcome !== "failed") return;
            if (outcome !== "passed") console.log(`${file}:${c.line}: ${c.type} ${outcome}: ${detail}`);
            else passed[c.type] = (passed[c.type] ?? 0) + 1;
            counts[outcome]++;
            total[outcome]++;
        }
        for (const parts of groups(source, report)) check(parts, report);
        console.log(file, counts);
    }
    console.log("Total", total);
    console.log("Passed by assertion", passed);
    if (total.failed) process.exitCode = 1;
    else {
        assert.equal(total.passed + total.skipped, 20113, "assertions in pinned core suite");
        for (const kind of ["assert_return", "assert_trap", "assert_invalid", "assert_malformed"]) {
            assert.ok(passed[kind], `no coverage for ${kind}`);
        }
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}
