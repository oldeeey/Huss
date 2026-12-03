// A reader for Valve's KV3 text format (what Source 2 Viewer writes for decompiled particles, materials and models):
// { key = value ... }, [ a, b, ], "strings", numbers, true/false, null, and typed values like resource:"path".
'use strict';

function parseKv3(text) {
  let i = text.indexOf('{');
  if (text.startsWith('<!--')) i = text.indexOf('{', text.indexOf('-->'));
  const n = text.length;
  const ws = () => {
    for (;;) {
      while (i < n && /\s/.test(text[i])) i++;
      if (text.startsWith('//', i)) { while (i < n && text[i] !== '\n') i++; continue; }
      if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i); i = e < 0 ? n : e + 2; continue; }
      break;
    }
  };
  const str = () => {
    if (text.startsWith('"""', i)) { const e = text.indexOf('"""', i + 3); if (e < 0) throw new Error('KV3: unterminated string'); const s = text.slice(i + 3, e); i = e + 3; return s; }
    i++;
    let s = '';
    while (i < n && text[i] !== '"') { if (text[i] === '\\') { s += text[i + 1]; i += 2; } else s += text[i++]; }
    i++;
    return s;
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const o = {};
      for (;;) {
        ws();
        if (i >= n) throw new Error('KV3: the file ends inside { }');
        if (text[i] === '}') { i++; return o; }
        const at = i;
        let key;
        if (text[i] === '"') key = str();
        else { const s = i; while (i < n && /[A-Za-z0-9_.]/.test(text[i])) i++; key = text.slice(s, i); }
        ws();
        if (text[i] === '=') i++;
        o[key] = value();
        ws();
        if (text[i] === ',') i++;
        if (i === at) throw new Error('KV3: cannot read ' + JSON.stringify(text.slice(i, i + 20)));
      }
    }
    if (c === '[') {
      i++;
      const a = [];
      for (;;) {
        ws();
        if (i >= n) throw new Error('KV3: the file ends inside [ ]');
        if (text[i] === ']') { i++; return a; }
        const at = i;
        a.push(value());
        ws();
        if (text[i] === ',') i++;
        if (i === at) throw new Error('KV3: cannot read ' + JSON.stringify(text.slice(i, i + 20)));
      }
    }
    if (c === '"') return str();
    // a bare word: a number, true/false/null, or a typed value (resource:"...", soundevent:"...")
    const s = i;
    while (i < n && /[A-Za-z0-9_.+\-:]/.test(text[i])) i++;
    const word = text.slice(s, i);
    if (word.endsWith(':') && text[i] === '"') return str();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    const num = Number(word);
    return Number.isNaN(num) ? word : num;
  };
  return value();
}

module.exports = { parseKv3 };
