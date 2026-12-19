import { writeFileSync } from "node:fs";
import { align, field, program, tag, types } from "./mir.mjs";
import { isByteLoad } from "./loads.mjs";

const i32 = 0x7f, i64 = 0x7e, empty = 0x40;
const valueType = t => t.wide ? i64 : i32;
const bytes = parts => parts.flat(Infinity);

function leb(n, signed = false) {
    let x = BigInt(n);
    if (!signed && x < 0n) throw Error(`negative unsigned integer ${x}`);
    const out = [];
    while (true) {
        const byte = Number(x & 127n);
        x >>= 7n;
        if (x === (signed && (byte & 64) ? -1n : 0n)) return [...out, byte];
        out.push(byte | 128);
    }
}

const word = (n, wide = false) => [wide ? 0x42 : 0x41, leb(BigInt.asIntN(wide ? 64 : 32, BigInt(n)), true)];
const get = i => [0x20, leb(i)];
const set = i => [0x21, leb(i)];
const plus = (ptr, n) => n ? [ptr, word(n), 0x6a] : ptr;
const copy = (dst, src, count) => [dst, src, count, 0xfc, 10, 0, 0];
const fill = (dst, byte, count) => [dst, byte, count, 0xfc, 11, 0];
const trapIf = test => [test, 4, empty, 0, 11];
const invoke = (index, args) => [args, 0x10, leb(index)];
const vector = list => [leb(list.length), list];
const text = name => vector([...new TextEncoder().encode(name)]);
const sized = body => vector(bytes(body));
const section = (id, body) => [id, sized(body)];
const page = 65536, stack = 256 * page, limit = 512 * 1024 * 1024;

function moduleBuilder() {
    const signatures = [], functions = [], exports = [], data = [];
    const ids = new Map();
    let next = stack;
    function signature(args, result) {
        const key = `${args.join(",")}:${result}`;
        if (!ids.has(key)) {
            ids.set(key, signatures.length);
            signatures.push([0x60, vector(args), vector(result ? [result] : [])]);
        }
        return ids.get(key);
    }
    function declare(name, args, result) {
        const fn = { name, index: functions.length, type: signature(args, result), locals: [] };
        functions.push(fn);
        return fn;
    }
    function expose(name, fn) {
        exports.push([text(name), 0, leb(fn.index)]);
    }
    function reserve(layout) {
        const address = align(next, layout.align);
        next = address + Math.max(1, layout.size);
        if (next > limit) throw Error("static data exceeds memory limit");
        const buffer = Array(layout.size).fill(0);
        if (buffer.length) data.push([0, word(address), 11, vector(buffer)]);
        return { address, buffer };
    }
    const alloc = declare("alloc", [i32, i32], i32);
    alloc.locals = [i32, i32];
    alloc.body = [
        trapIf([get(0), word(limit), 0x4b]),
        trapIf([get(1), word(1), 0x6b, word(limit - 1), 0x4b]),
        trapIf([get(1), get(1), word(1), 0x6b, 0x71]),
        0x23, 1, get(1), 0x6a, word(1), 0x6b, word(0), get(1), 0x6b, 0x71, set(2),
        get(2), get(0), 0x6a, set(3),
        trapIf([get(3), word(limit), 0x4b]),
        get(3), word(page - 1), 0x6a, word(16), 0x76, set(0),
        get(0), 0x3f, 0, 0x4b, 4, empty,
        trapIf([get(0), 0x3f, 0, 0x6b, 0x40, 0, word(-1), 0x46]), 11,
        get(3), 0x24, 1, get(2),
    ];
    expose("alloc", alloc);
    const reset = declare("reset", [], null);
    expose("reset", reset);
    function finish() {
        reset.body = [word(next), 0x24, 1];
        const global = n => [i32, 1, word(n), 11];
        const names = functions.map(f => [leb(f.index), text(f.name)]);
        const bodies = functions.map(f => {
            const groups = [];
            for (let i = 0; i < f.locals.length;) {
                const start = i, type = f.locals[i++];
                while (i < f.locals.length && f.locals[i] === type) i++;
                groups.push([leb(i - start), type]);
            }
            return sized([vector(groups), f.body, 11]);
        });
        return Uint8Array.from(bytes([
            0, 97, 115, 109, 1, 0, 0, 0,
            section(1, vector(signatures)),
            section(3, vector(functions.map(f => leb(f.type)))),
            section(5, [1, 1, leb(Math.ceil(next / page)), leb(limit / page)]),
            section(6, vector([global(stack), global(next)])),
            section(7, vector([...exports, [text("memory"), 2, 0]])),
            section(10, vector(bodies)),
            section(11, vector(data)),
            section(0, [text("name"), 1, sized(vector(names))]),
        ]));
    }
    return { declare, expose, reserve, finish, alloc };
}

