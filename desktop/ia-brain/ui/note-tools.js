/*
 * IA Brain V1 — Note tools: properties editor and note composer.
 *
 * Copyright (c) IA Brain V1 authors. Released under the same terms as IA Brain V1.
 * The YAML front-matter reader below is original code written for this file. It is NOT a
 * general YAML parser: it understands the subset Obsidian's property editor writes
 * (top-level `key: scalar`, flow lists `[a, b]`, block lists `- a`, quoted/plain scalars,
 * comments) and reports everything else as read-only. It never evaluates or constructs
 * objects from input, so it cannot execute tags, anchors or prototype keys.
 *
 * Browser API
 *   window.BrainNoteTools.open(currentNotePath, mode, options?, selectedText?) -> Promise<boolean>
 *       mode: "properties" | "compose"
 *       options (all optional):
 *         selectionStart, selectionEnd  offsets of selectedText in the editor value (LF text)
 *         action   "extract-selection" | "extract-heading" | "merge"   initial composer action
 *         heading  heading text to preselect for "extract-heading"
 *         target   note path to preselect for "merge"
 *       selectedText: the editor's selected text (LF or CRLF). When options is a string and
 *         selectedText is omitted, the string is used as the selection.
 *   window.BrainNoteTools.close()       -> Promise<boolean>  (asks before discarding edits)
 *   window.BrainNoteTools.beforeClose() -> Promise<boolean>  (true when closed or not open)
 *   window.BrainNoteTools.isOpen() / isDirty()
 *   window.BrainNoteTools.core          pure functions (also module.exports in Node)
 *
 * Host bridge (window.brain.call): read {path}; create {path,content};
 *   save {path,content,revision}; trash {path,revision}; list {}.
 * After a successful change the overlay closes and window.brainOpenNote(path) reloads the editor.
 */
