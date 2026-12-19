const unsupported = Symbol("unsupported");
const index = Symbol("index");
const pointer = Symbol("pointer");
const length = Symbol("length");

export function isByteLoad(entry) {
    const { def, type, result } = entry;
    if (def.parameters.length !== 2 || def.parameters[1] !== "usize" ||
        def.result[0] !== "int" || !["u16", "u32", "u64"].includes(def.result[1])) return false;
    const slice = type(def.parameters[0]);
    if (slice.size !== 16 || slice.variants?.length !== 1) return false;
    const [base, len] = slice.variants[0];
    if (slice.variants[0].length !== 2 || base.offset !== 0 || base.type !== type("non_null") ||
        len.offset !== 8 || len.type !== type("usize")) return false;

    let budget = 2048, bound = 0;
    function advance(value, by, kind) {
        if (value === kind && by.kind === index) return { kind, offset: by.offset };
        if (value.kind === kind && Number.isInteger(by) && value.offset + by <= result.size)
            return { kind, offset: value.offset + by };
        throw unsupported;
    }
    function run({ def, type, calls }, locals, depth) {
        if (depth > 12) throw unsupported;
        const slots = new Map();
        function read([op, id, n]) {
            if (op === "copy" && locals[id] !== undefined) return locals[id];
            if (op === "constant" && (id === "usize" || id[1] === "i32") && /^\d+$/.test(n) && +n <= 64)
                return +n;
            throw unsupported;
        }
        function slot([op, ptr, ty]) {
            if (op !== "deref" || ptr[0] !== "copy") throw unsupported;
            const cell = slots.get(ptr[1]);
            if (!cell || cell.type !== type(ty)) throw unsupported;
            return cell;
        }
        function load([op, a, b, c]) {
            if (op === "field_of" && b === "0") {
                const tuple = load(a);
                if (Array.isArray(tuple) && tuple[c] !== undefined) return tuple[c];
            }
            if (op === "deref") {
                if (a[0] === "copy" && slots.has(a[1])) return slot([op, a, b]).value;
                const ptr = read(a);
                if (ptr.kind === pointer && type(b) === type(["int", "u8"]) && ptr.offset < bound)
                    return { start: ptr.offset, size: 1, shift: 0 };
            }
            throw unsupported;
        }
        function expression([op, a, b, c, d]) {
            if (op === "operand") return read(a);
            if (op === "load") return load(a);
            if (op === "size_of") return type(a).size;
            if (op === "construct" && b === "0" && type(a).variants?.length === 1) return c.map(read);
            if (op === "intrinsic" && a === "addr") return read(b[0]);
            if (op === "intrinsic" && a === "with_addr") return read(b[1]);
            if (op === "address_of") {
                const p = a[0] === "further" ? a[1] : a;
                if (p[0] !== "deref" || type(p[2]) !== type(["int", "u8"])) throw unsupported;
                return advance(read(p[1]), a[0] === "further" ? read(a[2]) : 0, pointer);
            }
            if (op === "cast" && a[0] === "int" && b[0] === "int" && a[1].startsWith("u") &&
                b[1].startsWith("u") && type(b).size >= type(a).size) return read(c);
            if (op === "binary") {
                const x = read(c), y = read(d);
                if (b === "usize" && a[1] === "strict") {
                    if (a[0] === "mul" && y === 1) return x;
                    if (a[0] === "add") return advance(x, y, x.kind === index ? index : pointer);
                    if (a[0] === "sub") {
                        const remaining = advance(x, y, length);
                        bound = Math.max(bound, remaining.offset);
                        return remaining;
                    }
                }
                if (a[0] === "shl" && a[1] === "strict" && x.shift === 0 && Number.isInteger(y) &&
                    y + x.size * 8 <= type(b).size * 8) return { ...x, shift: y };
                if (a === "bit_or" && x.shift === 0 && y.shift === x.size * 8 && y.start === x.start + x.size)
                    return { start: x.start, size: x.size + y.size, shift: 0 };
            }
            throw unsupported;
        }
        function sequence(body) {
            for (; body !== "skip"; body = body[2]) {
                if (--budget < 0) throw unsupported;
                const [op, a, b, c] = body[1];
                if (op === "assign") locals[a] = expression(b);
                else if (op === "store") slot(a).value = read(b);
                else if (op === "call" && calls.get(b)?.def) locals[a] = run(calls.get(b), c.map(read), depth + 1);
                else if (op === "return") return { value: read(a) };
                else if (op === "exit") return { exit: +a };
                else if (op === "block") {
                    const end = sequence(a);
                    if (end && end.exit !== 0) return end.exit === undefined ? end : { exit: end.exit - 1 };
                } else if (op === "with_storage") {
                    if (slots.has(a) || locals[a] !== undefined) throw unsupported;
                    slots.set(a, { type: type(b) });
                    const end = sequence(c);
                    slots.delete(a);
                    if (end) return end;
                } else throw unsupported;
                if ((op === "assign" || op === "call") && (slots.has(a) || locals[a] === undefined)) throw unsupported;
            }
        }
        const value = sequence(def.body)?.value;
        if (value === undefined) throw unsupported;
        return value;
    }
    try {
        const value = run(entry, [[pointer, length], { kind: index, offset: 0 }], 0);
        return value.start === 0 && value.size === result.size && value.shift === 0 && bound === result.size;
    } catch (error) {
        if (error !== unsupported) throw error;
        return false;
    }
}
