import { TextDecoder } from 'node:util';

export class StrictJsonError extends Error { constructor() { super('JSON_INVALID'); this.name = 'StrictJsonError'; } }

/** Parse bounded UTF-8 JSON while rejecting duplicate member names at every depth. */
export function parseStrictJson(bytes: Buffer): unknown {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new StrictJsonError(); }
  let i = 0;
  const ws = () => { while (i < text.length && /[\u0009\u000a\u000d\u0020]/.test(text[i]!)) i++; };
  const string = (): string => {
    const start = i;
    if (text[i++] !== '"') throw new StrictJsonError();
    while (i < text.length) {
      const c = text[i++]!;
      if (c === '"') {
        try { return JSON.parse(text.slice(start, i)) as string; } catch { throw new StrictJsonError(); }
      }
      if (c === '\\') {
        const esc = text[i++];
        if (esc === 'u') { if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) throw new StrictJsonError(); i += 4; }
        else if (!esc || !'"\\/bfnrt'.includes(esc)) throw new StrictJsonError();
      } else if (c.charCodeAt(0) < 0x20) throw new StrictJsonError();
    }
    throw new StrictJsonError();
  };
  const value = (): unknown => {
    ws(); const c = text[i];
    if (c === '"') return string();
    if (c === '{') {
      i++; ws(); const out: Record<string, unknown> = Object.create(null); const names = new Set<string>();
      if (text[i] === '}') { i++; return out; }
      while (true) {
        ws(); const key = string(); if (names.has(key)) throw new StrictJsonError(); names.add(key);
        ws(); if (text[i++] !== ':') throw new StrictJsonError(); out[key] = value(); ws();
        const sep = text[i++]; if (sep === '}') return out; if (sep !== ',') throw new StrictJsonError();
      }
    }
    if (c === '[') {
      i++; ws(); const out: unknown[] = []; if (text[i] === ']') { i++; return out; }
      while (true) { out.push(value()); ws(); const sep = text[i++]; if (sep === ']') return out; if (sep !== ',') throw new StrictJsonError(); }
    }
    for (const [token, parsed] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(token, i)) { i += token.length; return parsed; }
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (number) { i += number[0].length; return Number(number[0]); }
    throw new StrictJsonError();
  };
  const result = value(); ws(); if (i !== text.length) throw new StrictJsonError(); return result;
}