function narrow(t, x) {
    if (t.size >= 4) return x;
    if (t.signed) return [x, t.size === 1 ? 0xc0 : 0xc1];
    return [x, word((1 << (8 * t.size)) - 1), 0x71];
}

function cast(from, to, x) {
    if (from.wide && !to.wide) x = [x, 0xa7];
    if (!from.wide && to.wide) x = [x, from.signed ? 0xac : 0xad];
    return narrow(to, x);
}

function convert(from, to, x) {
    if (from.float) throw Error("unsupported conversion from float");
    if (!to.float) return cast(from, to, x);
    const op = (to.wide ? 0xb7 : 0xb2) + (from.wide ? 2 : 0) + (from.signed ? 0 : 1);
    return [x, op, to.wide ? 0xbd : 0xbc];
}

function load(t, ptr) {
    if (!t.scalar) return ptr;
    if (!t.size) return word(0);
    const op = { 1: t.signed ? 0x2c : 0x2d, 2: t.signed ? 0x2e : 0x2f, 4: 0x28, 8: 0x29 };
    return [ptr, op[t.size], 0, 0];
}

function store(t, ptr, value) {
    if (!t.size) return [];
    if (!t.scalar) {
        if (t.size <= 32 && t.size % 8 === 0) {
            const reads = [], writes = [];
            for (let offset = 0; offset < t.size; offset += 8) {
                reads.push(ptr, value, 0x29, 0, offset);
                writes.unshift(0x37, 0, offset);
            }
            return [reads, writes];
        }
        return copy(ptr, value, word(t.size));
    }
    const op = { 1: 0x3a, 2: 0x3b, 4: 0x36, 8: 0x37 };
    return [ptr, value, op[t.size], 0, 0];
}

function binary(op, t, a, b, rhs) {
    const name = tag(op), signed = t.signed, wide = t.wide;
    if (t.float) throw Error(`unsupported float binary ${name}`);
    const comparison = { eq: 0x46, ne: 0x47, lt: 0x48, gt: 0x4a, le: 0x4c, ge: 0x4e }[name];
    if (comparison) return [a, b, comparison + (wide ? 11 : 0) + (comparison >= 0x48 && !signed ? 1 : 0)];
    const cmp = op => binary(op, t, a, b, t);
    if (name === "three_way") return [cmp("gt"), cmp("lt"), 0x6b];
    if (name === "min" || name === "max") return [a, b, cmp(name === "min" ? "lt" : "gt"), 0x1b];
    const code = {
        add: 0x6a, sub: 0x6b, mul: 0x6c, div: signed ? 0x6d : 0x6e, rem: signed ? 0x6f : 0x70,
        bit_and: 0x71, bit_or: 0x72, bit_xor: 0x73, shl: 0x74, shr: signed ? 0x75 : 0x76,
        rotate_left: 0x77, rotate_right: 0x78,
    }[name];
    if (!code) throw Error(`unsupported binary ${name}`);
    if (code >= 0x74) {
        b = cast(rhs, { wide, size: wide ? 8 : 4 }, b);
        if (t.size < 4) {
            b = [b, word(t.size * 8 - 1), 0x71];
            if (code >= 0x77) {
                const x = [a, word((1 << (t.size * 8)) - 1), 0x71];
                return narrow(t, [x, b, code === 0x77 ? 0x74 : 0x76,
                    x, word(8 * t.size), b, 0x6b, code === 0x77 ? 0x76 : 0x74, 0x72]);
            }
        }
    }
    const result = narrow(t, [a, b, code + (wide ? 18 : 0)]);
    if (name === "div" && signed && t.size >= 4 && op[1] === "wrapping")
        return [binary("eq", t, b, word(-1, wide)), 4, valueType(t), unary("neg", t, a), 5, result, 11];
    if (op[1] !== "saturating") return result;
    if (!signed && ["sub", "add", "mul"].includes(name)) {
        const overflow = unsignedOverflow(name, t, a, b, result);
        return [narrow(t, word(name === "sub" ? 0 : -1, wide)), result, overflow, 0x1b];
    }
    throw Error(`unsupported saturating ${name}`);
}

