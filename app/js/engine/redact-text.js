// MuPDF 1.28's redaction filter can count a removed glyph as already emitted
// when it follows a surviving glyph in the same string. Give the filter each
// code separately so it emits the surviving text at its true text matrix.
const white = /[\x00\t\n\f\r ]/;
const token = /[\x00\t\n\f\r ]+|%[^\r\n]*|\/[^\x00\t\n\f\r ()<>\[\]{}/%]*|<<|>>|[\[\]<(]|[^\x00\t\n\f\r ()<>\[\]{}/%]+/y;
const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const name = value => value?.slice(1).replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

export const MASK_CONTENT = 'PalgongPdfMask';

function readString(source, start) {
  let depth = 1, bytes = '', end = start + 1;
  while (end < source.length) {
    let ch = source[end++];
    if (ch === '\\') {
      ch = source[end++];
      if (ch == null) return null;
      if (ch === '\r' && source[end] === '\n') end++;
      if (ch === '\r' || ch === '\n') continue;
      if (/[0-7]/.test(ch)) {
        const tail = /^[0-7]{0,2}/.exec(source.slice(end, end + 2))[0];
        bytes += String.fromCharCode(parseInt(ch + tail, 8) & 255);
        end += tail.length;
      } else bytes += escapes[ch] ?? ch;
      continue;
    }
    if (ch === '(') depth++;
    if (ch === ')' && !--depth) return { bytes, end };
    if (ch === '\r') {
      if (source[end] === '\n') end++;
      ch = '\n';
    }
    bytes += ch;
  }
  return null;
}

function sourceOf(streams) {
  const parts = [];
  for (const stream of streams) {
    if (!stream.isStream()) return null;
    const buffer = stream.readStream();
    try {
      const bytes = buffer.asUint8Array();
      for (let i = 0; i < bytes.length; i += 16384)
        parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
      parts.push('\n');
    } finally { buffer.destroy(); }
  }
  return parts.join('');
}

function codeSize(font) {
  const type = font.get('Subtype').asName();
  if (['Type1', 'MMType1', 'TrueType', 'Type3'].includes(type)) return 1;
  if (type === 'Type0' && font.get('Encoding').asName() === 'Identity-H') return 2;
  return 0;
}

function textOps(items, size) {
  let out = '';
  for (const { bytes, word } of items) {
    if (bytes == null) {
      if (!number.test(word)) return null;
      out += '[' + word + '] TJ\n';
      continue;
    }
    if (!size || bytes.length % size) return null;
    for (let i = 0; i < bytes.length; i += size) {
      let code = '';
      for (let j = 0; j < size; j++) code += bytes.charCodeAt(i + j).toString(16).padStart(2, '0');
      out += '<' + code + '> Tj\n';
    }
  }
  return out;
}

function splitText(source, resources, form) {
  const edits = [], stack = [], containers = [];
  let operands = [], font = 0, offset = 0;
  const lexer = new RegExp(token);
  while (offset < source.length) {
    lexer.lastIndex = offset;
    const match = lexer.exec(source);
    if (!match) return null;
    const start = offset, word = match[0];
    offset = lexer.lastIndex;
    if (white.test(word[0]) || word[0] === '%') continue;
    if (word === '(' || word === '<') {
      let string;
      if (word === '(') string = readString(source, start);
      else {
        const last = source.indexOf('>', offset);
        if (last < 0) return null;
        let hex = source.slice(offset, last).replace(/[\x00\t\n\f\r ]/g, '');
        if (!/^[\da-f]*$/i.test(hex)) return null;
        if (hex.length % 2) hex += '0';
        string = { bytes: hex.replace(/../g, pair => String.fromCharCode(parseInt(pair, 16))), end: last + 1 };
      }
      if (!string) return null;
      offset = string.end;
      operands.push({ start, bytes: string.bytes });
      continue;
    }
    if (word === '[' || word === '<<') {
      containers.push({ operands, start, word });
      operands = [];
      continue;
    }
    if (word === ']' || word === '>>') {
      const parent = containers.pop();
      if (parent?.word !== (word === ']' ? '[' : '<<')) return null;
      const items = operands;
      operands = parent.operands;
      operands.push({ start: parent.start, items });
      continue;
    }
    if (containers.length || word[0] === '/' || number.test(word) || ['true', 'false', 'null'].includes(word)) {
      operands.push({ word, start });
      continue;
    }
    if (word === 'BI') return null;
    if (word === 'q') stack.push(font);
    if (word === 'Q') font = stack.pop() ?? 0;
    if (word === 'Tf') font = codeSize(resources.get('Font', name(operands[0]?.word) || ''));
    if (word === 'gs') {
      const entry = resources.get('ExtGState', name(operands[0]?.word) || '', 'Font');
      if (entry.isArray()) font = codeSize(entry.get(0));
    }
    if (word === 'Do' && !form(name(operands[0]?.word))) return null;
    if (['Tj', 'TJ', "'", '"'].includes(word)) {
      const last = operands.at(-1);
      if (word === '"' && (operands.length !== 3 || !number.test(operands[0]?.word) || !number.test(operands[1]?.word))) return null;
      if (word === "'" && operands.length !== 1) return null;
      const items = word === 'TJ' ? last?.items : last?.bytes == null ? null : [last];
      const ops = items && textOps(items, font);
      if (ops == null) return null;
      let prefix = '';
      if (word === '"') prefix = operands[0].word + ' Tw ' + operands[1].word + ' Tc ';
      if (word === "'" || word === '"') prefix += 'T*\n';
      edits.push({ start: operands[0].start, end: offset, ops: prefix + ops });
    }
    operands = [];
  }
  if (containers.length) return null;
  const parts = [];
  let start = 0;
  for (const edit of edits) {
    parts.push(source.slice(start, edit.start), edit.ops);
    start = edit.end;
  }
  parts.push(source.slice(start));
  return { source: parts.join(''), changed: edits.length > 0 };
}

function copyDict(doc, dict, omit = []) {
  const copy = doc.newDictionary();
  if (dict.isDictionary()) dict.forEach((value, key) => { if (!omit.includes(key)) copy.put(key, value); });
  return copy;
}

function splitStream(doc, streams, resources, active) {
  const source = sourceOf(streams);
  if (source == null) return null;
  let copies = null;
  const handled = new Set();
  const split = splitText(source, resources, key => {
    const object = resources.get('XObject', key || '');
    if (object.get('Subtype').asName() !== 'Form' || handled.has(key)) return true;
    const ref = object.asIndirect();
    if (active.has(ref) || active.size >= 32) return false;
    active.add(ref);
    const own = object.get('Resources');
    const next = splitStream(doc, [object], own.isNull() ? resources : own, active);
    active.delete(ref);
    if (!next) return false;
    if (next.changed || next.resources) {
      const dict = copyDict(doc, object, ['Length', 'Filter', 'DecodeParms']);
      if (next.resources) dict.put('Resources', next.resources);
      const clone = doc.addStream(next.bytes, dict);
      (copies ??= copyDict(doc, resources.get('XObject'))).put(key, clone);
    }
    handled.add(key);
    return true;
  });
  if (!split) return null;
  const updated = copies ? copyDict(doc, resources) : null;
  if (updated) updated.put('XObject', copies);
  return { changed: split.changed, resources: updated, bytes: Uint8Array.from(split.source, ch => ch.charCodeAt(0)) };
}

export function positionRedactedText(doc, page) {
  const obj = page.getObject();
  const contents = obj.get('Contents');
  if (contents.isNull()) return true;
  const streams = [];
  if (contents.isArray()) contents.forEach(stream => streams.push(stream));
  else streams.push(contents);
  const split = splitStream(doc, streams, obj.getInheritable('Resources'), new Set());
  if (!split) return false;
  if (split.changed) obj.put('Contents', doc.addStream(split.bytes, doc.newDictionary()));
  if (split.resources) obj.put('Resources', split.resources);
  return true;
}
