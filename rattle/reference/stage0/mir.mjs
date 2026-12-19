import { readFileSync, readdirSync } from "node:fs";

function parse(file) {
    const tokens = readFileSync(file, "utf8").replace(/ \{s = [^{}]*\}/gu, "")
        .match(/"(?:[^"\\]|\\.)*"|[(){};,=∷]|[^\s(){};,=∷]+/gu);
    let i = 0;
    function take(token) {
        if (tokens[i] !== token) throw Error(`${file}: expected ${token} at ${tokens.slice(i, i + 8).join(" ")}`);
        i++;
    }
    function atom() {
        const token = tokens[i++];
        if (token === "(") {
            const first = expression();
            const parts = [first];
            while (tokens[i] === ",") {
                i++;
                parts.push(expression());
            }
            take(")");
            return parts.length === 1 ? first : parts;
        }
        if (token === "record") {
            take("{");
            const result = {};
            while (tokens[i] !== "}") {
                const name = tokens[i++];
                take("=");
                result[name] = expression();
                if (tokens[i] === ";") i++;
            }
            i++;
            return result;
        }
        if (token === "[]") return [];
        if (token == null) throw Error(`${file}: incomplete term`);
        return token.replace(/^(?:M|RattleReference\.Encoding\.BuiltIn)\./, "");
    }
    function application() {
        const first = atom();
        const args = [];
        while (tokens[i] && !["∷", ")", ",", ";", "}"].includes(tokens[i])) args.push(atom());
        return args.length ? [first, ...args] : first;
    }
    function expression() {
        const first = application();
        if (tokens[i] !== "∷") return first;
        const elements = [first];
        while (tokens[i] === "∷") {
            i++;
            elements.push(application());
        }
        if (elements.pop().length !== 0) throw Error(`${file}: invalid list`);
        return elements;
    }
    const result = expression();
    if (i !== tokens.length) throw Error(`${file}: unexpected ${tokens[i]}`);
    return result;
}

export function program() {
    const paths = new Map(parse("Paths").map(([id, codes]) => [id, String.fromCodePoint(...codes)]));
    const definitions = new Map();
    function add(list) {
        for (const [kind, id, body] of list) {
            if (kind === "of_static") definitions.set(`${kind}:${id.id}`, id);
            else definitions.set(`${kind}:${id}`, body);
        }
    }
    add(parse("Builtins"));
    for (const file of readdirSync(".").filter(f => /^Mir\d+$/.test(f))) add(parse(file).definitions);
    function name(id) {
        if (paths.has(id)) return paths.get(id);
        if (BigInt(id) >= 2n ** 32n) return `${name(String((BigInt(id) >> 32n) - 1n))}#${id}`;
        return id;
    }
    function lookup(kind, id) {
        const value = definitions.get(`of_${kind}:${id}`);
        if (!value) throw Error(`missing ${kind} for ${name(id)} (${id})`);
        return value;
    }
    function resolve(path) {
        const found = [...paths].filter(([, p]) => p === path);
        if (found.length !== 1) throw Error(`expected one item for ${path}, found ${found.length}`);
        return found[0][0];
    }
    return { name, lookup, resolve };
}

export const align = (n, a) => Math.ceil(n / a) * a;
export const tag = term => typeof term === "string" ? term : term[0];

const terms = list => `(${[...list].map(t => `${term(t)} ∷ `).join("")}[])`;

function term({ kind, id, args }) {
    switch (kind) {
        case "scalar":
            if (/^[iu]\d+$/.test(id)) return `C.scalar (M.int M.${id})`;
            if (id.startsWith("f")) return `C.scalar (M.float binary${id.slice(1)})`;
            return `C.scalar M.${id}`;
        case "array": case "simd": return `C.${kind}_of (${term(args[0])}) ${id}`;
        case "maybe_uninit": return `C.maybe_uninit_of (${term(args[0])})`;
        case "const": return `C.a_const ${id}`;
        case "named": case "impl":
            return `C.${kind === "named" ? "instance" : "witness"}_of ${id} (C.to_args ${terms(args)})`;
        default: throw Error(`unsupported layout argument ${kind}`);
    }
}