function unsignedOverflow(name, t, a, b, low) {
    if (name === "sub") return binary("lt", t, a, b, t);
    if (name === "add") return binary("lt", t, low, a, t);
    return [b, t.wide ? 0x50 : 0x45, 4, i32, word(0), 5,
        binary("ne", t, binary("div", t, low, b, t), a, t), 11];
}

function unary(op, t, x, bool) {
    if (t.float) throw Error(`unsupported float unary ${tag(op)}`);
    const w = t.wide, n = t.size * 8;
    const lit = n => word(n, w);
    const bits = n < 32 ? [x, word(2 ** n - 1), 0x71] : x;
    switch (tag(op)) {
        case "neg": return narrow(t, [lit(0), x, w ? 0x7d : 0x6b]);
        case "not": return bool ? [x, 0x45] : narrow(t, [x, lit(-1), w ? 0x85 : 0x73]);
        case "count_ones": return [bits, w ? 0x7b : 0x69];
        case "leading_zeros": return n < 32 ? [bits, 0x67, word(32 - n), 0x6b] : [x, w ? 0x79 : 0x67];
        case "trailing_zeros": return n < 32 ? [x, word(1 << n), 0x72, 0x68] : [x, w ? 0x7a : 0x68];
        case "swap_bytes": case "reverse_bits": {
            const step = tag(op) === "swap_bytes" ? 8 : 1;
            const out = [lit(0)];
            for (let i = 0; i < n; i += step) {
                out.push(x, lit(i), w ? 0x88 : 0x76, lit(2 ** step - 1), w ? 0x83 : 0x71,
                    lit(n - i - step), w ? 0x86 : 0x74, w ? 0x84 : 0x72);
            }
            return narrow(t, out);
        }
        default: throw Error(`unsupported unary ${tag(op)}`);
    }
}

