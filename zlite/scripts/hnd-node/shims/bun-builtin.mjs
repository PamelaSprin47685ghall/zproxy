// Stub for the "bun" builtin module ("YAML" / "$" / Cookie helpers).
// Only loaded by unused providers (perplexity) and config/frontmatter helpers;
// implement minimal YAML so frontmatter/config parsing won't crash if reached.
export const YAML = {
  parse(text) {
    const out = {};
    let current = out;
    for (const rawLine of String(text ?? "").split(/\r?\n/)) {
      const quoteTrim = rawLine.replace(/\t/g, "  ");
      if (!quoteTrim.trim() || quoteTrim.trim().startsWith("#")) continue;
      const indent = quoteTrim.match(/^ */)[0].length;
      const line = quoteTrim.trim();
      if (line.startsWith("- ")) continue;
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      const raw = line.slice(idx + 1).trim();
      if (!raw) {
        if (indent === 0) { out[key] = {}; current = out[key]; }
        continue;
      }
      let value;
      if (raw === "true") value = true;
      else if (raw === "false") value = false;
      else if (raw === "null" || raw === "~") value = null;
      else if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
      else if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) value = raw.slice(1, -1);
      else if (raw.startsWith("[") || raw.startsWith("{")) {
        try { value = JSON.parse(raw.replace(/'/g, '"')); } catch { value = raw; }
      } else value = raw;
      if (indent === 0) out[key] = value;
      else if (current && typeof current === "object") current[key] = value;
    }
    return Object.keys(out).length ? out : null;
  },
  stringify(value, _replacer, space = 2) {
    const indent = typeof space === "number" ? " ".repeat(space) : "";
    const lines = [];
    const walk = (obj, depth) => {
      const pad = indent.repeat(depth);
      if (Array.isArray(obj)) {
        if (!obj.length) return "[]";
        return "\n" + obj.map((item) => `${pad}${indent}- ${typeof item === "object" ? walk(item, depth + 1) : String(item)}`).join("\n");
      }
      if (obj && typeof obj === "object") {
        return "\n" + Object.entries(obj).map(([k, v]) => {
          if (v && typeof v === "object") return `${pad}${indent}${k}:${walk(v, depth + 1)}`;
          return `${pad}${indent}${k}: ${JSON.stringify(v)}`;
        }).join("\n");
      }
      return String(obj);
    };
    lines.push(walk(value, 0));
    return lines.join("\n").replace(/^\n/, "") + "\n";
  },
};

export function $(strings, ...values) {
  const cmd = Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (values[i] ?? ""), "") : String(strings ?? "");
  throw new Error("Bun shell ($) is unavailable under Node runtime: " + cmd.slice(0, 80));
}

export class Cookie {
  constructor(init = {}) { Object.assign(this, init); }
  toString() { return `${this.name ?? ""}=${this.value ?? ""}`; }
}

export class CookieMap {
  constructor(init = []) {
    this._map = new Map();
    if (Array.isArray(init)) for (const c of init) this.set(c.name, c);
  }
  get(name) { return this._map.get(name)?.value; }
  set(name, value) { this._map.set(name, value instanceof Cookie ? value : new Cookie({ name, value })); }
  delete(name) { return this._map.delete(name); }
  has(name) { return this._map.has(name); }
  toSetCookieHeaders() { return [...this._map.values()].map((c) => c.toString()); }
  get size() { return this._map.size; }
  [Symbol.iterator]() { return [...this._map.values()][Symbol.iterator](); }
}

export default { YAML, $, Cookie, CookieMap };