export function types({ lookup }) {
    const cache = new Map();
    function intern(kind, id, args = []) {
        const key = `${kind}:${id}:${args.map(a => a.index).join(",")}`;
        if (!cache.has(key)) cache.set(key, { kind, id, args, index: cache.size });
        return cache.get(key);
    }
    function concrete(env, ty) {
        switch (tag(ty)) {
            case "generic": return env[ty[1]];
            case "int": return intern("scalar", ty[1]);
            case "float": return intern("scalar", ty[1] === "binary32" ? "f32" : "f64");
            case "usize": return intern("scalar", "u64");
            case "isize": return intern("scalar", "i64");
            case "unit": case "bool": case "raw_pointer": case "non_null": return intern("scalar", ty);
            case "named": return intern("named", ty[1]);
            case "array": case "simd": return intern(ty[0], ty[2], [concrete(env, ty[1])]);
            case "maybe_uninit": return intern("maybe_uninit", "", [concrete(env, ty[1])]);
            default: throw Error(`unsupported type ${JSON.stringify(ty)}`);
        }
    }
    function witness(w) {
        if (w.kind !== "impl") throw Error(`expected witness, got ${w.kind}`);
        if (!w.table) {
            const impl = lookup("impl", w.id);
            w.table = { ...impl, env: instantiate(impl.generics, w.args) };
        }
        return w.table;
    }
    function instantiate(generics, args) {
        if (+generics.parameter_count !== args.length) throw Error(`expected ${generics.parameter_count} arguments, got ${args.length}`);
        const env = [...args];
        const at = i => env[i];
        for (const [op, a, b] of generics.terms) {
            switch (op) {
                case "type_term": env.push(concrete(env, a)); break;
                case "impl_term": env.push(intern("impl", a, b.map(at))); break;
                case "named_term": env.push(intern("named", a, b.map(at))); break;
                case "const_term": env.push(intern("const", a)); break;
                case "array_term": case "simd_term":
                    env.push(intern(op.split("_")[0], env[b].id, [env[a]]));
                    break;
                case "apply_term": env.push(intern("impl", env[a].id, env[a].args.concat(b.map(at)))); break;
                case "part_term": {
                    const table = witness(env[a]);
                    env.push(table.env[table.parts[b]]);
                    break;
                }
                default: throw Error(`unsupported generic term ${op}`);
            }
        }
        return env;
    }
    const named = new Map();
    function request(t) {
        if (t.kind === "array" || t.kind === "maybe_uninit" || t.kind === "simd") request(t.args[0]);
        if (t.kind !== "named" || named.has(t)) return;
        const def = lookup("type", t.id);
        const env = instantiate(def.generics, t.args);
        const variants = def.variants.map(fields => fields.map(ty => concrete(env, ty)));
        named.set(t, variants);
        for (const fields of variants) for (const field of fields) request(field);
    }
    function query() {
        return `wasm_layouts Whole ${terms(named.keys())}`;
    }
    function readLayouts() {
        const layouts = parse("Layouts");
        if (layouts.length !== named.size) throw Error("wrong number of Wasm layouts");
        let i = 0;
        for (const t of named.keys()) {
            const shape = layouts[i++];
            if (shape[0] !== "some") throw Error(`no layout for ${term(t)}`);
            t.shape = shape[1];
        }
    }
    function layout(t) {
        if (t.layout) return t.layout;
        const l = compute(t);
        if (!Number.isSafeInteger(l.size) || l.size > 0x7fffffff || l.align > 64) throw Error(`unsupported layout for ${t.id}`);
        t.layout = l;
        return l;
    }
    function compute(t) {
        if (t.kind === "scalar") {
            const size = { unit: 0, bool: 1, non_null: 8, raw_pointer: 8 }[t.id] ?? Number(t.id.slice(1)) / 8;
            if (size > 8) throw Error(`unsupported scalar ${t.id}`);
            return { size, align: size || 1, signed: t.id.startsWith("i"), float: t.id.startsWith("f"), scalar: true, wide: size === 8 };
        }
        if (t.kind === "array" || t.kind === "simd") {
            const element = layout(t.args[0]);
            const size = element.size * +t.id;
            return { size, align: t.kind === "simd" ? Math.min(64, size) : element.align, element, count: +t.id };
        }
        if (t.kind === "maybe_uninit") {
            const { size, align } = layout(t.args[0]);
            return { size, align };
        }
        const { extent, offsets, tag, tags, untagged } = t.shape;
        const variants = named.get(t).map((fields, v) => fields.map((ty, i) =>
            ({ offset: +offsets[v][i], type: layout(ty) })));
        const discr = layout(intern("scalar", +tag.size ? `u${8 * tag.size}` : "unit"));
        const option = x => x === "none" ? undefined : x[1];
        return { size: +extent.size, align: +extent.align, variants, discr, start: +tag.start,
            tags: tags.map(option), untagged: option(untagged) };
    }
    return { instantiate, witness, query, readLayouts, request: (env, ty) => request(concrete(env, ty)),
        type: (env, ty) => layout(concrete(env, ty)) };
}

export function field(type, variant, index) {
    if (type.element) return { type: type.element, offset: type.element.size * +index };
    return type.variants[variant][index];
}