function compile(mir, roots, query) {
    const wasm = moduleBuilder(), system = types(mir);
    const statics = new Map(), functions = new Map();
    function known(env, [kind, i]) {
        if (kind !== "known") throw Error(`unsupported runtime witness ${kind}`);
        return env[i];
    }
    function resolve(env, ref) {
        const argument = arg => known(env, arg);
        let id, args;
        if (ref[0] === "function") {
            id = ref[1];
            args = ref[2].map(argument);
        } else if (ref[0] === "method") {
            const impl = system.witness(argument(ref[1]));
            if (impl.trait !== ref[2]) throw Error("trait mismatch");
            const [method, indices] = impl.methods[ref[3]];
            id = method;
            args = [...indices.map(j => impl.env[j]), ...ref[4].map(argument)];
        } else throw Error(`unsupported call ${ref[0]}`);
        const name = mir.name(id);
        if (["global::deallocate", "global::allocate", "global::allocate_zeroed", "global::reallocate",
            "heap::alloc::kept::has"].includes(name)) return name;
        return specialize(id, args);
    }
    function visit(node, env, calls) {
        if (!Array.isArray(node)) return;
        const [kind, a, b] = node;
        switch (kind) {
            case "call": calls.set(b, resolve(env, b)); break;
            case "with_storage": case "deref": system.request(env, b); break;
            case "size_of": case "align_of": case "constant": system.request(env, a); break;
            case "static_constant": case "static_pointer": case "thread_local_pointer": {
                const storage = kind === "thread_local_pointer" ? "thread_local" : "static";
                const key = `${storage}:${a}`;
                if (statics.has(key)) return;
                const def = mir.lookup(storage, a);
                const terms = system.instantiate({ parameter_count: 0, terms: def.terms }, []);
                statics.set(key, { def, terms });
                system.request(terms, def.type);
                visit(def.initial, terms);
                return;
            }
        }
        for (const child of node) visit(child, env, calls);
    }
    function constant(buffer, at, t, env, [kind, a, b, c]) {
        if (!t.size) return;
        function put(size, value) {
            for (let i = 0; i < size; i++) {
                buffer[at + i] = Number(value & 255n);
                value >>= 8n;
            }
        }
        if (kind === "scalar_constant") put(t.size, BigInt(b));
        else if (kind === "static_constant") put(8, BigInt(address(a)) + BigInt(b));
        else if (kind === "aggregate_constant") {
            for (let i = 0; c !== "no_constants"; c = c[2], i++) {
                const f = field(t, b, i);
                constant(buffer, at + f.offset, f.type, env, c[1]);
            }
            if (t.tags?.[b] !== undefined) {
                at += t.start;
                put(t.discr.size, BigInt(t.tags[b]));
            }
        } else if (kind === "repeat_constant") {
            for (let i = 0; i < +b; i++) constant(buffer, at + i * t.element.size, t.element, env, c);
        } else throw Error(`unsupported static initializer ${kind}`);
    }
    function address(id, kind = "static") {
        const entry = statics.get(`${kind}:${id}`);
        if (entry.address === undefined) {
            const { def, terms } = entry;
            const t = system.type(terms, def.type);
            const region = wasm.reserve(t);
            entry.address = region.address;
            if (kind === "static") constant(region.buffer, 0, t, terms, def.initial);
        }
        return entry.address;
    }
    function specialize(id, args) {
        const key = `${id}:${args.map(a => a.index).join(",")}`;
        if (functions.has(key)) return functions.get(key);
        const def = mir.lookup("code", id);
        const env = system.instantiate(def.generics, args);
        const type = ty => system.type(env, ty);
        const entry = { def, env, type, name: mir.name(id), calls: new Map() };
        functions.set(key, entry);
        return entry;
    }
    const exports = roots.map(root => specialize(mir.resolve(root), []));
    for (const { def, env, calls } of functions.values()) {
        for (const ty of [def.result, ...def.parameters, ...def.variables]) system.request(env, ty);
        visit(def.body, env, calls);
    }
    if (query) return system.query();
    system.readLayouts();
    for (const entry of functions.values()) {
        const { def, name, type } = entry;
        const result = entry.result = type(def.result);
        const params = def.parameters.map(p => valueType(type(p)));
        if (!result.scalar) params.push(i32);
        entry.fn = wasm.declare(name, params, result.scalar ? valueType(result) : null);
    }
    exports.forEach((entry, i) => wasm.expose(roots[i].split("::").at(-1), entry.fn));
    for (const entry of functions.values()) {
        try {
            if (isByteLoad(entry)) entry.fn.body = byteLoad(entry.result);
            else emit(entry, { wasm, address, known });
        } catch (e) {
            throw Error(`in ${entry.fn.name}: ${e.message}`, { cause: e });
        }
    }
    return wasm.finish();
}

function byteLoad(result) {
    const ptr = load({ scalar: true, size: 8 }, get(0));
    const len = load({ scalar: true, size: 8 }, plus(get(0), 8));
    const at = get(1);
    return [
        trapIf([ptr, word(limit, true), 0x56]),
        trapIf([at, word(limit, true), ptr, 0x7d, 0x56]),
        trapIf([at, len, 0x56]),
        trapIf([len, at, 0x7d, word(result.size, true), 0x54]),
        load(result, [ptr, at, 0x7c, 0xa7]),
    ];
}

function scalarStorage(body, type) {
    const slots = new Map(), excluded = new Set();
    function visit(node) {
        if (!Array.isArray(node)) return;
        const [kind, a, b] = node;
        if (kind === "copy") excluded.add(a);
        if (kind === "assign" || kind === "call" || kind === "bulk") excluded.add(a);
        if (kind === "with_storage") {
            const t = type(b);
            if (slots.has(a) || !t.scalar) excluded.add(a);
            slots.set(a, t);
        }
        if ((kind === "load" || kind === "store") && a[0] === "deref" && a[1][0] === "copy") {
            const id = a[1][1];
            if (slots.get(id) !== type(a[2])) excluded.add(id);
            visit(b);
            return;
        }
        for (const child of node) visit(child);
    }
    visit(body);
    for (const id of excluded) slots.delete(id);
    return slots;
}