(function (global) {
  "use strict";

  /* ====================================================================
   * Text helpers
   * ================================================================== */
  function splitLines(text) {
    var out = [], i = 0;
    while (i < text.length) {
      var n = text.indexOf("\n", i);
      if (n === -1) { out.push({ text: text.slice(i), eol: "" }); break; }
      var cr = n > i && text[n - 1] === "\r";
      out.push({ text: text.slice(i, cr ? n - 1 : n), eol: cr ? "\r\n" : "\n" });
      i = n + 1;
    }
    return out;
  }
  function joinLines(lines) {
    var s = "";
    for (var i = 0; i < lines.length; i++) s += lines[i].text + lines[i].eol;
    return s;
  }
  function detectEol(text) {
    var n = text.indexOf("\n");
    return n > 0 && text[n - 1] === "\r" ? "\r\n" : "\n";
  }
  function toEol(text, eol) {
    var lf = String(text).replace(/\r\n/g, "\n");
    return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
  }
  function trimEndWs(s) { return s.replace(/[ \t]+$/, ""); }
  function lower(s) { return String(s).toLowerCase(); }

  /* ====================================================================
   * Scalars
   * ================================================================== */
  var RE_NUMBER = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
  var RE_NUMBER_SPECIAL = /^(?:0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
  var RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
  var RE_DATETIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[ ]?[-+]\d{2}(?::?\d{2})?)?$/;
  var TYPES = ["text", "number", "boolean", "date", "datetime", "list", "null"];

  function inferPlain(text) {
    if (text === "" || text === "~" || /^(?:null|Null|NULL)$/.test(text)) return { type: "null", value: null };
    if (/^(?:true|True|TRUE)$/.test(text)) return { type: "boolean", value: true };
    if (/^(?:false|False|FALSE)$/.test(text)) return { type: "boolean", value: false };
    if (RE_NUMBER.test(text) || RE_NUMBER_SPECIAL.test(text)) return { type: "number", value: text };
    if (RE_DATE.test(text)) return { type: "date", value: text };
    if (RE_DATETIME.test(text)) return { type: "datetime", value: text };
    return { type: "text", value: text };
  }
  function scalarEqual(a, b) { return !!a && !!b && a.type === b.type && a.value === b.value; }
  function valueEqual(a, b) {
    if (!a || !b || a.type !== b.type) return false;
    if (a.type !== "list") return a.value === b.value;
    if (a.items.length !== b.items.length) return false;
    for (var i = 0; i < a.items.length; i++) if (!scalarEqual(a.items[i], b.items[i])) return false;
    return true;
  }
  function scalarText(s) {
    if (!s || s.value === null) return "";
    return s.type === "boolean" ? (s.value ? "true" : "false") : String(s.value);
  }

  // Double-quoted scalar starting at s[i] === '"'. Returns {value, end} or null.
  function readDouble(s, i) {
    var out = "", j = i + 1;
    var simple = { "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b",
      " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
    while (j < s.length) {
      var c = s[j];
      if (c === '"') return { value: out, end: j + 1 };
      if (c === "\\") {
        var e = s[j + 1];
        if (e === undefined) return null;
        if (Object.prototype.hasOwnProperty.call(simple, e)) { out += simple[e]; j += 2; continue; }
        var len = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
        if (!len) return null;
        var hex = s.slice(j + 2, j + 2 + len);
        if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return null;
        var cp = parseInt(hex, 16);
        if (cp > 0x10ffff) return null;
        out += String.fromCodePoint(cp);
        j += 2 + len;
        continue;
      }
      out += c;
      j++;
    }
    return null;
  }
  function readSingle(s, i) {
    var out = "", j = i + 1;
    while (j < s.length) {
      if (s[j] === "'") {
        if (s[j + 1] === "'") { out += "'"; j += 2; continue; }
        return { value: out, end: j + 1 };
      }
      out += s[j++];
    }
    return null;
  }
  // Remainder after a value: optional whitespace, optional "# comment" preceded by whitespace.
  function trailing(rest) {
    if (/^[ \t]*$/.test(rest)) return { ok: true, comment: "" };
    var m = /^([ \t]+#.*)$/.exec(rest);
    return m ? { ok: true, comment: m[1] } : { ok: false };
  }
  var PLAIN_START_BAD = /^[&*!|>%@`{]/;

  // Parse the inline part after "key:" (or after "- ").
  // Returns {ok:true, kind:"empty"|"scalar"|"flow", ...} or {ok:false, reason}.
  function parseInline(after, allowFlow) {
    var lead = /^[ \t]*/.exec(after)[0];
    var s = after.slice(lead.length);
    if (s === "" || s[0] === "#") {
      if (s !== "" && lead === "" && after !== "") return { ok: false, reason: "Comment needs a space before #." };
      return { ok: true, kind: "empty", comment: after };
    }
    if (s[0] === '"' || s[0] === "'") {
      var q = s[0] === '"' ? readDouble(s, 0) : readSingle(s, 0);
      if (!q) return { ok: false, reason: "Unterminated or multi-line quoted value." };
      var t = trailing(s.slice(q.end));
      if (!t.ok) return { ok: false, reason: "Unexpected text after a quoted value." };
      return { ok: true, kind: "scalar", scalar: { type: "text", value: q.value }, quote: s[0], comment: t.comment, raw: s.slice(0, q.end) };
    }
    if (s[0] === "[") {
      if (!allowFlow) return { ok: false, reason: "Nested lists are not editable here." };
      return parseFlow(s);
    }
    if (PLAIN_START_BAD.test(s)) return { ok: false, reason: "Uses YAML features (anchors, tags, block text or maps) shown read-only." };
    if (/^-([ \t]|$)/.test(s) || /^\?([ \t]|$)/.test(s)) return { ok: false, reason: "Nested structure shown read-only." };
    var hash = s.search(/[ \t]#/);
    var body = hash === -1 ? s : s.slice(0, hash);
    var comment = hash === -1 ? "" : s.slice(hash);
    var value = trimEndWs(body);
    comment = body.slice(value.length) + comment;
    if (/:([ \t]|$)/.test(value)) return { ok: false, reason: "Nested map shown read-only." };
    return { ok: true, kind: "scalar", scalar: inferPlain(value), quote: null, comment: comment, raw: value };
  }
  function parseFlow(s) {
    var items = [], i = 1;
    var skip = function () { while (s[i] === " " || s[i] === "\t") i++; };
    skip();
    if (s[i] === "]") {
      var t0 = trailing(s.slice(i + 1));
      return t0.ok ? { ok: true, kind: "flow", items: items, comment: t0.comment } : { ok: false, reason: "Unexpected text after a list." };
    }
    for (;;) {
      skip();
      var start = i, scalar;
      if (s[i] === '"' || s[i] === "'") {
        var q = s[i] === '"' ? readDouble(s, i) : readSingle(s, i);
        if (!q) return { ok: false, reason: "Unterminated quoted list item." };
        scalar = { type: "text", value: q.value };
        i = q.end;
        skip();
      } else {
        while (i < s.length && s[i] !== "," && s[i] !== "]") {
          if ("[{}".indexOf(s[i]) !== -1) return { ok: false, reason: "Nested flow collections shown read-only." };
          if (s[i] === "#" && (s[i - 1] === " " || s[i - 1] === "\t")) return { ok: false, reason: "Multi-line list shown read-only." };
          i++;
        }
        var text = s.slice(start, i).replace(/[ \t]+$/, "");
        if (text === "" ) return { ok: false, reason: "Empty flow list item." };
        if (/:([ \t]|$)/.test(text) || PLAIN_START_BAD.test(text)) return { ok: false, reason: "Complex list item shown read-only." };
        scalar = inferPlain(text);
      }
      items.push({ scalar: scalar, raw: s.slice(start, i).replace(/[ \t]+$/, "") });
      if (s[i] === ",") { i++; skip(); if (s[i] === "]") break; continue; }
      if (s[i] === "]") break;
      return { ok: false, reason: "Unterminated or multi-line list." };
    }
    var t = trailing(s.slice(i + 1));
    if (!t.ok) return { ok: false, reason: "Unexpected text after a list." };
    return { ok: true, kind: "flow", items: items, comment: t.comment };
  }

  /* ====================================================================
   * Rendering
   * ================================================================== */
  function plainSafe(v, flow) {
    if (v === "" || v !== v.trim()) return false;
    if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(v)) return false;
    if (/:[ \t]|:$|[ \t]#|[\r\n\t\0]|[\x7f-\x9f\u2028\u2029\ufeff]/.test(v)) return false;
    if (flow && /[,\[\]{}]/.test(v)) return false;
    return inferPlain(v).type === "text";
  }
  function doubleQuote(v) {
    return JSON.stringify(v).replace(/[\x7f-\x9f\u2028\u2029\ufeff]/g, function (c) {
      return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }
  function renderScalar(s, quote, flow) {
    switch (s.type) {
      case "null": return "";
      case "boolean": return s.value ? "true" : "false";
      case "number": case "date": case "datetime": return String(s.value);
      default:
        var v = String(s.value);
        if (quote !== '"' && quote !== "'" && plainSafe(v, flow)) return v;
        if (quote === "'" && !/[\r\n\t\0\x7f-\x9f\u2028\u2029\ufeff]/.test(v)) return "'" + v.replace(/'/g, "''") + "'";
        return doubleQuote(v);
    }
  }
  function renderKey(k) {
    return /^[A-Za-z0-9_][A-Za-z0-9_ .\-\/]*$/.test(k) && k === k.trim() && !/^(?:true|false|null|~|[-+]?\d)/i.test(k) && k !== "<<"
      ? k : doubleQuote(k);
  }

  /* ====================================================================
   * Value validation (UI input -> typed value)
   * ================================================================== */
  function makeScalar(type, input) {
    if (type === "null") return { type: "null", value: null };
    if (type === "boolean") {
      if (typeof input === "boolean") return { type: type, value: input };
      var b = lower(String(input).trim());
      if (b === "true" || b === "false") return { type: type, value: b === "true" };
      throw new Error("Use true or false for a checkbox value.");
    }
    var t = String(input == null ? "" : input);
    if (t.indexOf("\0") !== -1) throw new Error("Values cannot contain NUL characters.");
    if (type === "number") {
      t = t.trim();
      if (!RE_NUMBER.test(t) && !RE_NUMBER_SPECIAL.test(t)) throw new Error("“" + t + "” is not a number.");
      return { type: type, value: t };
    }
    if (type === "date") {
      t = t.trim();
      if (!RE_DATE.test(t) || isNaN(Date.parse(t + "T00:00:00Z"))) throw new Error("Use a date like 2024-01-31.");
      return { type: type, value: t };
    }
    if (type === "datetime") {
      t = t.trim();
      if (!RE_DATETIME.test(t)) throw new Error("Use a date and time like 2024-01-31T09:30.");
      return { type: type, value: t };
    }
    if (type === "text") return { type: "text", value: t };
    throw new Error("Unknown property type: " + type);
  }
  function makeValue(type, input) {
    if (type !== "list") return makeScalar(type, input);
    var arr = Array.isArray(input) ? input : String(input == null ? "" : input).split(/\r?\n/);
    var items = [];
    arr.forEach(function (x) {
      if (x && typeof x === "object" && x.type) { items.push(x); return; }
      var t = String(x);
      if (t.trim() !== "") items.push(makeScalar("text", t.trim()));
    });
    return { type: "list", items: items };
  }
  // Convert between types without silently losing data. Throws if not convertible.
  function convertValue(value, type) {
    if (value.type === type) return value;
    if (type === "list") {
      if (value.type === "null") return { type: "list", items: [] };
      return { type: "list", items: [value.type === "text" ? value : makeScalar("text", scalarText(value))] };
    }
    if (value.type === "list") {
      if (value.items.length > 1) throw new Error("This list has several items. Remove items first, then change the type.");
      if (!value.items.length) return type === "null" ? { type: "null", value: null } : makeScalar(type, type === "boolean" ? false : type === "text" ? "" : scalarText({ value: null }));
      return convertValue(value.items[0], type);
    }
    if (type === "null") {
      if (value.value !== null && scalarText(value) !== "") throw new Error("Clear the value before making it empty.");
      return { type: "null", value: null };
    }
    if (type === "text") return { type: "text", value: scalarText(value) };
    if (value.type === "null") {
      if (type === "boolean") return { type: "boolean", value: false };
      if (type === "number") return { type: "number", value: "0" };
      if (type === "date") return { type: "date", value: new Date().toISOString().slice(0, 10) };
      if (type === "datetime") return { type: "datetime", value: new Date().toISOString().slice(0, 16) };
    }
    if (type === "datetime" && value.type === "date") return { type: type, value: value.value + "T00:00" };
    return makeScalar(type, scalarText(value));
  }

  /* ====================================================================
   * Front matter document
   * ================================================================== */
  function parseKeyLine(text) {
    var key, rest;
    if (text[0] === '"' || text[0] === "'") {
      var q = text[0] === '"' ? readDouble(text, 0) : readSingle(text, 0);
      if (!q) return null;
      var m = /^[ \t]*:/.exec(text.slice(q.end));
      if (!m) return null;
      key = q.value;
      var colonEnd = q.end + m[0].length;
      rest = text.slice(colonEnd);
      if (rest !== "" && !/^[ \t]/.test(rest)) return null;
      return { key: key, prefix: text.slice(0, colonEnd), after: rest };
    }
    if (/^[\[\]{},&*!|>%@`#?-]/.test(text) && !/^-[^ \t\-]/.test(text)) return null;
    var re = /:(?=[ \t]|$)/g, hit = re.exec(text);
    if (!hit) return null;
    key = trimEndWs(text.slice(0, hit.index));
    if (key === "" || /[ \t]#/.test(key)) return null;
    return { key: key, prefix: text.slice(0, hit.index + 1), after: text.slice(hit.index + 1) };
  }

  function analyzeEntry(entry) {
    var first = entry.lines[0], kl = parseKeyLine(first.text);
    entry.key = kl.key;
    entry.prefix = kl.prefix;
    entry.supported = true;
    entry.reason = "";
    var unsupported = function (why) { entry.supported = false; entry.reason = why; entry.value = null; };
    if (kl.key === "<<") return unsupported("Merge keys are shown read-only.");
    var inline = parseInline(kl.after, true);
    var cont = entry.lines.slice(1);
    var content = cont.filter(function (l) { return !/^[ \t]*(#.*)?$/.test(l.text); });
    if (!inline.ok) return unsupported(inline.reason);
    if (inline.kind !== "empty") {
      if (content.length) return unsupported("Multi-line value shown read-only.");
      entry.inlineComment = inline.comment;
      if (inline.kind === "scalar") {
        entry.style = "scalar";
        entry.quote = inline.quote;
        entry.value = inline.scalar;
      } else {
        entry.style = "flow";
        entry.flowRaw = inline.items.map(function (x) { return x.raw; });
        entry.value = { type: "list", items: inline.items.map(function (x) { return x.scalar; }) };
      }
      return;
    }
    entry.inlineComment = inline.comment;
    if (!content.length) { entry.style = "empty"; entry.value = { type: "null", value: null }; return; }
    var indent = null, items = [];
    entry.itemLine = [];
    for (var i = 0; i < cont.length; i++) {
      var t = cont[i].text;
      if (/^[ \t]*(#.*)?$/.test(t)) { entry.itemLine.push(-1); continue; }
      var m = /^( *)-(?:([ \t].*)|)$/.exec(t);
      if (!m) return unsupported(/^\s*\t/.test(t) ? "Tab indentation shown read-only." : "Nested map shown read-only.");
      if (indent === null) indent = m[1];
      else if (indent !== m[1]) return unsupported("Unevenly indented list shown read-only.");
      var item = parseInline(m[2] || "", false);
      if (!item.ok) return unsupported(item.reason);
      if (item.kind === "empty") items.push({ type: "null", value: null });
      else items.push(item.scalar);
      entry.itemLine.push(items.length - 1);
    }
    entry.style = "block";
    entry.indent = indent;
    entry.value = { type: "list", items: items };
  }

  function parseDocument(content) {
    content = String(content == null ? "" : content);
    var bom = content[0] === "\ufeff" ? "\ufeff" : "";
    var text = content.slice(bom.length);
    var doc = { source: content, bom: bom, eol: detectEol(text), readOnly: "", has: false, segments: [], body: text, open: null, close: null, rawFrontmatter: "" };
    var lines = splitLines(text);
    if (!lines.length || trimEndWs(lines[0].text) !== "---") {
      if (lines.length && lines[0].text.trim() === "---") doc.readOnly = "The property block is indented. Fix it in the editor.";
      return doc;
    }
    var close = -1;
    for (var k = 1; k < lines.length; k++) {
      var tk = trimEndWs(lines[k].text);
      if (tk === "---" || tk === "...") { close = k; break; }
    }
    if (close === -1) { doc.readOnly = "The property block has no closing --- line."; return doc; }
    doc.has = true;
    doc.open = lines[0];
    doc.close = lines[close];
    doc.eol = lines[0].eol || "\n";
    var fm = lines.slice(1, close);
    doc.rawFrontmatter = joinLines(fm);
    doc.body = joinLines(lines.slice(close + 1));
    var segs = [], cur = null, pending = [];
    for (var i = 0; i < fm.length; i++) {
      var line = fm[i], t = line.text;
      if (/^[ \t]*$/.test(t) || /^[ \t]*#/.test(t)) { pending.push(line); continue; }
      var continuation = /^[ \t]/.test(t) || /^-([ \t]|$)/.test(t);
      if (continuation) {
        if (!cur) { doc.readOnly = "The property block does not start with a property name."; return doc; }
        cur.lines = cur.lines.concat(pending, [line]);
        pending = [];
        continue;
      }
      if (/^(---|\.\.\.)([ \t]|$)/.test(t) || !parseKeyLine(t)) {
        doc.readOnly = "Line " + (i + 2) + " is not a property. The block is shown read-only.";
        return doc;
      }
      if (pending.length) { segs.push({ kind: "trivia", lines: pending }); pending = []; }
      cur = { kind: "entry", lines: [line] };
      segs.push(cur);
    }
    if (pending.length) segs.push({ kind: "trivia", lines: pending });
    var seen = Object.create(null);
    segs.forEach(function (s) {
      if (s.kind !== "entry") return;
      analyzeEntry(s);
      s.original = s.value;
      s.originalKey = s.key;
      (seen[s.key] = seen[s.key] || []).push(s);
    });
    Object.keys(seen).forEach(function (k) {
      if (seen[k].length > 1) seen[k].forEach(function (s) { s.supported = false; s.reason = "Duplicate property name. Fix it in the editor."; });
    });
    doc.segments = segs;
    return doc;
  }

  function entries(doc) { return doc.segments.filter(function (s) { return s.kind === "entry"; }); }
  function findEntry(doc, key) {
    var e = entries(doc).filter(function (s) { return s.key === key; });
    return e.length ? e[0] : null;
  }
  function findEntryCI(doc, key) {
    var k = lower(key);
    return entries(doc).filter(function (s) { return lower(s.key) === k; });
  }
  function lineWithEol(text, eol) { return { text: text, eol: eol }; }

  function renderEntryLines(e, eol) {
    if (!e.supported && !e.isNew) return e.lines;
    var keyChanged = e.key !== e.originalKey;
    var valueChanged = !e.isNew && !valueEqual(e.value, e.original);
    if (!e.isNew && !keyChanged && !valueChanged) return e.lines;
    var prefix = keyChanged || e.isNew ? renderKey(e.key) + ":" : e.prefix;
    if (!e.isNew && !valueChanged) {
      var copy = e.lines.slice();
      copy[0] = lineWithEol(prefix + e.lines[0].text.slice(e.prefix.length), e.lines[0].eol);
      return copy;
    }
    var v = e.value, rawComment = e.isNew ? "" : e.inlineComment || "";
    var comment = /#/.test(rawComment) ? (/^[ \t]/.test(rawComment) ? rawComment : " " + rawComment) : "";
    var firstEol = e.isNew ? eol : e.lines[0].eol;
    var tailComments = e.isNew ? [] : e.lines.slice(1).filter(function (l) { return /^[ \t]*(#.*)?$/.test(l.text) && /#/.test(l.text); });
    if (v.type !== "list") {
      var quote = e.style === "scalar" && v.type === "text" ? e.quote : null;
      var r = renderScalar(v, quote, false);
      return [lineWithEol(prefix + (r === "" ? "" : " " + r) + comment, firstEol)].concat(tailComments);
    }
    if (e.style === "flow" && !e.isNew) {
      var parts = v.items.map(function (it, i) {
        for (var j = 0; j < e.original.items.length; j++) if (scalarEqual(e.original.items[j], it) && e.flowRaw[j] !== undefined) return e.flowRaw[j];
        return renderScalar(it, null, true) || "null";
      });
      return [lineWithEol(prefix + " [" + parts.join(", ") + "]" + comment, firstEol)];
    }
    if (!v.items.length) return [lineWithEol(prefix + " []" + comment, firstEol)].concat(tailComments);
    var indent = e.style === "block" ? e.indent : "  ";
    var out = [lineWithEol(prefix + comment, firstEol)], j = 0;
    if (e.style === "block") {
      var cont = e.lines.slice(1);
      for (var i = 0; i < cont.length; i++) {
        var idx = e.itemLine[i];
        if (idx === -1) { out.push(cont[i]); continue; }
        if (j < v.items.length && scalarEqual(e.original.items[idx], v.items[j])) { out.push(cont[i]); j++; }
      }
      // Make sure the previous last line ends with a newline before appending.
      var last = out[out.length - 1];
      if (j < v.items.length && last.eol === "") out[out.length - 1] = lineWithEol(last.text, eol);
    }
    for (; j < v.items.length; j++) {
      var item = renderScalar(v.items[j], null, false);
      out.push(lineWithEol(indent + "-" + (item === "" ? "" : " " + item), eol));
    }
    if (e.style !== "block") out = out.concat(tailComments);
    return out;
  }

  function serialize(doc) {
    if (doc.readOnly) return doc.source;
    if (!doc.has) {
      var added = entries(doc).filter(function (e) { return e.isNew; });
      if (!added.length) return doc.bom + doc.body;
      var eol = doc.eol;
      var lines = [];
      added.forEach(function (e) { lines = lines.concat(renderEntryLines(e, eol)); });
      return doc.bom + "---" + eol + joinLines(lines) + "---" + eol + doc.body;
    }
    var out = doc.open.text + doc.open.eol;
    doc.segments.forEach(function (s) {
      out += joinLines(s.kind === "entry" ? renderEntryLines(s, doc.eol) : s.lines);
    });
    return doc.bom + out + doc.close.text + doc.close.eol + doc.body;
  }

  function editable(doc) {
    if (doc.readOnly) throw new Error(doc.readOnly);
  }
  function validateKey(key) {
    if (typeof key !== "string") throw new Error("Property names must be text.");
    var k = key.trim();
    if (!k) throw new Error("Enter a property name.");
    if (k.length > 200) throw new Error("Property names are limited to 200 characters.");
    if (/[\r\n\0]/.test(k)) throw new Error("Property names cannot contain line breaks.");
    return k;
  }
  function editableEntry(doc, key) {
    editable(doc);
    var e = findEntry(doc, key);
    if (!e) throw new Error("Property “" + key + "” no longer exists.");
    if (!e.supported) throw new Error("Property “" + key + "” is read-only: " + e.reason);
    return e;
  }
  function setProperty(doc, key, value) {
    var e = editableEntry(doc, key);
    if (!value || TYPES.indexOf(value.type) === -1) throw new Error("Invalid value.");
    e.value = value;
    return doc;
  }
  function addProperty(doc, key, value) {
    editable(doc);
    var k = validateKey(key);
    if (findEntryCI(doc, k).length) throw new Error("A property named “" + k + "” already exists.");
    var e = { kind: "entry", isNew: true, key: k, originalKey: k, supported: true, style: "new", value: value || { type: "null", value: null }, lines: [] };
    // Every line inside an existing block ends with a newline (the closing --- follows),
    // so appending at the end never joins lines.
    doc.segments.push(e);
    return doc;
  }
  function removeProperty(doc, key) {
    var e = editableEntry(doc, key);
    doc.segments.splice(doc.segments.indexOf(e), 1);
    return doc;
  }
  function renameProperty(doc, from, to) {
    var e = editableEntry(doc, from);
    var k = validateKey(to);
    if (k === from) return doc;
    var clash = findEntryCI(doc, k).filter(function (x) { return x !== e; });
    if (clash.length) throw new Error("A property named “" + clash[0].key + "” already exists.");
    e.key = k;
    return doc;
  }
  function properties(doc) {
    return entries(doc).map(function (e) {
      return { key: e.key, supported: !!e.supported, reason: e.reason || "", value: e.value,
        type: e.value ? e.value.type : null, raw: e.isNew ? "" : joinLines(e.lines) };
    });
  }

  /* ---- Operations log (re-appliable after a conflict) ---- */
  function applyOp(doc, op) {
    switch (op.op) {
      case "set": {
        var e = editableEntry(doc, op.key);
        if (op.before && !valueEqual(e.value, op.before) && !valueEqual(e.value, op.value))
          throw new Error("“" + op.key + "” was changed in another place.");
        return setProperty(doc, op.key, op.value);
      }
      case "add": {
        var ex = findEntry(doc, op.key);
        if (ex && valueEqual(ex.value, op.value)) return doc;
        return addProperty(doc, op.key, op.value);
      }
      case "remove": {
        var r = findEntry(doc, op.key);
        if (!r) return doc;
        if (op.before && !valueEqual(r.value, op.before)) throw new Error("“" + op.key + "” was changed in another place.");
        return removeProperty(doc, op.key);
      }
      case "rename": return renameProperty(doc, op.key, op.to);
      default: throw new Error("Unknown property operation.");
    }
  }
  // Coalesce consecutive edits of one property so the log stays short.
  function pushOp(ops, op) {
    var last = ops[ops.length - 1];
    if (op.op === "set" && last && last.op === "set" && last.key === op.key) {
      ops[ops.length - 1] = { op: "set", key: op.key, before: last.before, value: op.value };
      return ops;
    }
    if (op.op === "set" && last && last.op === "add" && last.key === op.key) {
      ops[ops.length - 1] = { op: "add", key: op.key, value: op.value };
      return ops;
    }
    ops.push(op);
    return ops;
  }
  function applyOps(content, ops) {
    var doc = parseDocument(content);
    ops.forEach(function (op) { applyOp(doc, op); });
    return doc;
  }

  /* ---- Title / tags / aliases ---- */
  var TAG_CHAR = /^(?:[A-Za-z0-9_\-\/]|[^\x00-\x7f])+$/;
  function normalizeTag(t) {
    var s = String(t).trim().replace(/^#+/, "");
    if (!s) throw new Error("Enter a tag.");
    if (!TAG_CHAR.test(s)) throw new Error("Tags can use letters, numbers, _, - and /. “" + s + "” is not valid.");
    if (/^[0-9\/]+$/.test(s)) throw new Error("A tag needs at least one letter.");
    return s;
  }
  function listKey(doc, kind) {
    var names = kind === "tags" ? ["tags", "tag"] : ["aliases", "alias"];
    for (var i = 0; i < names.length; i++) {
      var hit = findEntryCI(doc, names[i]);
      if (hit.length) return hit[0].key;
    }
    return names[0];
  }
  function listItems(value, tags) {
    if (!value) return [];
    var src = value.type === "list" ? value.items : value.type === "null" ? [] : [value];
    var out = [];
    src.forEach(function (it) {
      var t = scalarText(it);
      if (value.type !== "list") t.split(",").forEach(function (x) { x = x.trim(); if (x) out.push(x); });
      else if (t.trim()) out.push(t.trim());
    });
    return tags ? out.map(function (x) { return x.replace(/^#/, ""); }) : out;
  }
  function stemOf(path) {
    var base = String(path || "").split("/").pop();
    return base.replace(/\.(md|markdown)$/i, "");
  }
  function noteMeta(doc, path) {
    var t = doc.readOnly ? null : findEntryCI(doc, "title")[0];
    var tk = doc.readOnly ? null : findEntryCI(doc, listKey(doc, "tags"))[0];
    var ak = doc.readOnly ? null : findEntryCI(doc, listKey(doc, "aliases"))[0];
    return {
      title: t && t.value && t.value.type !== "list" && scalarText(t.value) ? scalarText(t.value) : stemOf(path),
      titleKey: t ? t.key : "title", titleEditable: !doc.readOnly && (!t || (t.supported && t.value.type !== "list")),
      tagsKey: listKey(doc, "tags"), tags: tk && tk.supported ? listItems(tk.value, true) : [], tagsEditable: !doc.readOnly && (!tk || tk.supported),
      aliasesKey: listKey(doc, "aliases"), aliases: ak && ak.supported ? listItems(ak.value, false) : [], aliasesEditable: !doc.readOnly && (!ak || ak.supported)
    };
  }
  // Build the op that sets a list-valued special property (tags/aliases) on doc.
  function listOp(doc, kind, values) {
    var key = listKey(doc, kind), e = findEntry(doc, key);
    var clean = [], seen = Object.create(null);
    var existing = e ? listItems(e.value, kind === "tags") : [];
    values.forEach(function (v) {
      var t = String(v).trim();
      // Values already in the note are kept as written; only new values are validated.
      var s = kind === "tags" && existing.indexOf(t.replace(/^#/, "")) === -1 ? normalizeTag(t) : t.replace(kind === "tags" ? /^#/ : /^$/, "");
      if (s && !seen[lower(s)]) { seen[lower(s)] = 1; clean.push(s); }
    });
    var value = { type: "list", items: clean.map(function (s) { return makeScalar("text", s); }) };
    if (e && e.value && e.value.type === "list") {
      // Keep the original typed item when its text is unchanged (e.g. a numeric alias).
      value.items = value.items.map(function (it) {
        for (var i = 0; i < e.value.items.length; i++) if (scalarText(e.value.items[i]).replace(kind === "tags" ? /^#/ : /^$/, "") === it.value) return e.value.items[i];
        return it;
      });
    }
    return e ? { op: "set", key: key, before: e.value, value: value } : { op: "add", key: key, value: value };
  }

  /* ====================================================================
   * Composer core
   * ================================================================== */
  // LF-normalized view of raw text with an index map back to raw offsets.
  function lfView(raw) {
    var map = [], out = "";
    for (var i = 0; i < raw.length; i++) {
      if (raw[i] === "\r" && raw[i + 1] === "\n") continue;
      map.push(i);
      out += raw[i];
    }
    map.push(raw.length);
    return { text: out, map: map };
  }
  function bodyOffset(content) {
    var doc = parseDocument(content);
    if (!doc.has) return doc.bom.length;
    return content.length - doc.body.length;
  }
  function locateSelection(content, selected, hint) {
    var sel = String(selected == null ? "" : selected).replace(/\r\n/g, "\n");
    if (!sel.trim()) throw new Error("Select some text in the editor first.");
    var view = lfView(content), start = -1;
    if (hint && typeof hint.selectionStart === "number" && typeof hint.selectionEnd === "number" &&
        view.text.slice(hint.selectionStart, hint.selectionEnd) === sel) start = hint.selectionStart;
    if (start === -1) {
      var first = view.text.indexOf(sel);
      if (first === -1) throw new Error("The selected text is no longer in the saved note. Save the note and select it again.");
      if (view.text.indexOf(sel, first + 1) !== -1) throw new Error("The selected text appears more than once. Select it again so its position is known.");
      start = first;
    }
    var range = { start: view.map[start], end: view.map[start + sel.length - 1] + 1 };
    if (range.start < bodyOffset(content)) throw new Error("The selection includes the property block. Use Properties for those lines.");
    return range;
  }
  function listHeadings(content) {
    var off = bodyOffset(content), lines = splitLines(content.slice(off)), pos = off, fence = null, out = [];
    lines.forEach(function (l) {
      var f = /^ {0,3}(`{3,}|~{3,})/.exec(l.text);
      if (f) {
        if (!fence) fence = f[1];
        else if (f[1][0] === fence[0] && f[1].length >= fence.length && !l.text.trim().slice(f[1].length).trim()) fence = null;
      } else if (!fence) {
        var m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(l.text);
        if (m) out.push({ level: m[1].length, text: (m[2] || "").trim(), start: pos, lineEnd: pos + l.text.length + l.eol.length });
      }
      pos += l.text.length + l.eol.length;
    });
    out.forEach(function (h, i) {
      h.end = content.length;
      for (var j = i + 1; j < out.length; j++) if (out[j].level <= h.level) { h.end = out[j].start; break; }
      h.index = i;
    });
    return out;
  }
  var RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
  function sanitizeTitle(s) {
    var t = String(s || "").replace(/[\x00-\x1f\x7f]/g, " ")
      .replace(/\[\[|\]\]/g, "").replace(/[\\\/:*?"<>|#^\[\]]/g, " ")
      .replace(/[*_`~=]{2,}/g, "").replace(/\s+/g, " ").trim()
      .replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
    if (t.length > 120) t = t.slice(0, 120).replace(/[.\s]+$/, "");
    if (RESERVED.test(t.split(".")[0])) t = t + " note";
    return t || "Untitled";
  }
  function validateFolder(folder) {
    var f = String(folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!f) return "";
    f.split("/").forEach(function (part) {
      if (!part || part[0] === "." || /[ .]$/.test(part) || /[<>:"|?*\x00-\x1f]/.test(part) || RESERVED.test(part.split(".")[0]) ||
          /^(graphify-out|node_modules)$/i.test(part)) throw new Error("The folder “" + f + "” uses a reserved name or character.");
    });
    return f;
  }
  function folderOf(path) {
    var i = String(path).lastIndexOf("/");
    return i === -1 ? "" : path.slice(0, i);
  }
  function uniqueNotePath(existing, folder, title) {
    var taken = Object.create(null);
    (existing || []).forEach(function (p) { taken[lower(p)] = 1; });
    var base = (folder ? folder + "/" : "") + title;
    for (var n = 0; n < 1000; n++) {
      var p = base + (n ? " " + n : "") + ".md";
      if (!taken[lower(p)]) return p;
    }
    throw new Error("Could not find a free name for “" + title + "”.");
  }
  function wikilinkFor(path, embed) {
    var target = String(path).replace(/\.(md|markdown)$/i, "");
    if (/[\[\]|#^]/.test(target)) throw new Error("This path cannot be written as a wikilink.");
    return (embed ? "!" : "") + "[[" + target + "]]";
  }

  // Extract a range of the source note into a new note.
  // opts: {sourcePath, content, range{start,end}, title, folder, existing[], replaceWith, block}
  function planExtract(opts) {
    var content = opts.content, r = opts.range;
    if (!r || r.start < 0 || r.end > content.length || r.end <= r.start) throw new Error("Nothing to extract.");
    var folder = validateFolder(opts.folder);
    var title = sanitizeTitle(opts.title);
    var path = uniqueNotePath(opts.existing, folder, title);
    if (lower(path) === lower(opts.sourcePath)) throw new Error("Choose a different name for the new note.");
    var extracted = content.slice(r.start, r.end);
    var link = wikilinkFor(path, opts.replaceWith === "embed");
    var replacement = opts.replaceWith === "none" ? "" : link;
    if (replacement && opts.block) {
      var m = /(\r?\n)+$/.exec(extracted);
      replacement += m ? m[0] : "";
    }
    var sourceContent = opts.replaceWith === "none" ? content : content.slice(0, r.start) + replacement + content.slice(r.end);
    var warnings = [];
    if (folder !== folderOf(opts.sourcePath) && /\]\((?!https?:|mailto:|#)[^)]+\)/i.test(extracted))
      warnings.push("The text has relative Markdown links that may not resolve from the new folder.");
    return { newPath: path, newContent: extracted, link: link, sourceContent: sourceContent, sourceChanged: sourceContent !== content, warnings: warnings, title: title };
  }

  function fenceFor(text) {
    var longest = 2, m, re = /`+/g;
    while ((m = re.exec(text))) longest = Math.max(longest, m[0].length);
    return new Array(longest + 2).join("`");
  }
  // Merge source note into target note. Returns the new target content and a summary.
  function planMerge(opts) {
    var src = opts.source, dst = opts.target;
    if (lower(src.path) === lower(dst.path)) throw new Error("Choose a different note to merge into.");
    var eol = detectEol(dst.content.indexOf("\n") !== -1 ? dst.content : src.content);
    var sdoc = parseDocument(src.content), tdoc = parseDocument(dst.content);
    var notes = [], leftover = false, added = [];
    if (sdoc.readOnly) leftover = true;
    if (sdoc.has && !sdoc.readOnly) {
      if (tdoc.readOnly) leftover = true;
      else entries(sdoc).forEach(function (e) {
        if (!e.supported) { leftover = true; return; }
        var kind = /^(tags?|aliases|alias)$/i.test(e.key) ? (/^tag/i.test(e.key) ? "tags" : "aliases") : null;
        if (kind) {
          var tkey = listKey(tdoc, kind), te = findEntry(tdoc, tkey);
          if (te && !te.supported) { leftover = true; return; }
          var have = te ? listItems(te.value, kind === "tags") : [];
          var merged = have.slice();
          listItems(e.value, kind === "tags").forEach(function (v) {
            if (!merged.some(function (x) { return lower(x) === lower(v); })) merged.push(v);
          });
          if (merged.length !== have.length) {
            try { applyOp(tdoc, listOp(tdoc, kind, merged)); added.push(tkey); }
            catch (err) { leftover = true; }
          }
          return;
        }
        if (/^title$/i.test(e.key)) return; // the source title is kept as an alias below
        var ex = findEntryCI(tdoc, e.key);
        if (!ex.length) { addProperty(tdoc, e.key, e.value); added.push(e.key); return; }
        if (!(ex[0].supported && valueEqual(ex[0].value, e.value))) leftover = true;
      });
    }
    // Keep the source title findable as an alias of the target.
    var stitle = noteMeta(sdoc, src.path).title, tmeta = noteMeta(tdoc, dst.path);
    if (!tdoc.readOnly && tmeta.aliasesEditable && opts.addAlias !== false &&
        lower(stitle) !== lower(tmeta.title) && !tmeta.aliases.some(function (a) { return lower(a) === lower(stitle); })) {
      try { applyOp(tdoc, listOp(tdoc, "aliases", tmeta.aliases.concat([stitle]))); added.push(tmeta.aliasesKey + " (+" + stitle + ")"); }
      catch (err) { /* not fatal */ }
    }
    var sBody = sdoc.has ? sdoc.body : sdoc.body.replace(/^\ufeff/, "");
    var insert = "";
    if (leftover && (sdoc.has || sdoc.readOnly)) {
      var raw = sdoc.has ? sdoc.rawFrontmatter : "";
      if (!sdoc.has) { sBody = src.content.replace(/^\ufeff/, ""); }
      else {
        var fence = fenceFor(raw);
        insert += fence + "yaml" + eol + toEol(raw, eol).replace(/(\r?\n)?$/, eol) + fence + eol + eol;
        notes.push("Source properties that could not be merged are kept as a YAML code block.");
      }
    }
    insert += toEol(sBody, eol);
    if (!/\r?\n$/.test(insert)) insert += eol;
    var head = serialize(tdoc), result, at;
    var tparsed = parseDocument(head), tbodyStart = head.length - tparsed.body.length;
    if (opts.position === "start") {
      at = tbodyStart;
      var rest = head.slice(at);
      var block = insert + (rest && !/^\r?\n/.test(rest) ? eol : "");
      result = head.slice(0, at) + block + rest;
      return { content: result, insertStart: at, insertEnd: at + block.length, added: added, notes: notes };
    }
    var base = head;
    if (base && !/\r?\n$/.test(base)) base += eol;
    if (base.length > tbodyStart && !/(\r?\n){2}$/.test(base)) base += eol;
    result = base + insert;
    return { content: result, insertStart: base.length, insertEnd: result.length, added: added, notes: notes };
  }

  /* ---- Executors (bridge injected for tests) ---- */
  function errorText(e) { return e && e.message ? e.message : String(e); }
  function StageError(stage, message, extra) {
    var e = new Error(message);
    e.stage = stage;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  }
  async function runExtract(call, plan, source) {
    var fresh = await call("read", { path: source.path });
    if (fresh.revision !== source.revision)
      throw StageError("verify", "The note changed since you opened the composer. Nothing was changed.", { changed: false });
    var created;
    try { created = await call("create", { path: plan.newPath, content: plan.newContent }); }
    catch (e) { throw StageError("create", "Could not create “" + plan.newPath + "”: " + errorText(e) + " Nothing was changed.", { changed: false }); }
    if (!plan.sourceChanged) return { created: created, saved: fresh };
    try {
      var saved = await call("save", { path: source.path, content: plan.sourceContent, revision: source.revision });
      return { created: created, saved: saved };
    } catch (e) {
      throw StageError("source", "Created “" + created.path + "” but could not update “" + source.path + "”: " + errorText(e) +
        " The source note is unchanged, so the text now exists in both notes.", { changed: true, created: created });
    }
  }
  async function runMerge(call, plan, source, target, keepSource) {
    var fs = await call("read", { path: source.path }), ft = await call("read", { path: target.path });
    if (fs.revision !== source.revision || ft.revision !== target.revision)
      throw StageError("verify", "One of the notes changed after the preview. Nothing was changed. Preview again.", { changed: false });
    var saved;
    try { saved = await call("save", { path: target.path, content: plan.content, revision: target.revision }); }
    catch (e) { throw StageError("target", "Could not update “" + target.path + "”: " + errorText(e) + " Nothing was changed.", { changed: false }); }
    if (keepSource) return { saved: saved, trashed: null };
    try {
      var trashed = await call("trash", { path: source.path, revision: source.revision });
      return { saved: saved, trashed: trashed };
    } catch (e) {
      throw StageError("trash", "Merged into “" + target.path + "” but could not move “" + source.path + "” to trash: " + errorText(e) +
        " Both notes now contain the text.", { changed: true, saved: saved, originalTarget: target.content });
    }
  }
  // Recovery actions after a partial failure. They also check revisions.
  async function undoExtract(call, created) {
    return call("trash", { path: created.path, revision: created.revision });
  }
  async function undoMerge(call, saved, originalContent) {
    return call("save", { path: saved.path, content: originalContent, revision: saved.revision });
  }

  var Core = {
    splitLines: splitLines, detectEol: detectEol, inferPlain: inferPlain, parseInline: parseInline,
    parseDocument: parseDocument, serialize: serialize, properties: properties,
    setProperty: setProperty, addProperty: addProperty, removeProperty: removeProperty, renameProperty: renameProperty,
    makeValue: makeValue, makeScalar: makeScalar, convertValue: convertValue, valueEqual: valueEqual, scalarText: scalarText,
    applyOp: applyOp, applyOps: applyOps, pushOp: pushOp, noteMeta: noteMeta, listOp: listOp, normalizeTag: normalizeTag,
    renderScalar: renderScalar, renderKey: renderKey,
    lfView: lfView, locateSelection: locateSelection, listHeadings: listHeadings, sanitizeTitle: sanitizeTitle,
    validateFolder: validateFolder, uniqueNotePath: uniqueNotePath, wikilinkFor: wikilinkFor, folderOf: folderOf,
    planExtract: planExtract, planMerge: planMerge, runExtract: runExtract, runMerge: runMerge,
    undoExtract: undoExtract, undoMerge: undoMerge, TYPES: TYPES
  };

  if (typeof module !== "undefined" && module.exports) module.exports = Core;
  if (typeof document === "undefined" || !global) return;

  /* ====================================================================
   * Browser UI
   * ================================================================== */
  var currentScript = document.currentScript;
  var S = { touched: false, dialog: null, path: "", mode: "properties", base: null, ops: [], busy: false, closing: null,
    opts: {}, selection: "", list: null, compose: null, confirm: null };
  var call = function (cmd, payload) { return global.brain.call(cmd, payload || {}); };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, cls, fn, label) {
    var b = el("button", cls, text);
    b.type = "button";
    if (label) b.setAttribute("aria-label", label);
    b.addEventListener("click", fn);
    return b;
  }
  var uid = 0;
  function labelled(labelText, control) {
    var wrap = el("label", "bnt-field");
    var id = "bnt-f" + ++uid;
    control.id = control.id || id;
    wrap.htmlFor = control.id;
    wrap.append(el("span", "bnt-label", labelText), control);
    return wrap;
  }
  function injectCss() {
    if (document.querySelector('link[data-note-tools]') || document.querySelector('link[href$="note-tools.css"]')) return;
    var link = document.createElement("link");
    link.rel = "stylesheet";
    var me = currentScript || document.querySelector('script[src$="note-tools.js"]');
    link.href = me && me.src ? me.src.replace(/note-tools\.js(\?.*)?$/, "note-tools.css") : "note-tools.css";
    link.setAttribute("data-note-tools", "");
    document.head.append(link);
  }

  function setStatus(text, kind) {
    var s = S.dialog && S.dialog.querySelector(".bnt-status");
    if (!s) return;
    s.textContent = text || "";
    s.className = "bnt-status" + (kind ? " bnt-" + kind : "");
  }
  function isDirty() { return !!S.dialog && S.mode === "properties" && S.ops.length > 0 && workingContent() !== (S.base && S.base.content); }
  function workingDoc() { return applyOps(S.base.content, S.ops); }
  function workingContent() { try { return serialize(workingDoc()); } catch (e) { return null; } }

  function ask(message, choices) {
    if (S.confirm) S.confirm(); // settle an earlier prompt first
    return new Promise(function (resolve) {
      if (!S.dialog) return resolve(null);
      var bar = S.dialog.querySelector(".bnt-confirm"), back = document.activeElement;
      var finish = function (value) {
        bar.hidden = true; bar.replaceChildren(); S.confirm = null;
        if (back && back.isConnected && S.dialog && S.dialog.contains(back)) back.focus();
        resolve(value);
      };
      bar.replaceChildren();
      bar.hidden = false;
      var p = el("p", "bnt-confirm-text", message);
      p.id = "bnt-confirm-text";
      bar.setAttribute("aria-describedby", p.id);
      var row = el("div", "bnt-actions");
      choices.forEach(function (c) {
        row.append(btn(c.label, c.primary ? "bnt-primary" : c.danger ? "bnt-danger" : "bnt-quiet", function () { finish(c.value); }));
      });
      bar.append(p, row);
      S.confirm = function () { finish(null); };
      (row.querySelector(".bnt-primary") || row.firstChild).focus();
    });
  }

  async function close() {
    if (!S.dialog) return true;
    if (S.busy) { setStatus("Wait for the current step to finish.", "warn"); return false; }
    if (isDirty()) {
      var pick = await ask("You have unsaved property changes.", [
        { label: "Keep editing", value: "keep" },
        { label: "Discard changes", value: "discard", danger: true },
        { label: "Save", value: "save", primary: true }
      ]);
      if (pick === "save") { if (!(await saveProperties(false))) return false; }
      else if (pick !== "discard") return false;
    }
    var touched = S.touched, path = S.path;
    destroy();
    if (touched) reopenNote(path);
    return true;
  }
  function destroy() {
    var d = S.dialog;
    S.dialog = null; S.ops = []; S.base = null; S.compose = null; S.confirm = null; S.touched = false;
    if (d) { if (d.open) d.close(); d.remove(); }
  }

  async function open(currentNotePath, mode, options, selectedText) {
    if (typeof options === "string" && selectedText === undefined) { selectedText = options; options = {}; }
    options = options && typeof options === "object" ? options : {};
    if (!global.brain || !global.brain.call) throw new Error("The AI Brain host is unavailable.");
    var path = String(currentNotePath || "");
    if (!/\.(md|markdown)$/i.test(path)) throw new Error("Open a Markdown note first.");
    if (mode !== "properties" && mode !== "compose") throw new Error("Use mode \"properties\" or \"compose\".");
    if (S.dialog && !(await close())) return false;
    injectCss();
    var base = await call("read", { path: path });
    S.path = base.path || path; S.base = base; S.ops = []; S.mode = mode; S.opts = options;
    S.selection = typeof selectedText === "string" ? selectedText : "";
    S.list = null;
    S.compose = { action: options.action || (S.selection.trim() ? "extract-selection" : "extract-heading"), preview: null, recovery: null };
    build();
    render();
    return true;
  }

  function build() {
    var d = el("dialog", "bnt");
    d.setAttribute("aria-labelledby", "bnt-title");
    var head = el("header", "bnt-head");
    var h = el("h2", null, "Note tools");
    h.id = "bnt-title";
    var sub = el("p", "bnt-path", S.path);
    var tabs = el("div", "bnt-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Note tool");
    [["properties", "Properties"], ["compose", "Compose"]].forEach(function (t) {
      var b = btn(t[1], "bnt-tab", function () { switchMode(t[0]); });
      b.setAttribute("role", "tab");
      b.dataset.mode = t[0];
      b.id = "bnt-tab-" + t[0];
      b.setAttribute("aria-controls", "bnt-panel");
      tabs.append(b);
    });
    tabs.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      switchMode(S.mode === "properties" ? "compose" : "properties", true);
    });
    var titles = el("div", "bnt-titles");
    titles.append(h, sub);
    head.append(titles, tabs, btn("Close", "bnt-quiet", function () { close(); }, "Close note tools"));
    var panel = el("div", "bnt-panel");
    panel.id = "bnt-panel";
    panel.setAttribute("role", "tabpanel");
    var confirm = el("div", "bnt-confirm");
    confirm.setAttribute("role", "alertdialog");
    confirm.hidden = true;
    var status = el("p", "bnt-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    var foot = el("footer", "bnt-foot");
    d.append(head, confirm, panel, status, foot);
    d.addEventListener("cancel", function (e) {
      e.preventDefault();
      if (S.confirm) { S.confirm(); return; }
      close();
    });
    // Browsers may close a modal dialog without a cancelable event (close watchers).
    // If that happens while this dialog is still owned, show it again so the guard runs.
    d.addEventListener("close", function () {
      if (S.dialog === d) { try { d.showModal(); } catch (err) { /* detached */ } close(); }
    });
    d.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (S.confirm) S.confirm(); else close();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && lower(e.key) === "s") {
        e.preventDefault();
        e.stopPropagation();
        if (S.mode === "properties") saveProperties(true);
      }
    });
    document.body.append(d);
    S.dialog = d;
    d.showModal();
  }
  async function switchMode(mode, focusTab) {
    if (mode === S.mode) return;
    if (mode === "compose" && isDirty()) {
      var pick = await ask("Save property changes before composing?", [
        { label: "Stay", value: null }, { label: "Discard changes", value: "discard", danger: true }, { label: "Save", value: "save", primary: true }]);
      if (pick === "save") { if (!(await saveProperties(false, true))) return; }
      else if (pick === "discard") S.ops = [];
      else return;
    }
    S.mode = mode;
    render();
    if (focusTab) S.dialog.querySelector("#bnt-tab-" + mode).focus();
  }

  function render() {
    var d = S.dialog;
    if (!d) return;
    var focusId = document.activeElement && d.contains(document.activeElement) ? document.activeElement.dataset.fid : null;
    d.querySelectorAll(".bnt-tab").forEach(function (t) {
      var on = t.dataset.mode === S.mode;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
    });
    var panel = d.querySelector(".bnt-panel"), foot = d.querySelector(".bnt-foot");
    panel.setAttribute("aria-labelledby", "bnt-tab-" + S.mode);
    panel.replaceChildren();
    foot.replaceChildren();
    if (S.mode === "properties") renderProperties(panel, foot); else renderCompose(panel, foot);
    if (focusId) {
      var f = d.querySelector('[data-fid="' + focusId.replace(/["\\]/g, "") + '"]');
      if (f) f.focus();
    } else if (!d.contains(document.activeElement) || document.activeElement === d) {
      var first = panel.querySelector("input,select,textarea,button");
      if (first) first.focus();
    }
  }

  /* ---- Properties UI ---- */
  function edit(op) {
    try {
      var doc = workingDoc();
      applyOp(doc, op);
      pushOp(S.ops, op);
      setStatus(isDirty() ? "Unsaved changes. Press Ctrl+S to save." : "No changes.");
    } catch (e) {
      setStatus(errorText(e), "error");
    }
    render();
  }
  function chipEditor(label, items, enabled, onChange, fid) {
    var box = el("div", "bnt-chips");
    var group = el("div", "bnt-chip-list");
    group.setAttribute("role", "list");
    group.setAttribute("aria-label", label);
    items.forEach(function (it, i) {
      var chip = el("span", "bnt-chip");
      chip.setAttribute("role", "listitem");
      chip.append(el("span", null, it));
      if (enabled) chip.append(btn("×", "bnt-chip-x", function () {
        var next = items.slice(); next.splice(i, 1); onChange(next);
      }, "Remove " + it));
      group.append(chip);
    });
    if (!items.length) group.append(el("span", "bnt-muted", "None"));
    var input = el("input", "bnt-input");
    input.type = "text";
    input.dataset.fid = fid;
    input.placeholder = enabled ? "Add and press Enter" : "Read-only";
    input.disabled = !enabled;
    input.setAttribute("aria-label", "Add to " + label);
    input.addEventListener("keydown", function (e) {
      if ((e.key === "Enter" || e.key === ",") && input.value.trim()) {
        e.preventDefault();
        onChange(items.concat(input.value.split(",").map(function (x) { return x.trim(); }).filter(Boolean)));
      } else if (e.key === "Backspace" && !input.value && items.length) {
        onChange(items.slice(0, -1));
      }
    });
    box.append(group, input);
    return box;
  }
  function valueControl(p, fid) {
    var v = p.value, wrap;
    if (v.type === "boolean") {
      var cb = el("input");
      cb.type = "checkbox"; cb.checked = !!v.value; cb.dataset.fid = fid;
      cb.setAttribute("aria-label", "Value of " + p.key);
      cb.addEventListener("change", function () { edit({ op: "set", key: p.key, before: v, value: makeScalar("boolean", cb.checked) }); });
      return cb;
    }
    if (v.type === "list") {
      return chipEditor("Values of " + p.key, v.items.map(scalarText), true, function (next) {
        try { edit({ op: "set", key: p.key, before: v, value: makeValue("list", next.map(function (t) {
          var keep = v.items.filter(function (x) { return scalarText(x) === t; })[0];
          return keep || t;
        })) }); } catch (e) { setStatus(errorText(e), "error"); }
      }, fid);
    }
    if (v.type === "null") {
      wrap = el("span", "bnt-muted", "Empty");
      return wrap;
    }
    var input = el("input", "bnt-input");
    input.type = v.type === "date" ? "date" : "text";
    if (v.type === "number") input.inputMode = "decimal";
    if (v.type === "datetime") input.placeholder = "2024-01-31T09:30";
    input.value = scalarText(v);
    input.dataset.fid = fid;
    input.setAttribute("aria-label", "Value of " + p.key);
    var commit = function () {
      if (input.value === scalarText(v)) return;
      try { edit({ op: "set", key: p.key, before: v, value: makeScalar(v.type, input.value) }); }
      catch (e) { setStatus(errorText(e), "error"); input.setAttribute("aria-invalid", "true"); }
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); commit(); } });
    return input;
  }
  function typeSelect(current, onPick, label, fid) {
    var s = el("select", "bnt-select");
    s.setAttribute("aria-label", label);
    if (fid) s.dataset.fid = fid;
    [["text", "Text"], ["list", "List"], ["number", "Number"], ["boolean", "Checkbox"], ["date", "Date"], ["datetime", "Date & time"], ["null", "Empty"]]
      .forEach(function (t) { var o = el("option", null, t[1]); o.value = t[0]; s.append(o); });
    s.value = current;
    s.addEventListener("change", function () { onPick(s.value); });
    return s;
  }
  function renderProperties(panel, foot) {
    var doc;
    try { doc = workingDoc(); }
    catch (e) { setStatus("Saved edits could not be reapplied: " + errorText(e), "error"); S.ops = []; doc = workingDoc(); }
    if (doc.readOnly) {
      panel.append(el("p", "bnt-warn", doc.readOnly + " The note is not changed."));
      if (doc.rawFrontmatter || S.base.content) {
        var pre = el("pre", "bnt-pre", (S.base.content.split(/\r?\n/).slice(0, 40)).join("\n"));
        pre.tabIndex = 0;
        pre.setAttribute("aria-label", "Start of the note");
        panel.append(pre);
      }
      foot.append(btn("Close", "bnt-quiet", function () { close(); }));
      return;
    }
    var meta = noteMeta(doc, S.path);
    var sec = el("section", "bnt-section");
    sec.setAttribute("aria-label", "Note identity");
    var title = el("input", "bnt-input");
    title.type = "text";
    title.dataset.fid = "title";
    var te = findEntryCI(doc, "title")[0];
    title.value = te && te.value && te.value.type !== "list" ? scalarText(te.value) : "";
    title.placeholder = stemOf(S.path);
    title.disabled = !meta.titleEditable;
    var commitTitle = function () {
      var cur = findEntryCI(workingDoc(), "title")[0];
      if (cur && title.value === scalarText(cur.value)) return;
      if (!cur && !title.value.trim()) return;
      edit(cur ? { op: "set", key: cur.key, before: cur.value, value: title.value.trim() ? makeScalar("text", title.value) : { type: "null", value: null } }
               : { op: "add", key: "title", value: makeScalar("text", title.value) });
    };
    title.addEventListener("change", commitTitle);
    title.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); commitTitle(); } });
    sec.append(labelled("Title", title));
    var tagsRow = el("div", "bnt-field");
    tagsRow.append(el("span", "bnt-label", "Tags"), chipEditor("Tags", meta.tags, meta.tagsEditable, function (next) {
      try { edit(listOp(workingDoc(), "tags", next)); } catch (e) { setStatus(errorText(e), "error"); }
    }, "tags"));
    var aliasRow = el("div", "bnt-field");
    aliasRow.append(el("span", "bnt-label", "Aliases"), chipEditor("Aliases", meta.aliases, meta.aliasesEditable, function (next) {
      try { edit(listOp(workingDoc(), "aliases", next)); } catch (e) { setStatus(errorText(e), "error"); }
    }, "aliases"));
    sec.append(tagsRow, aliasRow);
    panel.append(sec);

    var special = /^(title|tags?|aliases|alias)$/i;
    var props = properties(doc).filter(function (p) { return !(special.test(p.key) && p.supported); });
    var table = el("section", "bnt-section");
    table.setAttribute("aria-label", "Other properties");
    table.append(el("h3", "bnt-h3", "Properties"));
    if (!props.length) table.append(el("p", "bnt-muted", "No other properties."));
    props.forEach(function (p, i) {
      var row = el("div", "bnt-prop");
      if (!p.supported) {
        row.classList.add("bnt-readonly");
        var k = el("span", "bnt-key-ro", p.key);
        var why = el("span", "bnt-muted", "Read-only · " + p.reason);
        var raw = el("pre", "bnt-pre bnt-raw", p.raw.replace(/\r?\n$/, ""));
        raw.tabIndex = 0;
        raw.setAttribute("aria-label", "Raw value of " + p.key);
        row.append(k, why, raw);
        table.append(row);
        return;
      }
      var key = el("input", "bnt-input bnt-key");
      key.type = "text"; key.value = p.key; key.dataset.fid = "k:" + i;
      key.setAttribute("aria-label", "Property name");
      var commitKey = function () {
        if (key.value.trim() === p.key) { key.value = p.key; return; }
        edit({ op: "rename", key: p.key, to: key.value });
      };
      key.addEventListener("change", commitKey);
      key.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); commitKey(); } });
      var type = typeSelect(p.type, function (t) {
        try { edit({ op: "set", key: p.key, before: p.value, value: convertValue(p.value, t) }); }
        catch (e) { setStatus(errorText(e), "error"); render(); }
      }, "Type of " + p.key, "t:" + i);
      var value = el("div", "bnt-value");
      value.append(valueControl(p, "v:" + i));
      var rm = btn("Remove", "bnt-quiet bnt-remove", function () {
        edit({ op: "remove", key: p.key, before: p.value });
      }, "Remove property " + p.key);
      rm.dataset.fid = "r:" + i;
      row.append(key, type, value, rm);
      table.append(row);
    });
    var add = el("form", "bnt-add");
    var nk = el("input", "bnt-input bnt-key");
    nk.type = "text"; nk.placeholder = "New property"; nk.dataset.fid = "new-key";
    nk.setAttribute("aria-label", "New property name");
    var nt = typeSelect("text", function () {}, "New property type", "new-type");
    var nv = el("input", "bnt-input");
    nv.type = "text"; nv.placeholder = "Value"; nv.dataset.fid = "new-value";
    nv.setAttribute("aria-label", "New property value");
    var addBtn = el("button", "bnt-quiet", "Add property");
    addBtn.type = "submit";
    add.append(nk, nt, nv, addBtn);
    add.addEventListener("submit", function (e) {
      e.preventDefault();
      try {
        var t = nt.value, value = t === "boolean" ? makeScalar("boolean", nv.value.trim() ? nv.value : false)
          : t === "list" ? makeValue("list", nv.value.split(",")) : t === "null" ? makeScalar("null") : makeScalar(t, nv.value);
        var k = validateKey(nk.value);
        if (findEntryCI(workingDoc(), k).length) throw new Error("A property named “" + k + "” already exists.");
        edit({ op: "add", key: k, value: value });
        var f = S.dialog && S.dialog.querySelector('[data-fid="new-key"]');
        if (f) f.focus();
      } catch (err) { setStatus(errorText(err), "error"); }
    });
    table.append(add);
    panel.append(table);

    var preview = el("details", "bnt-section bnt-diff");
    preview.append(el("summary", null, "Preview property block"));
    var after = serialize(doc), afterDoc = parseDocument(after);
    var pre2 = el("pre", "bnt-pre", afterDoc.has ? "---\n" + afterDoc.rawFrontmatter.replace(/\r\n/g, "\n") + "---" : "(no property block)");
    pre2.tabIndex = 0;
    preview.append(pre2);
    panel.append(preview);

    var dirty = isDirty();
    foot.append(
      btn("Undo all", "bnt-quiet", function () { S.ops = []; setStatus("Changes discarded."); render(); }),
      btn("Close", "bnt-quiet", function () { close(); }));
    var save = btn("Save", "bnt-primary", function () { saveProperties(true); }, "Save properties (Ctrl+S)");
    save.disabled = !dirty || S.busy;
    foot.lastChild.after(save);
    foot.firstChild.disabled = !S.ops.length;
  }

  async function saveProperties(closeAfter, stay) {
    if (S.busy || !S.dialog) return false;
    var content = workingContent();
    if (content == null) { setStatus("The changes cannot be applied.", "error"); return false; }
    if (content === S.base.content) { S.ops = []; if (closeAfter) { destroy(); } return true; }
    S.busy = true;
    setStatus("Saving…");
    try {
      var saved = await call("save", { path: S.path, content: content, revision: S.base.revision });
      S.busy = false;
      S.base = saved; S.ops = []; S.touched = true;
      if (closeAfter && !stay) { destroy(); reopenNote(saved.path || S.path); }
      else { setStatus("Saved."); render(); }
      return true;
    } catch (e) {
      S.busy = false;
      setStatus("Not saved: " + errorText(e), "error");
      var pick = await ask("The note could not be saved: " + errorText(e) + " Your property edits are kept.", [
        { label: "Keep editing", value: null },
        { label: "Reload note and reapply my edits", value: "reapply", primary: true }
      ]);
      if (pick === "reapply") {
        try {
          var fresh = await call("read", { path: S.path });
          applyOps(fresh.content, S.ops); // throws on a real conflict; ops are kept
          S.base = fresh;
          setStatus("Reapplied your edits to the latest version. Review and save.");
        } catch (err) {
          setStatus("Could not reapply: " + errorText(err) + " Your edits are still listed; adjust them or Undo all.", "error");
        }
        render();
      }
      return false;
    }
  }
  function reopenNote(path) {
    if (typeof global.brainOpenNote === "function") {
      try { var r = global.brainOpenNote(path); if (r && r.catch) r.catch(function () {}); } catch (e) { /* host shows its own error */ }
    }
  }

  /* ---- Compose UI ---- */
  async function vaultList() {
    if (!S.list) {
      var l = await call("list", {});
      S.list = { notes: (l.notes || []).map(function (n) { return n.path; }), files: (l.files || []).map(function (f) { return f.path; }), folders: l.folders || [] };
    }
    return S.list;
  }
  function radio(name, value, text, checked, disabled, onPick) {
    var lab = el("label", "bnt-radio");
    var r = el("input");
    r.type = "radio"; r.name = name; r.value = value; r.checked = checked; r.disabled = !!disabled;
    r.dataset.fid = "action:" + value;
    r.addEventListener("change", function () { if (r.checked) onPick(value); });
    lab.append(r, el("span", null, text));
    return lab;
  }
  function renderCompose(panel, foot) {
    var C = S.compose, content = S.base.content;
    var group = el("fieldset", "bnt-section bnt-actions-group");
    group.append(el("legend", null, "Action"));
    var hasSel = !!S.selection.trim();
    var pick = function (v) { C.action = v; C.preview = null; C.recovery = null; C.title = null; C.plan = null; render(); };
    group.append(
      radio("bnt-action", "extract-selection", "Extract selection to a new note", C.action === "extract-selection", !hasSel, pick),
      radio("bnt-action", "extract-heading", "Extract a heading section to a new note", C.action === "extract-heading", false, pick),
      radio("bnt-action", "merge", "Merge this note into another note", C.action === "merge", false, pick));
    panel.append(group);
    var body = el("section", "bnt-section");
    panel.append(body);
    if (C.recovery) renderRecovery(body, foot);
    else if (C.action === "merge") renderMerge(body, foot, content);
    else renderExtract(body, foot, content);
  }
  function renderExtract(body, foot, content) {
    var C = S.compose, range = null, block = false, defTitle = "";
    try {
      if (C.action === "extract-selection") {
        range = locateSelection(content, S.selection, S.opts);
        defTitle = S.selection.replace(/^\s*#+\s*/, "").split(/\r?\n/).filter(function (x) { return x.trim(); })[0] || "";
      } else {
        var hs = listHeadings(content);
        if (!hs.length) { body.append(el("p", "bnt-muted", "This note has no headings.")); return; }
        if (C.heading == null) {
          var want = S.opts.heading ? hs.filter(function (h) { return h.text === S.opts.heading; })[0] : null;
          C.heading = want ? want.index : 0;
        }
        var sel = el("select", "bnt-select");
        sel.dataset.fid = "heading";
        hs.forEach(function (h) { var o = el("option", null, new Array(h.level).join("  ") + "#".repeat(h.level) + " " + h.text); o.value = String(h.index); sel.append(o); });
        sel.value = String(C.heading);
        sel.addEventListener("change", function () { C.heading = Number(sel.value); C.title = null; render(); });
        body.append(labelled("Heading", sel));
        var h = hs[C.heading] || hs[0];
        range = { start: h.start, end: h.end };
        block = true;
        defTitle = h.text;
      }
    } catch (e) {
      body.append(el("p", "bnt-warn", errorText(e)));
      return;
    }
    if (C.title == null) C.title = sanitizeTitle(defTitle.slice(0, 120));
    if (C.folder == null) C.folder = folderOf(S.path);
    if (!C.replaceWith) C.replaceWith = "link";
    var t = el("input", "bnt-input"); t.type = "text"; t.value = C.title; t.dataset.fid = "new-title";
    t.addEventListener("change", function () { C.title = t.value; render(); });
    var f = el("input", "bnt-input"); f.type = "text"; f.value = C.folder; f.dataset.fid = "folder"; f.placeholder = "(vault root)";
    f.setAttribute("list", "bnt-folders");
    f.addEventListener("change", function () { C.folder = f.value; render(); });
    var dl = el("datalist"); dl.id = "bnt-folders";
    var rw = el("select", "bnt-select"); rw.dataset.fid = "replace";
    [["link", "Replace with a link"], ["embed", "Replace with an embed"], ["none", "Keep the text (copy only)"]].forEach(function (o) {
      var op = el("option", null, o[1]); op.value = o[0]; rw.append(op);
    });
    rw.value = C.replaceWith;
    rw.addEventListener("change", function () { C.replaceWith = rw.value; render(); });
    body.append(labelled("New note title", t), labelled("Folder", f), dl, labelled("In this note", rw));
    var info = el("div", "bnt-plan");
    body.append(info);
    var go = btn("Extract", "bnt-primary", function () { doExtract(range, block); });
    go.disabled = true;
    foot.append(btn("Close", "bnt-quiet", function () { close(); }), go);
    vaultList().then(function (list) {
      if (!S.dialog || S.mode !== "compose") return;
      list.folders.forEach(function (x) { var o = el("option"); o.value = x; dl.append(o); });
      try {
        var plan = planExtract({ sourcePath: S.path, content: content, range: range, title: C.title, folder: C.folder,
          existing: list.notes.concat(list.files), replaceWith: C.replaceWith, block: block });
        C.plan = plan;
        info.replaceChildren(
          el("p", null, "New note: " + plan.newPath),
          el("p", null, C.replaceWith === "none" ? "This note keeps the text." : "This note gets: " + plan.link));
        plan.warnings.forEach(function (w) { info.append(el("p", "bnt-warn", w)); });
        var pre = el("pre", "bnt-pre", plan.newContent.replace(/\r\n/g, "\n"));
        pre.tabIndex = 0; pre.setAttribute("aria-label", "Text that moves to the new note");
        info.append(el("p", "bnt-label", "Text for the new note (" + plan.newContent.length + " characters)"), pre);
        go.disabled = S.busy;
      } catch (e) { info.replaceChildren(el("p", "bnt-warn", errorText(e))); }
    }, function (e) { info.replaceChildren(el("p", "bnt-warn", "Could not list notes: " + errorText(e))); });
  }
  async function doExtract() {
    var C = S.compose, plan = C.plan;
    if (!plan || S.busy) return;
    S.busy = true; setStatus("Extracting…");
    try {
      var res = await runExtract(call, plan, S.base);
      S.busy = false;
      destroy();
      reopenNote(res.saved && res.saved.path || S.path);
    } catch (e) {
      S.busy = false;
      S.list = null;
      if (e.stage === "source") { C.recovery = { kind: "extract", error: e }; setStatus(e.message, "error"); render(); }
      else {
        setStatus(errorText(e), "error");
        if (e.stage === "verify") { try { S.base = await call("read", { path: S.path }); } catch (x) { /* keep */ } }
        render();
      }
    }
  }
  function renderMerge(body, foot, content) {
    var C = S.compose;
    var target = el("input", "bnt-input"); target.type = "text"; target.dataset.fid = "target";
    target.value = C.target || S.opts.target || "";
    target.placeholder = "Folder/Note.md";
    target.setAttribute("list", "bnt-notes");
    var dl = el("datalist"); dl.id = "bnt-notes";
    var pos = el("select", "bnt-select"); pos.dataset.fid = "position";
    [["end", "Add to the end"], ["start", "Add to the start (after properties)"]].forEach(function (o) { var op = el("option", null, o[1]); op.value = o[0]; pos.append(op); });
    pos.value = C.position || "end";
    var keepLab = el("label", "bnt-radio");
    var keep = el("input"); keep.type = "checkbox"; keep.checked = !!C.keepSource; keep.dataset.fid = "keep";
    keepLab.append(keep, el("span", null, "Keep this note after merging (otherwise it moves to trash)"));
    var invalidate = function () { C.target = target.value.trim(); C.position = pos.value; C.keepSource = keep.checked; C.preview = null; render(); };
    target.addEventListener("change", invalidate);
    pos.addEventListener("change", invalidate);
    keep.addEventListener("change", invalidate);
    body.append(labelled("Merge into", target), dl, labelled("Position", pos), keepLab);
    var out = el("div", "bnt-plan");
    body.append(out);
    var previewBtn = btn("Preview merge", "bnt-quiet", function () { previewMerge(target.value.trim(), pos.value, keep.checked); });
    previewBtn.dataset.fid = "preview";
    var go = btn("Merge", "bnt-primary", function () { doMerge(); });
    go.disabled = !C.preview || S.busy;
    foot.append(btn("Close", "bnt-quiet", function () { close(); }), previewBtn, go);
    vaultList().then(function (list) {
      if (!S.dialog) return;
      list.notes.filter(function (p) { return p !== S.path; }).forEach(function (p) { var o = el("option"); o.value = p; dl.append(o); });
    }, function () {});
    if (C.preview) {
      var P = C.preview, plan = P.plan;
      out.append(el("p", null, "“" + P.target.path + "” will contain " + plan.content.length + " characters (" +
        (plan.insertEnd - plan.insertStart) + " added)."));
      if (plan.added.length) out.append(el("p", null, "Properties updated: " + plan.added.join(", ")));
      plan.notes.forEach(function (n) { out.append(el("p", "bnt-warn", n)); });
      out.append(el("p", P.keep ? null : "bnt-warn", P.keep ? "This note is kept unchanged."
        : "This note moves to the AI Brain trash (.trash/IA Brain V1) and can be restored." +
          (P.backlinks ? " " + P.backlinks + " note(s) link to it; those links will no longer resolve." : "")));
      var pre = el("pre", "bnt-pre bnt-merge");
      pre.tabIndex = 0;
      pre.setAttribute("aria-label", "Merged note preview. The added text is highlighted.");
      var c = plan.content;
      var mark = el("mark", null, c.slice(plan.insertStart, plan.insertEnd).replace(/\r\n/g, "\n"));
      pre.append(document.createTextNode(c.slice(0, plan.insertStart).replace(/\r\n/g, "\n")), mark,
        document.createTextNode(c.slice(plan.insertEnd).replace(/\r\n/g, "\n")));
      out.append(pre);
    }
  }
  async function previewMerge(targetPath, position, keep) {
    var C = S.compose;
    C.target = targetPath; C.position = position; C.keepSource = keep;
    if (!targetPath) { setStatus("Choose a note to merge into.", "error"); return; }
    if (!/\.(md|markdown)$/i.test(targetPath)) targetPath += ".md";
    S.busy = true; setStatus("Preparing preview…");
    try {
      var source = await call("read", { path: S.path });
      var target = await call("read", { path: targetPath });
      S.base = source;
      var plan = planMerge({ source: source, target: target, position: position });
      C.preview = { plan: plan, source: source, target: target, keep: keep, backlinks: (source.backlinks || []).filter(function (b) { return b.path !== target.path; }).length };
      setStatus("Review the preview, then choose Merge.");
    } catch (e) {
      C.preview = null;
      setStatus(errorText(e), "error");
    }
    S.busy = false;
    render();
  }
  async function doMerge() {
    var C = S.compose, P = C.preview;
    if (!P || S.busy) return;
    S.busy = true; setStatus("Merging…");
    try {
      var res = await runMerge(call, P.plan, P.source, P.target, P.keep);
      S.busy = false;
      destroy();
      reopenNote(res.saved.path || P.target.path);
    } catch (e) {
      S.busy = false;
      C.preview = null;
      if (e.stage === "trash") C.recovery = { kind: "merge", error: e, target: P.target };
      setStatus(errorText(e), "error");
      render();
    }
  }
  function renderRecovery(body, foot) {
    var R = S.compose.recovery, e = R.error;
    body.append(el("h3", "bnt-h3", "Partly completed"), el("p", "bnt-warn", e.message));
    var done = function (msg, path) { S.compose.recovery = null; setStatus(msg); destroy(); if (path) reopenNote(path); };
    if (R.kind === "extract") {
      body.append(el("p", null, "Choose what to do. Nothing has been deleted."));
      foot.append(
        btn("Keep both notes", "bnt-quiet", function () { done("Kept both notes.", S.path); }),
        btn("Open the new note", "bnt-quiet", function () { done("", e.created.path); }),
        btn("Move the new note to trash", "bnt-danger", async function () {
          try { await undoExtract(call, e.created); done("The new note was moved to trash.", S.path); }
          catch (x) { setStatus("Could not move it to trash: " + errorText(x) + " Both notes are kept.", "error"); }
        }));
    } else {
      body.append(el("p", null, "Choose what to do. Nothing has been deleted."));
      foot.append(
        btn("Keep both notes", "bnt-quiet", function () { done("Kept both notes.", e.saved.path); }),
        btn("Undo the merge in the target", "bnt-danger", async function () {
          try { await undoMerge(call, e.saved, e.originalTarget); done("The target note was restored.", S.path); }
          catch (x) { setStatus("Could not restore the target: " + errorText(x) + " Use version history in the editor.", "error"); }
        }));
    }
  }

  async function beforeClose() {
    if (!S.dialog) return true;
    return close();
  }

  global.BrainNoteTools = {
    open: open,
    close: close,
    beforeClose: beforeClose,
    isOpen: function () { return !!S.dialog; },
    isDirty: isDirty,
    core: Core
  };
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