function emit({ def, env, type, result, fn, calls }, { wasm, address, known }) {
    const params = def.parameters.length;
    const locals = [...def.parameters, ...def.variables].map(type);
    const returnsInMemory = !result.scalar;
    const local = i => +i + (returnsInMemory && i >= params ? 1 : 0);
    fn.locals = locals.slice(params).map(valueType);
    const slots = scalarStorage(def.body, type);
    for (const [id, t] of slots) fn.locals[id - params] = valueType(t);
    const promoted = p => p[0] === "deref" && p[1][0] === "copy" && slots.has(p[1][1]);
    let frame;
    function scratch() {
        const index = params + Number(returnsInMemory) + fn.locals.length;
        fn.locals.push(i32);
        return index;
    }
    let frameSize = 0;
    function reserve(t) {
        frame ??= scratch();
        const offset = align(frameSize, t.align);
        frameSize = offset + t.size;
        return plus(get(frame), offset);
    }
    const initialize = [];
    for (const [i, t] of locals.entries()) {
        if (t.scalar) continue;
        const ptr = reserve(t);
        if (i < params) initialize.push(store(t, ptr, get(i)));
        initialize.push(ptr, set(local(i)));
    }
    const dest = i => get(local(i));
    const save = (i, value) => locals[i].scalar ? [value, set(local(i))] : store(locals[i], dest(i), value);
    const of = op => op[0] === "copy" ? locals[op[1]] : type(op[1]);
    function read(op) {
        if (op[0] === "copy") return dest(op[1]);
        if (op[0] !== "constant") throw Error(`unsupported operand ${op[0]}`);
        const t = of(op);
        if (!t.scalar) {
            if (op[2] !== "0") throw Error("nonzero aggregate literal");
            return reserve(t);
        }
        return narrow(t, word(op[2], t.wide));
    }
    const as32 = op => of(op).wide ? [read(op), 0xa7] : read(op);
    function place([kind, a, b, c]) {
        if (kind === "deref") return { ptr: as32(a), t: type(b) };
        const base = place(a);
        switch (kind) {
            case "unaligned": return base;
            case "field_of": {
                const f = field(base.t, b, c);
                return { ptr: plus(base.ptr, f.offset), t: f.type };
            }
            case "further": case "element_of": {
                const t = kind === "further" ? base.t : base.t.element;
                return { ptr: [base.ptr, as32(b), word(t.size), 0x6c, 0x6a], t };
            }
            default: throw Error(`unsupported place ${kind}`);
        }
    }
    function member(t, ptr, variant, i, value) {
        const f = field(t, variant, i);
        const at = plus(ptr, f.offset);
        return value === undefined ? load(f.type, at) : store(f.type, at, value);
    }
    function writeTag(t, ptr, variant) {
        const n = t.tags?.[variant];
        return n === undefined ? [] : store(t.discr, plus(ptr, t.start), word(n, t.discr.wide));
    }
    function variant(t, ptr) {
        const bits = load(t.discr, plus(ptr, t.start));
        if (!t.discr.wide && t.tags.every((n, i) => n === String(i))) return bits;
        let index = t.untagged === undefined ? [0] : word(t.untagged);
        for (const [i, n] of t.tags.entries()) {
            if (n === undefined) continue;
            index = [bits, word(n, t.discr.wide), t.discr.wide ? 0x51 : 0x46, 4, i32, word(i), 5, index, 11];
        }
        return index;
    }
    function intrinsic(i, op, args) {
        const [a, b, c] = args, t = locals[i];
        switch (tag(op)) {
            case "system_call":
                if (fn.name === "core::panicking::report" && op[1] === '"report"') return 0;
                break;
            case "spin_loop": case "prefetch": return [];
            case "black_box": case "addr": case "with_exposed_provenance": case "expose_provenance":
                return save(i, read(a));
            case "with_addr": return save(i, read(b));
            case "offset": case "distance":
                return save(i, [read(a), read(b), op === "offset" ? 0x7c : 0x7d]);
            case "select": return save(i, [read(b), read(c), read(a), 0x1b]);
            case "transmute": {
                const from = of(a);
                if (from.size !== t.size) throw Error(`transmute size mismatch ${from.size} -> ${t.size}`);
                if (!t.scalar) return store(from, dest(i), read(a));
                return save(i, from.scalar ? narrow(t, read(a)) : load(t, read(a)));
            }
            case "repeat": {
                if (!t.size) return [];
                if (t.element.size === 1 && t.element.scalar) return fill(dest(i), read(a), word(t.size));
                const parts = [store(t.element, dest(i), read(a))];
                for (let n = t.element.size; n < t.size; n *= 2)
                    parts.push(copy(plus(dest(i), n), dest(i), word(Math.min(n, t.size - n))));
                return parts;
            }
            case "wide": {
                const x = of(a), y = of(b);
                const name = op[1].replace(/^overflowing_/, "");
                if (x.signed || !["add", "sub", "mul"].includes(name)) break;
                const low = binary(name, x, read(a), read(b), y);
                const overflow = unsignedOverflow(name, x, read(a), read(b), low);
                return [member(t, dest(i), 0, 0, low), member(t, dest(i), 0, 1, overflow)];
            }
        }
        throw Error(`unsupported intrinsic ${JSON.stringify(op)}`);
    }
    function assign(i, [kind, a, b, c, d]) {
        const t = locals[i];
        const put = x => save(i, x);
        switch (kind) {
            case "operand": return put(read(a));
            case "binary": return put(binary(a, type(b), read(c), read(d), of(d)));
            case "unary": return put(unary(a, type(b), read(c), b === "bool"));
            case "rounding_cast": return put(convert(type(b), t, read(d)));
            case "cast": case "truncating_cast":
                return put(convert(type(a), type(b), read(c)));
            case "bit_cast":
                return put(cast(type(a), type(b), read(c)));
            case "construct": return [
                c.map((op, j) => member(t, dest(i), b, j, read(op))),
                writeTag(t, dest(i), b),
            ];
            case "extract": return put(member(of(a), read(a), b, c));
            case "variant_of": return put(variant(of(a), read(a)));
            case "load": return put(promoted(a) ? dest(a[1][1]) : load(t, place(a).ptr));
            case "address_of": return put([place(a).ptr, 0xad]);
            case "variant_at": {
                const p = place(a);
                return put(variant(p.t, p.ptr));
            }
            case "size_of": return put(word(type(a).size, true));
            case "align_of": return put(word(type(a).align, true));
            case "const_value": return put(word(env[a].id, t.wide));
            case "static_pointer": return put(word(address(a), true));
            case "thread_local_pointer": return put(word(address(a, "thread_local"), true));
            case "intrinsic": return intrinsic(i, a, b);
            case "is_same": return put(word(known(env, a) === known(env, b) ? 1 : 0));
            default: throw Error(`unsupported rvalue ${kind}`);
        }
    }
    function call(i, ref, args) {
        const callee = calls.get(ref);
        if (callee === "global::deallocate") return [];
        if (callee === "heap::alloc::kept::has") return save(i, word(0));
        if (typeof callee === "string") {
            const size = args.at(-2), alignment = args.at(-1);
            const p = scratch();
            const t = locals[i], prefix = [];
            if (callee === "global::allocate_zeroed") prefix.push(fill(get(p), word(0), as32(size)));
            if (callee === "global::reallocate")
                prefix.push(copy(get(p), as32(args[0]), binary("min", type(["int", "u32"]), as32(args[1]), as32(size))));
            return [
                trapIf([read(size), word(limit, true), 0x56]),
                invoke(wasm.alloc.index, [as32(size), as32(alignment)]), set(p), prefix,
                member(t, dest(i), 0, 0, [get(p), 0xad]), writeTag(t, dest(i), 0),
            ];
        }
        const inputs = args.map(read);
        if (!callee.result.scalar) inputs.push(dest(i));
        const invocation = invoke(callee.fn.index, inputs);
        return callee.result.scalar ? save(i, invocation) : invocation;
    }
    function bulk(i, kind, [a, b, len]) {
        if (kind === "fill_bytes") return fill(as32(a), as32(b), as32(len));
        if (kind === "copy_bytes" || kind === "copy_nonoverlapping") return copy(as32(a), as32(b), as32(len));
        if (kind !== "compare_bytes") throw Error(`unsupported bulk operation ${kind}`);
        const j = scratch();
        const byte = op => [as32(op), get(j), 0x6a, 0x2d, 0, 0];
        return [save(i, word(0)), word(0), set(j), 2, empty, 3, empty,
            get(j), as32(len), 0x4f, 0x0d, 1,
            save(i, binary("three_way", type(["int", "u8"]), byte(a), byte(b))), dest(i), 0x0d, 1,
            plus(get(j), 1), set(j), 0x0c, 0, 11, 11];
    }
    const labels = [];
    function branch(body, depth, loop) {
        labels.push(depth);
        const code = sequence(body, depth + 1);
        labels.pop();
        return [loop ? 3 : 2, empty, code, loop ? [0x0c, 0] : [], 11];
    }
    function arms(op, arm, depth) {
        if (arm[0] === "otherwise") return sequence(arm[1], depth);
        const tests = arm[1].map((key, j) => {
            const t = of(op);
            return [read(op), narrow(t, word(key, t.wide)), t.wide ? 0x51 : 0x46, j ? 0x72 : []];
        });
        return [tests, 4, empty, sequence(arm[2], depth + 1), 5, arms(op, arm[3], depth + 1), 11];
    }
    function statement(stmt, depth) {
        const [, a, b, c] = stmt;
        switch (tag(stmt)) {
            case "assign": return assign(a, b);
            case "with_storage": return slots.has(a) ? sequence(c, depth) :
                [reserve(type(b)), 0xad, set(local(a)), sequence(c, depth)];
            case "store": {
                if (promoted(a)) return [read(b), set(local(a[1][1]))];
                const { ptr, t } = place(a);
                return store(t, ptr, read(b));
            }
            case "call": return call(a, b, c);
            case "bulk": return bulk(a, b, c);
            case "cond": return [read(a), 4, empty, sequence(b, depth + 1), 5, sequence(c, depth + 1), 11];
            case "switch": return arms(a, b, depth);
            case "block": case "loop": return branch(a, depth, stmt[0] === "loop");
            case "exit": return [0x0c, leb(depth - 1 - labels.at(-1 - +a))];
            case "label": return [];
            case "return": return [returnsInMemory ? store(result, get(params), read(a)) : read(a), 0x0c, leb(depth)];
            case "abort": case "unreachable": return 0;
            default: throw Error(`unsupported statement ${tag(stmt)}`);
        }
    }
    function sequence(body, depth) {
        const code = [];
        while (body !== "skip") {
            if (body[0] !== "seq") throw Error(`unsupported body ${body[0]}`);
            code.push(statement(body[1], depth));
            body = body[2];
        }
        return code;
    }
    const code = sequence(def.body, 0);
    frameSize = align(frameSize, 64);
    if (frame === undefined) {
        fn.body = [2, returnsInMemory ? empty : valueType(result), code, 0, 11];
        return;
    }
    if (frameSize >= stack) throw Error(`frame too large: ${frameSize}`);
    fn.body = [
        trapIf([0x23, 0, word(frameSize + 64), 0x49]),
        0x23, 0, word(frameSize), 0x6b, set(frame), get(frame), 0x24, 0, initialize,
        2, returnsInMemory ? empty : valueType(result), code, 0, 11,
        plus(get(frame), frameSize), 0x24, 0,
    ];
}

const [, , output, ...roots] = process.argv;
if (output === "--layouts") console.log(compile(program(), roots, true));
else {
    const binaryModule = compile(program(), roots, false);
    new WebAssembly.Module(binaryModule);
    writeFileSync(output, binaryModule);
    console.log(`Wrote ${binaryModule.length} bytes to ${output}`);
}
