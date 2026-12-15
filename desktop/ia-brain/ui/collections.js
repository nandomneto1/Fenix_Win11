/* IA Brain V1 — Collections: note tables with saved views, and an Obsidian
 * Bases compatible viewer/editor for .base files.
 * Exposes window.BrainCollections.open() / .openBase(path) / .close() / .isOpen().
 * No network. YAML comes from the vendored ui/vendor/yaml (ISC), loaded lazily;
 * expressions use a local tokenizer/parser/evaluator (never eval). All DOM
 * content is written with textContent. Pure logic is exported for Node tests.
 */
(function (global) {
  'use strict';

  var STORAGE_PREFIX = 'brain.collections.v1:';
  var MAX_VIEWS = 50;
  var MAX_NAME = 60;
  var SORT_KEYS = ['title', 'folder', 'tags', 'size', 'path'];

  /* ------------------------------------------------------------------ */
  /* Pure helpers                                                        */
  /* ------------------------------------------------------------------ */

  function str(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }

  function normPath(p) {
    return str(p).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  }

  function folderOf(path) {
    var p = normPath(path);
    var i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
  }

  function fileName(path) {
    var p = normPath(path);
    return p.slice(p.lastIndexOf('/') + 1);
  }

  function baseName(path) {
    var n = fileName(path);
    var i = n.lastIndexOf('.');
    return i > 0 ? n.slice(0, i) : n;
  }

  function extOf(path) {
    var n = fileName(path);
    var i = n.lastIndexOf('.');
    return i > 0 ? n.slice(i + 1).toLowerCase() : '';
  }

  function normTag(t) { return str(t).trim().replace(/^#+/, '').toLowerCase(); }

  /** Build normalized rows from the host 'list' response. */
  function buildRows(list) {
    list = list && typeof list === 'object' ? list : {};
    var sizes = Object.create(null);
    (Array.isArray(list.files) ? list.files : []).forEach(function (f) {
      if (f && typeof f.path === 'string') sizes[normPath(f.path)] = Number(f.size) || 0;
    });
    var seen = Object.create(null);
    var rows = [];
    (Array.isArray(list.notes) ? list.notes : []).forEach(function (n) {
      if (!n || typeof n.path !== 'string') return;
      var path = normPath(n.path);
      if (!path || seen[path]) return;
      seen[path] = true;
      var tags = [];
      var tagSeen = Object.create(null);
      (Array.isArray(n.tags) ? n.tags : []).forEach(function (t) {
        var display = str(t).trim().replace(/^#+/, '');
        var key = display.toLowerCase();
        if (display && !tagSeen[key]) { tagSeen[key] = true; tags.push(display); }
      });
      var title = str(n.title).trim() || baseName(path);
      rows.push({
        path: path,
        title: title,
        folder: folderOf(path),
        tags: tags,
        size: Object.prototype.hasOwnProperty.call(sizes, path) ? sizes[path] : null
      });
    });
    return rows;
  }

  function collectFolders(list, rows) {
    var set = Object.create(null);
    (Array.isArray(list && list.folders) ? list.folders : []).forEach(function (f) {
      var p = normPath(f); if (p) set[p] = true;
    });
    rows.forEach(function (r) {
      var parts = r.folder ? r.folder.split('/') : [];
      for (var i = 1; i <= parts.length; i++) set[parts.slice(0, i).join('/')] = true;
    });
    return Object.keys(set).sort(compareText);
  }

  function collectTags(rows) {
    var map = Object.create(null);
    rows.forEach(function (r) {
      r.tags.forEach(function (t) {
        var k = t.toLowerCase();
        if (!map[k]) map[k] = { tag: t, count: 0 };
        map[k].count++;
      });
    });
    return Object.keys(map).sort(compareText).map(function (k) { return map[k]; });
  }

  var collator = (typeof Intl !== 'undefined' && Intl.Collator)
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }) : null;
  function compareText(a, b) {
    a = str(a); b = str(b);
    if (collator) return collator.compare(a, b);
    a = a.toLowerCase(); b = b.toLowerCase();
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /** Tag match: "a" matches "a" and nested "a/b" (case-insensitive). */
  function tagMatches(rowTags, wanted) {
    var w = normTag(wanted);
    if (!w) return true;
    for (var i = 0; i < rowTags.length; i++) {
      var t = normTag(rowTags[i]);
      if (t === w || t.indexOf(w + '/') === 0) return true;
    }
    return false;
  }

  function inFolder(rowFolder, dir, includeSub) {
    var d = normPath(dir);
    if (dir == null || dir === '*') return true;
    if (!includeSub) return rowFolder === d;
    if (d === '') return true;
    return rowFolder === d || rowFolder.indexOf(d + '/') === 0;
  }

  /** Normalize a view-like object to a safe shape. */
  function normalizeView(v) {
    v = v && typeof v === 'object' ? v : {};
    var sortKey = SORT_KEYS.indexOf(v.sortKey) >= 0 ? v.sortKey : 'title';
    return {
      name: str(v.name).trim().slice(0, MAX_NAME),
      title: str(v.title).slice(0, 200),
      tag: str(v.tag).slice(0, 200),
      dir: v.dir === null || v.dir === undefined || v.dir === '*' ? '*' : normPath(v.dir),
      sub: v.sub !== false,
      sortKey: sortKey,
      sortDir: v.sortDir === 'desc' ? 'desc' : 'asc'
    };
  }

  function defaultView() { return normalizeView({ name: '' }); }

  function filterRows(rows, view) {
    var v = normalizeView(view);
    var q = v.title.trim().toLowerCase();
    return rows.filter(function (r) {
      if (q && r.title.toLowerCase().indexOf(q) < 0) return false;
      if (v.tag && !tagMatches(r.tags, v.tag)) return false;
      if (!inFolder(r.folder, v.dir, v.sub)) return false;
      return true;
    });
  }

  function sortValue(r, key) {
    switch (key) {
      case 'folder': return r.folder;
      case 'tags': return r.tags.join(', ');
      case 'size': return r.size;
      case 'path': return r.path;
      default: return r.title;
    }
  }

  function compareRows(a, b, key, dir) {
    var av = sortValue(a, key), bv = sortValue(b, key), c;
    if (key === 'size') {
      // Unknown sizes always sort last regardless of direction.
      if (av == null && bv == null) c = 0;
      else if (av == null) return 1;
      else if (bv == null) return -1;
      else c = av - bv;
    } else {
      // Empty values (no folder / no tags) sort last regardless of direction.
      if (!av && bv) return 1;
      if (av && !bv) return -1;
      c = compareText(av, bv);
    }
    if (dir === 'desc') c = -c;
    return c || compareText(a.path, b.path);
  }

  function sortRows(rows, key, dir) {
    return rows.slice().sort(function (a, b) { return compareRows(a, b, key, dir); });
  }

  /* ---------------------------- Storage ----------------------------- */

  function storageKey(root) { return STORAGE_PREFIX + normPath(str(root)).toLowerCase(); }

  function parseStore(text) {
    var out = { views: [], active: '' };
    if (!text) return out;
    var data;
    try { data = JSON.parse(text); } catch (e) { return out; }
    if (!data || typeof data !== 'object') return out;
    var names = Object.create(null);
    (Array.isArray(data.views) ? data.views : []).forEach(function (v) {
      var nv = normalizeView(v);
      var k = nv.name.toLowerCase();
      if (nv.name && !names[k] && out.views.length < MAX_VIEWS) { names[k] = true; out.views.push(nv); }
    });
    if (typeof data.active === 'string' && names[data.active.toLowerCase()]) out.active = data.active;
    return out;
  }

  function serializeStore(store) {
    return JSON.stringify({ version: 1, active: store.active || '', views: store.views.map(normalizeView) });
  }

  function upsertView(views, view) {
    var nv = normalizeView(view);
    if (!nv.name) throw new Error('A view needs a name.');
    var out = views.slice();
    var k = nv.name.toLowerCase();
    var idx = -1;
    for (var i = 0; i < out.length; i++) if (out[i].name.toLowerCase() === k) { idx = i; break; }
    if (idx >= 0) out[idx] = nv;
    else {
      if (out.length >= MAX_VIEWS) throw new Error('At most ' + MAX_VIEWS + ' views can be saved.');
      out.push(nv);
    }
    out.sort(function (a, b) { return compareText(a.name, b.name); });
    return out;
  }

  function removeView(views, name) {
    var k = str(name).toLowerCase();
    return views.filter(function (v) { return v.name.toLowerCase() !== k; });
  }

  function sameQuery(a, b) {
    a = normalizeView(a); b = normalizeView(b);
    return a.title === b.title && a.tag === b.tag && a.dir === b.dir && a.sub === b.sub &&
      a.sortKey === b.sortKey && a.sortDir === b.sortDir;
  }

  /* ------------------------------------------------------------------ */
  /* Minimal YAML subset (for Obsidian .base files)                      */
  /* Supports: block mappings, block sequences, "- key: v" items,        */
  /* plain / 'single' / "double" scalars, flow lists [a, "b"], flow maps */
  /* are NOT supported, | and > block scalars (basic), # comments.       */
  /* ------------------------------------------------------------------ */

  function stripComment(line) {
    var q = null;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (q) {
        if (c === '\\' && q === '"') { i++; continue; }
        if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        q = c;
      } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i).replace(/\s+$/, '');
      }
    }
    return line.replace(/\s+$/, '');
  }

  function YamlError(msg, lineNo) {
    var e = new Error(msg + (lineNo ? ' (line ' + lineNo + ')' : ''));
    e.name = 'YamlError';
    return e;
  }

  function splitFlow(inner, lineNo) {
    var parts = [], cur = '', q = null, depth = 0;
    for (var i = 0; i < inner.length; i++) {
      var c = inner[i];
      if (q) {
        cur += c;
        if (c === '\\' && q === '"' && i + 1 < inner.length) { cur += inner[++i]; continue; }
        if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'") { q = c; cur += c; continue; }
      if (c === '[' || c === '(' || c === '{') depth++;
      if (c === ']' || c === ')' || c === '}') depth--;
      if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (q || depth !== 0) throw YamlError('Unbalanced flow sequence', lineNo);
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  function parseScalar(text, lineNo) {
    var t = text.trim();
    if (t === '' || t === '~' || t === 'null') return null;
    if (t[0] === '"') {
      if (t[t.length - 1] !== '"' || t.length < 2) throw YamlError('Unterminated string', lineNo);
      try { return JSON.parse(t.replace(/\t/g, '\\t')); } catch (e) { throw YamlError('Invalid string', lineNo); }
    }
    if (t[0] === "'") {
      if (t[t.length - 1] !== "'" || t.length < 2) throw YamlError('Unterminated string', lineNo);
      return t.slice(1, -1).replace(/''/g, "'");
    }
    if (t[0] === '[') {
      if (t[t.length - 1] !== ']') throw YamlError('Unterminated flow sequence', lineNo);
      return splitFlow(t.slice(1, -1), lineNo).map(function (p) { return parseScalar(p, lineNo); });
    }
    if (t[0] === '{') throw YamlError('Flow mappings are not supported', lineNo);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t;
  }

  /** Find "key:" separator outside quotes; returns index of ':' or -1. */
  function findColon(text) {
    var q = null;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) { if (c === '\\' && q === '"') { i++; continue; } if (c === q) q = null; continue; }
      if ((c === '"' || c === "'") && i === 0) { q = c; continue; }
      if (c === ':' && (i + 1 === text.length || text[i + 1] === ' ')) return i;
      if (c === '(' ) return -1; // expressions like file.hasTag("a: b") are scalars
    }
    return -1;
  }

  function parseYaml(src) {
    var raw = str(src).replace(/\r\n?/g, '\n').split('\n');
    var lines = [];
    for (var i = 0; i < raw.length; i++) {
      if (/^\t/.test(raw[i]) || /^ *\t/.test(raw[i])) throw YamlError('Tabs are not allowed for indentation', i + 1);
      var s = stripComment(raw[i]);
      if (!s.trim()) { lines.push({ blank: true, raw: raw[i], no: i + 1 }); continue; }
      if (/^(---|\.\.\.)\s*$/.test(s)) continue;
      var ind = s.match(/^ */)[0].length;
      lines.push({ indent: ind, text: s.slice(ind), raw: raw[i], no: i + 1 });
    }
    var pos = 0;

    function skipBlank() { while (pos < lines.length && lines[pos].blank) pos++; }

    function blockScalar(style, parentIndent) {
      var out = [], minInd = null;
      while (pos < lines.length) {
        var L = lines[pos];
        if (L.blank) { out.push(''); pos++; continue; }
        if (L.indent <= parentIndent) break;
        var rawInd = L.raw.match(/^ */)[0].length;
        if (minInd === null) minInd = rawInd;
        out.push(L.raw.slice(Math.min(minInd, rawInd)).replace(/\s+$/, ''));
        pos++;
      }
      while (out.length && out[out.length - 1] === '') out.pop();
      return style === '>' ? out.join(' ').replace(/ {2,}/g, ' ') : out.join('\n');
    }

    function valueAfter(rest, indent, lineNo) {
      var r = rest.trim();
      if (r === '|' || r === '|-' || r === '>' || r === '>-') return blockScalar(r[0], indent);
      if (r === '') {
        skipBlank();
        if (pos < lines.length && (lines[pos].indent > indent ||
            (lines[pos].indent === indent && /^- |^-$/.test(lines[pos].text)))) {
          return parseNode(lines[pos].indent);
        }
        return null;
      }
      return parseScalar(r, lineNo);
    }

    function parseNode(indent) {
      skipBlank();
      if (pos >= lines.length) return null;
      var L = lines[pos];
      if (/^- |^-$/.test(L.text)) return parseSeq(L.indent);
      return parseMap(L.indent);
    }

    function parseSeq(indent) {
      var arr = [];
      while (true) {
        skipBlank();
        if (pos >= lines.length) break;
        var L = lines[pos];
        if (L.indent < indent) break;
        if (L.indent > indent) throw YamlError('Unexpected indentation', L.no);
        if (!/^- |^-$/.test(L.text)) break;
        var rest = L.text.slice(1);
        var off = rest.match(/^ */)[0].length;
        var content = rest.slice(off);
        if (!content) { pos++; arr.push(valueAfter('', indent, L.no)); continue; }
        var itemIndent = indent + 1 + off;
        if (/^- |^-$/.test(content) || findColon(content) >= 0) {
          // Re-enter this line as a nested block at the item column.
          lines[pos] = { indent: itemIndent, text: content, raw: L.raw, no: L.no };
          arr.push(parseNode(itemIndent));
        } else {
          pos++;
          var r = content.trim();
          arr.push(r === '|' || r === '|-' || r === '>' || r === '>-' ? blockScalar(r[0], indent) : parseScalar(content, L.no));
        }
      }
      return arr;
    }

    function parseMap(indent) {
      var obj = {};
      while (true) {
        skipBlank();
        if (pos >= lines.length) break;
        var L = lines[pos];
        if (L.indent < indent) break;
        if (L.indent > indent) throw YamlError('Unexpected indentation', L.no);
        if (/^- |^-$/.test(L.text)) break;
        var ci = findColon(L.text);
        if (ci < 0) throw YamlError('Expected "key: value"', L.no);
        var key = parseScalar(L.text.slice(0, ci), L.no);
        key = key === null ? '' : String(key);
        pos++;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') { valueAfter(L.text.slice(ci + 1), indent, L.no); continue; }
        obj[key] = valueAfter(L.text.slice(ci + 1), indent, L.no);
      }
      return obj;
    }

    var result = parseNode(0);
    skipBlank();
    if (pos < lines.length) throw YamlError('Unexpected content', lines[pos].no);
    return result;
  }

  /* ================================================================== */
  /* Bases engine                                                        */
  /* YAML (vendored `yaml` library, with the subset parser above as a    */
  /* read-only fallback), a safe expression language (tokenizer + Pratt  */
  /* parser + tree-walking evaluator; no eval), formulas with cycle      */
  /* detection, filters with lazy front-matter reads, multi-key sort,    */
  /* grouping, summaries and lossless structured edits.                  */
  /* ================================================================== */

  var YAML_LIB = null;
  if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
    try { YAML_LIB = require('./vendor/yaml/yaml.js'); } catch (e) { YAML_LIB = null; }
  }
  function yamlLib() { return YAML_LIB || (global && global.BrainYAML) || null; }
  function setYamlLib(lib) { YAML_LIB = lib || null; }

  function errText(e) { return (e && e.message) ? String(e.message) : String(e || 'Unknown error'); }

  /** Null-prototype lookup table (so names like "constructor" never resolve). */
  function dict(o) { var d = Object.create(null); Object.keys(o).forEach(function (k) { d[k] = o[k]; }); return d; }

  var hasOwn = function (o, k) { return o != null && Object.prototype.hasOwnProperty.call(o, k); };
  var BAD_KEYS = { '__proto__': 1, 'constructor': 1, 'prototype': 1 };
  var MAX_EXPR = 4000, MAX_DEPTH = 60, MAX_BASE_CHARS = 1024 * 1024, MAX_LIST = 100000, MAX_STR = 200000;
  var MAX_NOTE_BYTES = 4 * 1024 * 1024;

  /* --------------------------- Value types -------------------------- */

  function BDate(ms, hasTime) { this.ms = ms; this.hasTime = !!hasTime; }
  function BDuration(months, ms) { this.months = months || 0; this.ms = ms || 0; }
  function BLink(path, display, target) { this.path = path || null; this.display = display || ''; this.target = target || path || ''; }
  function BFile(row) { this.row = row; }
  function BRegex(re) { this.re = re; }
  function BThis(row) { this.row = row; }
  var FORMULA_NS = { formulaNamespace: true };
  var NOTE_NS = { noteNamespace: true };
  // Control-flow signals (never shown to users).
  var NEED = { signal: 'need-content' };      // row content not loaded yet
  var SKIPPED = { signal: 'skipped-content' };  // row content deliberately not read (read cap)

  function ExprError(msg, pos) {
    var e = new Error(msg);
    e.name = 'ExprError';
    if (typeof pos === 'number') e.pos = pos;
    return e;
  }

  function cleanValue(v, depth) {
    depth = depth || 0;
    if (depth > 40 || v == null) return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : new BDate(v.getTime(), true);
    if (Array.isArray(v)) return v.slice(0, MAX_LIST).map(function (x) { return cleanValue(x, depth + 1); });
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'object') {
      if (v instanceof BDate || v instanceof BDuration || v instanceof BLink) return v;
      var o = {};
      var keys = typeof Map !== 'undefined' && v instanceof Map ? Array.from(v.keys()) : Object.keys(v);
      keys.forEach(function (k) {
        var ks = str(k);
        if (BAD_KEYS[ks]) return;
        o[ks] = cleanValue(v instanceof Map ? v.get(k) : v[k], depth + 1);
      });
      return o;
    }
    return null;
  }

  function typeName(v) {
    if (v == null) return 'null';
    if (Array.isArray(v)) return 'list';
    if (v instanceof BDate) return 'date';
    if (v instanceof BDuration) return 'duration';
    if (v instanceof BLink) return 'link';
    if (v instanceof BFile) return 'file';
    if (v instanceof BRegex) return 'regex';
    if (typeof v === 'object') return 'object';
    return typeof v; // string, number, boolean
  }

  function isEmptyValue(v) {
    if (v == null || v === '') return true;
    if (Array.isArray(v)) return v.length === 0;
    if (typeName(v) === 'object') return Object.keys(v).length === 0;
    return false;
  }

  function truthy(v) {
    if (v == null) return false;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0 && !isNaN(v);
    if (typeof v === 'string') return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeName(v) === 'object') return Object.keys(v).length > 0;
    if (v instanceof BFile) return !!v.row;
    return true;
  }

  /* ----------------------------- Dates ------------------------------ */

  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/;
  function parseDateString(s) {
    var m = DATE_RE.exec(str(s).trim());
    if (!m) return null;
    var y = +m[1], mo = +m[2] - 1, d = +m[3];
    var h = m[4] ? +m[4] : 0, mi = m[5] ? +m[5] : 0, se = m[6] ? +m[6] : 0;
    var ms = m[7] ? +(m[7] + '00').slice(0, 3) : 0;
    if (mo > 11 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
    var t;
    if (m[8]) {
      t = Date.UTC(y, mo, d, h, mi, se, ms);
      if (m[8] !== 'Z') {
        var sign = m[8][0] === '-' ? -1 : 1, off = m[8].slice(1).replace(':', '');
        t -= sign * (+off.slice(0, 2) * 60 + +off.slice(2)) * 60000;
      }
    } else {
      t = new Date(y, mo, d, h, mi, se, ms).getTime();
    }
    var chk = new Date(t);
    if (!m[8] && chk.getDate() !== d) return null; // e.g. 2025-02-30
    return new BDate(t, !!m[4]);
  }

  function asDate(v) {
    if (v instanceof BDate) return v;
    if (typeof v === 'string') return parseDateString(v);
    return null;
  }

  function startOfDay(ms) { var d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }

  var DUR_UNITS = [
    [/^(?:years?|yrs?|y)$/, 'M', 12], [/^(?:months?|mo|M)$/, 'M', 1], [/^(?:weeks?|wks?|w)$/, 'ms', 604800000],
    [/^(?:days?|d)$/, 'ms', 86400000], [/^(?:hours?|hrs?|h)$/, 'ms', 3600000], [/^(?:minutes?|mins?|m)$/, 'ms', 60000],
    [/^(?:seconds?|secs?|s)$/, 'ms', 1000], [/^(?:milliseconds?|ms)$/, 'ms', 1]
  ];
  function parseDuration(s) {
    var t = str(s).trim();
    if (!t) return null;
    var re = /([+-]?\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*,?\s*/g, m, pos = 0, months = 0, ms = 0, any = false;
    while ((m = re.exec(t)) && m.index === pos) {
      pos = re.lastIndex;
      var n = +m[1], unit = m[2], found = false;
      for (var i = 0; i < DUR_UNITS.length; i++) {
        var u = DUR_UNITS[i];
        // "M" (month) and "m" (minute) are case-sensitive; other units are not.
        var ok = unit === 'M' || unit === 'm' ? u[0].test(unit) : u[0].test(unit.toLowerCase());
        if (ok) { if (u[1] === 'M') months += n * u[2]; else ms += n * u[2]; found = true; break; }
      }
      if (!found) return null;
      any = true;
    }
    if (!any || pos !== t.length) return null;
    return new BDuration(months, ms);
  }

  function addDuration(date, dur, sign) {
    var d = new Date(date.ms);
    if (dur.months) {
      var whole = Math.trunc(dur.months * sign);
      var day = d.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + whole);
      var last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      d.setDate(Math.min(day, last));
    }
    return new BDate(d.getTime() + sign * dur.ms, date.hasTime || dur.ms % 86400000 !== 0);
  }

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  function pad(n, w) { n = String(n); while (n.length < (w || 2)) n = '0' + n; return n; }
  function formatDate(date, fmt) {
    var d = new Date(date.ms);
    return str(fmt).replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|Do|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|SSS|A|a|X|x/g, function (tok, lit) {
      if (lit !== undefined) return lit;
      var h = d.getHours();
      switch (tok) {
        case 'YYYY': return pad(d.getFullYear(), 4);
        case 'YY': return pad(d.getFullYear() % 100);
        case 'MMMM': return MONTHS[d.getMonth()];
        case 'MMM': return MONTHS[d.getMonth()].slice(0, 3);
        case 'MM': return pad(d.getMonth() + 1);
        case 'M': return String(d.getMonth() + 1);
        case 'DD': return pad(d.getDate());
        case 'Do': var n = d.getDate(), s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]);
        case 'D': return String(d.getDate());
        case 'dddd': return DAYS[d.getDay()];
        case 'ddd': return DAYS[d.getDay()].slice(0, 3);
        case 'HH': return pad(h);
        case 'H': return String(h);
        case 'hh': return pad(h % 12 || 12);
        case 'h': return String(h % 12 || 12);
        case 'mm': return pad(d.getMinutes());
        case 'm': return String(d.getMinutes());
        case 'ss': return pad(d.getSeconds());
        case 's': return String(d.getSeconds());
        case 'SSS': return pad(d.getMilliseconds(), 3);
        case 'A': return h < 12 ? 'AM' : 'PM';
        case 'a': return h < 12 ? 'am' : 'pm';
        case 'X': return String(Math.floor(date.ms / 1000));
        default: return String(date.ms);
      }
    });
  }

  function relativeDate(date, now) {
    var diff = date.ms - now, abs = Math.abs(diff), unit, n;
    if (abs < 45000) return 'just now';
    var steps = [[60000, 'minute'], [3600000, 'hour'], [86400000, 'day'], [2629800000, 'month'], [31557600000, 'year']];
    if (abs < 2700000) { n = Math.round(abs / 60000); unit = 'minute'; }
    else if (abs < 79200000) { n = Math.round(abs / 3600000); unit = 'hour'; }
    else if (abs < 2160000000) { n = Math.round(abs / 86400000); unit = 'day'; }
    else if (abs < 29808000000) { n = Math.round(abs / steps[3][0]); unit = 'month'; }
    else { n = Math.round(abs / steps[4][0]); unit = 'year'; }
    var t = n + ' ' + unit + (n === 1 ? '' : 's');
    return diff < 0 ? t + ' ago' : 'in ' + t;
  }

  function fmtNumber(n) {
    if (!isFinite(n)) return String(n);
    if (Number.isInteger(n)) return String(n);
    return String(parseFloat(n.toPrecision(12)));
  }

  function durationText(d) {
    var parts = [], ms = Math.abs(d.ms), sign = d.ms < 0 || d.months < 0 ? '-' : '';
    var mo = Math.abs(d.months);
    if (mo >= 12) { parts.push(Math.floor(mo / 12) + 'y'); mo %= 12; }
    if (mo) parts.push(fmtNumber(mo) + 'M');
    [[86400000, 'd'], [3600000, 'h'], [60000, 'm'], [1000, 's']].forEach(function (u) {
      if (ms >= u[0]) { parts.push(Math.floor(ms / u[0]) + u[1]); ms %= u[0]; }
    });
    if (ms) parts.push(Math.round(ms) + 'ms');
    return parts.length ? sign + parts.join(' ') : '0s';
  }

  /** Plain display text for any value. */
  function toText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return fmtNumber(v);
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (Array.isArray(v)) return v.map(toText).join(', ');
    if (v instanceof BDate) return formatDate(v, v.hasTime ? 'YYYY-MM-DD HH:mm' : 'YYYY-MM-DD');
    if (v instanceof BDuration) return durationText(v);
    if (v instanceof BLink) { var lp = v.path || v.target; return v.display || (/\.md$/i.test(lp) ? baseName(lp) : fileName(lp)) || v.target; }
    if (v instanceof BFile) return v.row ? baseName(v.row.path) : '';
    if (v instanceof BRegex) return String(v.re);
    if (v === FORMULA_NS || v === NOTE_NS || v instanceof BThis) return '';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).map(function (k) { return k + ': ' + toText(v[k]); }).join(', ') + '}';
    }
    return String(v);
  }

  /* ---------------------------- Tokenizer --------------------------- */

  var PUNCT2 = ['==', '!=', '>=', '<=', '&&', '||'];
  var PUNCT1 = '()[]{},.!+-*/%<>:';

  function tokenize(src) {
    var toks = [], i = 0, n = src.length;
    function operandBefore() {
      var t = toks[toks.length - 1];
      if (!t) return false;
      return t.type === 'num' || t.type === 'str' || t.type === 'ident' || t.type === 'regex' ||
        (t.type === 'punct' && (t.v === ')' || t.v === ']' || t.v === '}'));
    }
    while (i < n) {
      var c = src[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
      var start = i, m;
      if (c >= '0' && c <= '9') {
        m = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
        toks.push({ type: 'num', v: Number(m[0]), pos: start }); i += m[0].length; continue;
      }
      if (/[A-Za-z_$À-￿]/.test(c)) {
        m = /^[A-Za-z_$À-￿][\w$À-￿]*/.exec(src.slice(i));
        toks.push({ type: 'ident', v: m[0], pos: start }); i += m[0].length; continue;
      }
      if (c === '"' || c === "'") {
        var j = i + 1, out = '', closed = false;
        while (j < n) {
          var ch = src[j];
          if (ch === c) { closed = true; break; }
          if (ch === '\\') {
            var e = src[j + 1];
            if (e === undefined) break;
            j += 2;
            if (e === 'n') out += '\n';
            else if (e === 't') out += '\t';
            else if (e === 'r') out += '\r';
            else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(j, j + 4))) { out += String.fromCharCode(parseInt(src.slice(j, j + 4), 16)); j += 4; }
            else out += e;
            continue;
          }
          out += ch; j++;
        }
        if (!closed) throw ExprError('Unterminated string', start);
        toks.push({ type: 'str', v: out, pos: start }); i = j + 1; continue;
      }
      if (c === '/' && !operandBefore()) {
        var k = i + 1, inClass = false, body = '';
        while (k < n) {
          var rc = src[k];
          if (rc === '\\') { body += rc + (src[k + 1] || ''); k += 2; continue; }
          if (rc === '[') inClass = true; else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) break;
          else if (rc === '\n') break;
          body += rc; k++;
        }
        if (src[k] !== '/') throw ExprError('Unterminated regular expression', start);
        var fm = /^[gimsuy]*/.exec(src.slice(k + 1))[0];
        if (body.length > 500) throw ExprError('Regular expression is too long', start);
        toks.push({ type: 'regex', v: body, flags: fm, pos: start }); i = k + 1 + fm.length; continue;
      }
      var two = src.substr(i, 2);
      if (PUNCT2.indexOf(two) >= 0) { toks.push({ type: 'punct', v: two, pos: start }); i += 2; continue; }
      if (PUNCT1.indexOf(c) >= 0) { toks.push({ type: 'punct', v: c, pos: start }); i++; continue; }
      if (c === '=') throw ExprError('Use "==" to compare values', start);
      if (c === '&' || c === '|') throw ExprError('Use "' + c + c + '" for logical operators', start);
      throw ExprError('Unexpected character "' + c + '"', start);
    }
    return toks;
  }

  /* ----------------------------- Parser ----------------------------- */

  var BIN_PREC = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };

  /** Parse an expression string into an AST. Throws ExprError with .pos. */
  function parseExpression(src) {
    src = str(src);
    if (src.length > MAX_EXPR) throw ExprError('Expression is longer than ' + MAX_EXPR + ' characters', 0);
    var toks = tokenize(src), p = 0, depth = 0;
    if (!toks.length) throw ExprError('Empty expression', 0);
    function here() { return toks[p] ? toks[p].pos : src.length; }
    function isP(v) { var t = toks[p]; return !!t && t.type === 'punct' && t.v === v; }
    function expect(v) { if (!isP(v)) throw ExprError('Expected "' + v + '"', here()); p++; }
    function enter() { if (++depth > MAX_DEPTH) throw ExprError('Expression is nested too deeply', here()); }
    function list(close) {
      var items = [];
      if (!isP(close)) {
        do { items.push(parseBin(1)); } while (isP(',') && ++p);
      }
      expect(close);
      return items;
    }
    function parseBin(minPrec) {
      enter();
      var left = parseUnary();
      for (;;) {
        var t = toks[p];
        if (!t || t.type !== 'punct' || !BIN_PREC[t.v] || BIN_PREC[t.v] < minPrec) break;
        p++;
        left = { t: 'bin', op: t.v, a: left, b: parseBin(BIN_PREC[t.v] + 1), pos: t.pos };
      }
      depth--;
      return left;
    }
    function parseUnary() {
      if (isP('!') || isP('-') || isP('+')) {
        var t = toks[p++];
        enter();
        var a = parseUnary();
        depth--;
        return { t: 'un', op: t.v, a: a, pos: t.pos };
      }
      return parsePostfix(parsePrimary());
    }
    function parsePrimary() {
      var t = toks[p];
      if (!t) throw ExprError('Unexpected end of expression', src.length);
      p++;
      if (t.type === 'num' || t.type === 'str') return { t: 'lit', v: t.v, pos: t.pos };
      if (t.type === 'regex') return { t: 'regex', src: t.v, flags: t.flags, pos: t.pos };
      if (t.type === 'ident') {
        if (t.v === 'true') return { t: 'lit', v: true, pos: t.pos };
        if (t.v === 'false') return { t: 'lit', v: false, pos: t.pos };
        if (t.v === 'null') return { t: 'lit', v: null, pos: t.pos };
        return { t: 'id', name: t.v, pos: t.pos };
      }
      if (t.v === '(') { var e = parseBin(1); expect(')'); return e; }
      if (t.v === '[') return { t: 'list', items: list(']'), pos: t.pos };
      if (t.v === '{') {
        var entries = [];
        if (!isP('}')) {
          do {
            var kt = toks[p];
            if (!kt || (kt.type !== 'ident' && kt.type !== 'str')) throw ExprError('Expected an object key', here());
            p++;
            expect(':');
            entries.push({ k: kt.v, v: parseBin(1) });
          } while (isP(',') && ++p);
        }
        expect('}');
        return { t: 'obj', entries: entries, pos: t.pos };
      }
      throw ExprError('Unexpected "' + t.v + '"', t.pos);
    }
    function parsePostfix(e) {
      for (;;) {
        if (isP('.')) {
          p++;
          var t = toks[p];
          if (!t || t.type !== 'ident') throw ExprError('Expected a property name after "."', here());
          p++;
          e = { t: 'mem', o: e, name: t.v, pos: t.pos };
        } else if (isP('[')) {
          var ip = here(); p++;
          var idx = parseBin(1);
          expect(']');
          e = { t: 'idx', o: e, i: idx, pos: ip };
        } else if (isP('(')) {
          var cp = here(); p++;
          e = { t: 'call', f: e, args: list(')'), pos: cp };
        } else return e;
      }
    }
    var ast = parseBin(1);
    if (p < toks.length) throw ExprError('Unexpected "' + (toks[p].type === 'str' ? '"' + toks[p].v + '"' : toks[p].v) + '"', toks[p].pos);
    return ast;
  }

  /* ------------------------ Function catalog ------------------------ */

  var GLOBAL_FUNCS = dict({ 'if': 1, date: 1, duration: 1, now: 1, today: 1, number: 1, list: 1, link: 1, file: 1, max: 1, min: 1, escapeHTML: 1, html: 1, image: 1, icon: 1 });
  var TEXT_ONLY_FUNCS = dict({ html: 'rendered as plain text', image: 'shown as its text value (images are not rendered)', icon: 'shown as its text value (icons are not rendered)' });
  var METHODS = dict({
    any: { isTruthy: 1, isType: 1, toString: 1, isEmpty: 1 },
    string: { contains: 1, containsAll: 1, containsAny: 1, startsWith: 1, endsWith: 1, lower: 1, upper: 1, title: 1, trim: 1, replace: 1, repeat: 1, reverse: 1, slice: 1, split: 1, matches: 1 },
    number: { abs: 1, ceil: 1, floor: 1, round: 1, toFixed: 1 },
    date: { date: 1, time: 1, format: 1, relative: 1 },
    list: { contains: 1, containsAll: 1, containsAny: 1, filter: 1, map: 1, reduce: 1, flat: 1, join: 1, reverse: 1, sort: 1, unique: 1, slice: 1, sum: 1, mean: 1, average: 1, median: 1, min: 1, max: 1, first: 1, last: 1 },
    link: { asFile: 1 },
    file: { asLink: 1, hasLink: 1, hasProperty: 1, hasTag: 1, inFolder: 1 },
    object: { keys: 1, values: 1 },
    regex: { matches: 1 }
  });;
  var ALL_METHODS = Object.create(null);
  Object.keys(METHODS).forEach(function (t) { METHODS[t] = dict(METHODS[t]); Object.keys(METHODS[t]).forEach(function (m) { ALL_METHODS[m] = 1; }); });
  var LAZY_METHODS = dict({ filter: 1, map: 1, reduce: 1 });
  var FILE_FIELDS = dict({ name: 1, basename: 1, path: 1, folder: 1, ext: 1, size: 1, ctime: 1, mtime: 1, tags: 1, links: 1, backlinks: 1, embeds: 1, properties: 1, file: 1 });
  var CONTENT_FILE_FIELDS = dict({ links: 1, backlinks: 1, embeds: 1, properties: 1 });
  var UNAVAILABLE_FILE_FIELDS = dict({ ctime: 'creation time', mtime: 'modification time' });
  var LOCAL_NAMES = dict({ value: 1, index: 1, acc: 1 });

  function newInfo() { return { content: false, formulas: [], dynamicFormula: false, unknown: [], unavailable: [], textOnly: [], usesThis: false }; }
  function pushU(arr, v) { if (arr.indexOf(v) < 0) arr.push(v); }

  /** Static analysis: what an expression needs and which parts are unsupported. */
  function analyze(ast, info, scope) {
    info = info || newInfo();
    scope = scope || {};
    (function walk(n, sc) {
      if (!n) return;
      switch (n.t) {
        case 'lit': case 'regex': return;
        case 'id':
          if (hasOwn(sc, n.name)) return;
          if (n.name === 'file') return;
          if (n.name === 'formula') { info.dynamicFormula = true; return; }
          if (n.name === 'this') { info.usesThis = true; return; }
          info.content = true; // note / bare front-matter property
          return;
        case 'mem':
          if (n.o.t === 'id' && !hasOwn(sc, n.o.name)) {
            if (n.o.name === 'file') {
              if (CONTENT_FILE_FIELDS[n.name]) info.content = true;
              if (UNAVAILABLE_FILE_FIELDS[n.name]) pushU(info.unavailable, 'file.' + n.name);
              if (!FILE_FIELDS[n.name] && !METHODS.file[n.name]) pushU(info.unknown, 'file.' + n.name);
              return;
            }
            if (n.o.name === 'formula') { pushU(info.formulas, n.name); return; }
          }
          walk(n.o, sc);
          return;
        case 'idx':
          if (n.o.t === 'id' && n.o.name === 'formula' && !hasOwn(sc, 'formula') && n.i.t === 'lit' && typeof n.i.v === 'string') {
            pushU(info.formulas, n.i.v); return;
          }
          walk(n.o, sc); walk(n.i, sc);
          return;
        case 'call':
          if (n.f.t === 'id' && !hasOwn(sc, n.f.name)) {
            if (!GLOBAL_FUNCS[n.f.name]) pushU(info.unknown, n.f.name + '()');
            if (TEXT_ONLY_FUNCS[n.f.name]) pushU(info.textOnly, n.f.name + '()');
            if (n.f.name === 'file' || n.f.name === 'link') info.content = info.content; // resolved via listing
            n.args.forEach(function (a) { walk(a, sc); });
            return;
          }
          if (n.f.t === 'mem') {
            var m = n.f.name;
            if (!ALL_METHODS[m]) pushU(info.unknown, '.' + m + '()');
            if (n.f.o.t === 'id' && n.f.o.name === 'file' && !hasOwn(sc, 'file')) {
              if (m === 'hasProperty' || m === 'hasLink') info.content = true;
              if (!METHODS.file[m] && !METHODS.any[m]) pushU(info.unknown, 'file.' + m + '()');
            } else walk(n.f.o, sc);
            var inner = sc;
            if (LAZY_METHODS[m]) { inner = Object.create(null); Object.keys(sc).forEach(function (k) { inner[k] = 1; }); inner.value = 1; inner.index = 1; inner.acc = 1; }
            n.args.forEach(function (a) { walk(a, inner); });
            return;
          }
          pushU(info.unknown, 'calling a non-function value');
          walk(n.f, sc);
          n.args.forEach(function (a) { walk(a, sc); });
          return;
        case 'un': walk(n.a, sc); return;
        case 'bin': walk(n.a, sc); walk(n.b, sc); return;
        case 'list': n.items.forEach(function (x) { walk(x, sc); }); return;
        case 'obj': n.entries.forEach(function (x) { walk(x.v, sc); }); return;
      }
    })(ast, scope);
    return info;
  }

  /* ---------------------------- Evaluator --------------------------- */

  /**
   * Row evaluation context.
   * env: { content(row) -> entry|null|'skipped', resolve(target) -> path|null, rowByPath(path) -> row|null, now }
   */
  function makeCtx(model, row, env, locals) {
    return { model: model, row: row, env: env, locals: locals || null, stack: [], memo: Object.create(null), now: env && env.now != null ? env.now : Date.now() };
  }
  function withLocals(c, locals) {
    return { model: c.model, row: c.row, env: c.env, locals: locals, stack: c.stack, memo: c.memo, now: c.now };
  }

  function contentOf(c, row) {
    row = row || c.row;
    if (!row) return null;
    if (row.isNote === false) return EMPTY_ENTRY;
    var e = c.env && c.env.content ? c.env.content(row) : null;
    if (e === 'skipped') throw SKIPPED;
    if (!e) throw NEED;
    return e;
  }
  var EMPTY_ENTRY = { fm: {}, links: [], backlinks: [], embeds: [] };

  function noteProp(c, name) {
    var e = contentOf(c);
    var fm = e.fm || {};
    if (hasOwn(fm, name)) return fm[name];
    var lower = name.toLowerCase();
    var keys = Object.keys(fm);
    for (var i = 0; i < keys.length; i++) if (keys[i].toLowerCase() === lower) return fm[keys[i]];
    return null;
  }

  function lookupId(name, c) {
    if (c.locals && hasOwn(c.locals, name)) return c.locals[name];
    if (name === 'file') return c.row ? new BFile(c.row) : null;
    if (name === 'note') return NOTE_NS;
    if (name === 'formula') return FORMULA_NS;
    if (name === 'this') return new BThis(c.env && c.env.thisRow ? c.env.thisRow : null);
    if (!c.row) throw ExprError('"' + name + '" is not available here');
    return noteProp(c, name);
  }

  function linkFromString(s, c) {
    var m = /^\s*!?\[\[([^\]]+)\]\]\s*$/.exec(s);
    if (!m) return null;
    var inner = m[1], bar = inner.indexOf('|');
    var target = bar >= 0 ? inner.slice(0, bar) : inner, display = bar >= 0 ? inner.slice(bar + 1) : '';
    return new BLink(resolveTarget(target, c), display, target);
  }
  function resolveTarget(target, c) {
    var t = str(target).replace(/#.*$/, '').trim();
    if (!t) return null;
    return c && c.env && c.env.resolve ? c.env.resolve(t) : null;
  }
  function pathOf(v, c) {
    if (v instanceof BFile) return v.row ? v.row.path : null;
    if (v instanceof BLink) return v.path || resolveTarget(v.target, c) || v.target;
    if (typeof v === 'string') {
      var l = linkFromString(v, c);
      if (l) return l.path || l.target;
      return resolveTarget(v, c) || normPath(v);
    }
    return null;
  }

  function fileField(row, name, c) {
    if (!row) return null;
    switch (name) {
      case 'name': return fileName(row.path);
      case 'basename': return baseName(row.path);
      case 'path': return row.path;
      case 'folder': return row.folder;
      case 'ext': return extOf(row.path);
      case 'size': return row.size;
      case 'ctime': case 'mtime': return row[name] != null ? new BDate(row[name], true) : null;
      case 'tags': return row.tags.slice();
      case 'file': return new BFile(row);
      case 'properties': return contentOf(c, row).fm || {};
      case 'links': return contentOf(c, row).links.map(function (l) { return new BLink(l.path, '', l.target); });
      case 'backlinks': return contentOf(c, row).backlinks.map(function (p) { return new BLink(p, '', p); });
      case 'embeds': return contentOf(c, row).embeds.map(function (t) { return new BLink(resolveTarget(t, c), '', t); });
    }
    return null;
  }

  function member(o, name, c) {
    if (o === FORMULA_NS) return evalFormula(name, c);
    if (o === NOTE_NS) return noteProp(c, name);
    if (o instanceof BFile) return fileField(o.row, name, o.row === c.row ? c : withRow(c, o.row));
    if (o instanceof BThis) return name === 'file' ? (o.row ? new BFile(o.row) : null) : null;
    if (o == null) return null;
    if (name === 'length' && (typeof o === 'string' || Array.isArray(o))) return o.length;
    if (o instanceof BDate) {
      var d = new Date(o.ms);
      switch (name) {
        case 'year': return d.getFullYear(); case 'month': return d.getMonth() + 1; case 'day': return d.getDate();
        case 'hour': return d.getHours(); case 'minute': return d.getMinutes(); case 'second': return d.getSeconds();
        case 'millisecond': return d.getMilliseconds();
      }
      return null;
    }
    if (typeName(o) === 'object') return hasOwn(o, name) ? o[name] : null;
    return null;
  }
  function withRow(c, row) {
    return { model: c.model, row: row, env: c.env, locals: null, stack: c.stack, memo: Object.create(null), now: c.now };
  }

  function evalFormula(name, c) {
    var model = c.model;
    var f = model && model.formulas && hasOwn(model.formulas, name) ? model.formulas[name] : null;
    if (!f) throw ExprError('Unknown formula "' + name + '"');
    if (f.error) throw ExprError('Formula "' + name + '" is invalid: ' + f.error);
    if (f.cycle) throw ExprError('Circular formula: ' + f.cycle.join(' → '));
    if (hasOwn(c.memo, 'f:' + name)) return c.memo['f:' + name];
    if (c.stack.indexOf(name) >= 0) throw ExprError('Circular formula: ' + c.stack.concat(name).join(' → '));
    if (c.stack.length > 50) throw ExprError('Formulas are nested too deeply');
    c.stack.push(name);
    var v;
    try { v = ev(f.ast, withLocals(c, null)); }
    finally { c.stack.pop(); }
    c.memo['f:' + name] = v;
    return v;
  }

  function cmpValues(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
    if (a instanceof BDate || b instanceof BDate) {
      var da = asDate(a), db = asDate(b);
      if (da && db) return da.ms < db.ms ? -1 : da.ms > db.ms ? 1 : 0;
      return null;
    }
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
    if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
    if (a instanceof BDuration && b instanceof BDuration) {
      var x = a.months * 2629800000 + a.ms, y = b.months * 2629800000 + b.ms;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    return null;
  }

  function eqValues(a, b, c) {
    if (a === b) return true;
    if (a == null || b == null) return false;
    if (a instanceof BDate || b instanceof BDate) { var r = cmpValues(a, b); return r === 0; }
    if (a instanceof BFile || a instanceof BLink || b instanceof BFile || b instanceof BLink) {
      var pa = pathOf(a, c), pb = pathOf(b, c);
      return pa != null && pb != null && pa.toLowerCase() === pb.toLowerCase();
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (!eqValues(a[i], b[i], c)) return false;
      return true;
    }
    if (a instanceof BDuration && b instanceof BDuration) return a.months === b.months && a.ms === b.ms;
    if (typeName(a) === 'object' && typeName(b) === 'object') {
      var ka = Object.keys(a), kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      return ka.every(function (k) { return hasOwn(b, k) && eqValues(a[k], b[k], c); });
    }
    return false;
  }

  function toDuration(v) {
    if (v instanceof BDuration) return v;
    if (typeof v === 'string') return parseDuration(v);
    return null;
  }

  function arith(op, a, b, pos) {
    if (op === '+') {
      if (typeof a === 'number' && typeof b === 'number') return a + b;
      if (a instanceof BDate) { var d = toDuration(b); if (d) return addDuration(a, d, 1); }
      if (b instanceof BDate && a instanceof BDuration) return addDuration(b, a, 1);
      if (a instanceof BDuration && b instanceof BDuration) return new BDuration(a.months + b.months, a.ms + b.ms);
      if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
      if (typeof a === 'string' || typeof b === 'string') {
        if (a == null || b == null) return null;
        var s = toText(a) + toText(b);
        if (s.length > MAX_STR) throw ExprError('Text result is too long', pos);
        return s;
      }
      if (a == null || b == null) return null;
      throw ExprError('Cannot add ' + typeName(a) + ' and ' + typeName(b), pos);
    }
    if (op === '-') {
      if (typeof a === 'number' && typeof b === 'number') return a - b;
      if (a instanceof BDate) {
        var db = asDate(b);
        if (db && (b instanceof BDate || !toDuration(b))) return a.ms - db.ms;
        var du = toDuration(b);
        if (du) return addDuration(a, du, -1);
      }
      if (b instanceof BDate && typeof a === 'string') { var da = asDate(a); if (da) return da.ms - b.ms; }
      if (a instanceof BDuration && b instanceof BDuration) return new BDuration(a.months - b.months, a.ms - b.ms);
      if (a == null || b == null) return null;
      throw ExprError('Cannot subtract ' + typeName(b) + ' from ' + typeName(a), pos);
    }
    if (a == null || b == null) return null;
    if (typeof a !== 'number' || typeof b !== 'number') {
      if (op === '*' && a instanceof BDuration && typeof b === 'number') return new BDuration(a.months * b, a.ms * b);
      throw ExprError('Operator "' + op + '" needs numbers, not ' + typeName(a) + ' and ' + typeName(b), pos);
    }
    if (op === '*') return a * b;
    if (b === 0) throw ExprError('Division by zero', pos);
    return op === '/' ? a / b : a % b;
  }

  function regexOf(n) {
    if (!n.re) {
      try { n.re = new RegExp(n.src, n.flags.replace(/[gy]/g, '')); }
      catch (e) { throw ExprError('Invalid regular expression: ' + errText(e), n.pos); }
    }
    return new BRegex(n.re);
  }

  /** Evaluate an AST node in a row context. */
  function ev(n, c) {
    switch (n.t) {
      case 'lit': return n.v;
      case 'regex': return regexOf(n);
      case 'list': return n.items.map(function (x) { return ev(x, c); });
      case 'obj': {
        var o = {};
        n.entries.forEach(function (e) { if (!BAD_KEYS[e.k]) o[e.k] = ev(e.v, c); });
        return o;
      }
      case 'id': return lookupId(n.name, c);
      case 'mem': return member(ev(n.o, c), n.name, c);
      case 'idx': {
        var base = ev(n.o, c), key = ev(n.i, c);
        if (base == null || key == null) return null;
        if ((Array.isArray(base) || typeof base === 'string') && typeof key === 'number') {
          var i = Math.trunc(key); if (i < 0) i += base.length;
          return i >= 0 && i < base.length ? base[i] : null;
        }
        return member(base, toText(key), c);
      }
      case 'call': return callNode(n, c);
      case 'un': {
        var v = ev(n.a, c);
        if (n.op === '!') return !truthy(v);
        if (v == null) return null;
        if (typeof v === 'number') return n.op === '-' ? -v : v;
        if (v instanceof BDuration && n.op === '-') return new BDuration(-v.months, -v.ms);
        throw ExprError('Unary "' + n.op + '" needs a number', n.pos);
      }
      case 'bin': {
        if (n.op === '&&') return truthy(ev(n.a, c)) && truthy(ev(n.b, c));
        if (n.op === '||') return truthy(ev(n.a, c)) || truthy(ev(n.b, c));
        var a = ev(n.a, c), b = ev(n.b, c);
        switch (n.op) {
          case '==': return eqValues(a, b, c);
          case '!=': return !eqValues(a, b, c);
          case '<': case '>': case '<=': case '>=': {
            var r = cmpValues(a, b);
            if (r === null) return false;
            return n.op === '<' ? r < 0 : n.op === '>' ? r > 0 : n.op === '<=' ? r <= 0 : r >= 0;
          }
          default: return arith(n.op, a, b, n.pos);
        }
      }
    }
    throw ExprError('Unsupported expression', n.pos);
  }

  function callNode(n, c) {
    var f = n.f;
    if (f.t === 'id' && !(c.locals && hasOwn(c.locals, f.name))) return callGlobal(f.name, n, c);
    if (f.t === 'mem') return callMethod(ev(f.o, c), f.name, n, c);
    throw ExprError('This value cannot be called', n.pos);
  }

  function evArgs(n, c) { return n.args.map(function (a) { return ev(a, c); }); }
  function argCount(n, min, max, name) {
    if (n.args.length < min || n.args.length > max) {
      throw ExprError(name + '() expects ' + (min === max ? min : min + '–' + max) + ' argument' + (max === 1 ? '' : 's'), n.pos);
    }
  }

  function toDate(v, pos) {
    if (v == null || v === '') return null;
    if (v instanceof BDate) return v;
    if (typeof v === 'number') return new BDate(v, true);
    if (typeof v === 'string') {
      var d = parseDateString(v);
      if (!d) throw ExprError('Not a date: "' + v.slice(0, 40) + '"', pos);
      return d;
    }
    throw ExprError('Cannot convert ' + typeName(v) + ' to a date', pos);
  }

  function callGlobal(name, n, c) {
    var a;
    switch (name) {
      case 'if':
        argCount(n, 2, 3, 'if');
        return truthy(ev(n.args[0], c)) ? ev(n.args[1], c) : (n.args[2] ? ev(n.args[2], c) : null);
      case 'date': argCount(n, 1, 1, 'date'); return toDate(ev(n.args[0], c), n.pos);
      case 'duration': {
        argCount(n, 1, 1, 'duration');
        var dv = ev(n.args[0], c);
        if (dv == null) return null;
        if (typeof dv === 'number') return new BDuration(0, dv);
        var du = toDuration(dv);
        if (!du) throw ExprError('Not a duration: "' + toText(dv).slice(0, 40) + '"', n.pos);
        return du;
      }
      case 'now': argCount(n, 0, 0, 'now'); return new BDate(c.now, true);
      case 'today': argCount(n, 0, 0, 'today'); return new BDate(startOfDay(c.now), false);
      case 'number': {
        argCount(n, 1, 1, 'number');
        a = ev(n.args[0], c);
        if (a == null || a === '') return null;
        if (typeof a === 'number') return a;
        if (typeof a === 'boolean') return a ? 1 : 0;
        if (a instanceof BDate) return a.ms;
        if (a instanceof BDuration) return a.months * 2629800000 + a.ms;
        var num = Number(str(a).trim());
        if (typeof a !== 'string' || isNaN(num)) throw ExprError('Not a number: "' + toText(a).slice(0, 40) + '"', n.pos);
        return num;
      }
      case 'list': argCount(n, 1, 1, 'list'); a = ev(n.args[0], c); return a == null ? [] : Array.isArray(a) ? a : [a];
      case 'link': {
        argCount(n, 1, 2, 'link');
        a = evArgs(n, c);
        if (a[0] instanceof BFile) return new BLink(a[0].row && a[0].row.path, toText(a[1]), a[0].row && a[0].row.path);
        var tgt = toText(a[0]);
        var l = linkFromString(tgt, c);
        if (l) { if (a[1] != null) l.display = toText(a[1]); return l; }
        return new BLink(resolveTarget(tgt, c), toText(a[1]), tgt);
      }
      case 'file': {
        argCount(n, 1, 1, 'file');
        a = ev(n.args[0], c);
        if (a instanceof BFile) return a;
        var p = pathOf(a, c);
        var row = p && c.env && c.env.rowByPath ? c.env.rowByPath(p) : null;
        return row ? new BFile(row) : null;
      }
      case 'max': case 'min': {
        a = evArgs(n, c);
        if (a.length === 1 && Array.isArray(a[0])) a = a[0];
        return extreme(a, name === 'max');
      }
      case 'escapeHTML': argCount(n, 1, 1, name); return toText(ev(n.args[0], c)).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; });
      case 'html': case 'image': case 'icon':
        argCount(n, 1, 2, name); return toText(ev(n.args[0], c));
    }
    throw ExprError('Unknown function ' + name + '()', n.pos);
  }

  function extreme(list, isMax) {
    var best = null;
    list.forEach(function (v) {
      if (v == null || v === '') return;
      if (best === null) { best = v; return; }
      var r = cmpValues(v, best);
      if (r !== null && (isMax ? r > 0 : r < 0)) best = v;
    });
    return best;
  }
  function numbersOf(list) { return list.filter(function (v) { return typeof v === 'number' && isFinite(v); }); }
  function median(nums) {
    if (!nums.length) return null;
    var s = nums.slice().sort(function (x, y) { return x - y; }), mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function wantString(v, name, pos) {
    if (typeof v !== 'string') throw ExprError(name + '() needs text, got ' + typeName(v), pos);
    return v;
  }

  function callMethod(recv, name, n, c) {
    var t = typeName(recv);
    if (recv === FORMULA_NS || recv === NOTE_NS || recv instanceof BThis) throw ExprError('Unknown function .' + name + '()', n.pos);
    // Lazy list methods: the argument is an expression evaluated per item.
    if (LAZY_METHODS[name] && t === 'list') {
      if (recv.length > MAX_LIST) throw ExprError('List is too long', n.pos);
      if (name === 'reduce') {
        argCount(n, 1, 2, 'reduce');
        var acc = n.args[1] ? ev(n.args[1], c) : null;
        for (var r = 0; r < recv.length; r++) acc = ev(n.args[0], withLocals(c, { value: recv[r], index: r, acc: acc }));
        return acc;
      }
      argCount(n, 1, 1, name);
      var out = [];
      for (var i = 0; i < recv.length; i++) {
        var res = ev(n.args[0], withLocals(c, { value: recv[i], index: i }));
        if (name === 'map') out.push(res); else if (truthy(res)) out.push(recv[i]);
      }
      return out;
    }
    var a = evArgs(n, c);
    switch (name) {
      case 'isTruthy': return truthy(recv);
      case 'isType': return t === str(a[0]).toLowerCase() || (str(a[0]).toLowerCase() === 'text' && t === 'string');
      case 'toString': return toText(recv);
      case 'isEmpty': return isEmptyValue(recv);
    }
    if (recv == null) return null; // null-safe method calls, as in Bases
    if (t === 'string') {
      switch (name) {
        case 'contains': return recv.indexOf(toText(a[0])) >= 0;
        case 'containsAll': return a.every(function (x) { return recv.indexOf(toText(x)) >= 0; });
        case 'containsAny': return a.some(function (x) { return recv.indexOf(toText(x)) >= 0; });
        case 'startsWith': return recv.indexOf(toText(a[0])) === 0;
        case 'endsWith': var e = toText(a[0]); return recv.length >= e.length && recv.slice(recv.length - e.length) === e;
        case 'lower': return recv.toLowerCase();
        case 'upper': return recv.toUpperCase();
        case 'title': return recv.replace(/(^|[\s\-_])(\S)/g, function (m, s, ch) { return s + ch.toUpperCase(); });
        case 'trim': return recv.trim();
        case 'reverse': return Array.from(recv).reverse().join('');
        case 'slice': return recv.slice(a[0] == null ? 0 : a[0], a[1] == null ? undefined : a[1]);
        case 'repeat': {
          var cnt = Math.max(0, Math.floor(Number(a[0]) || 0));
          if (cnt * recv.length > MAX_STR) throw ExprError('Text result is too long', n.pos);
          return recv.repeat(cnt);
        }
        case 'replace': {
          argCount(n, 2, 2, 'replace');
          var rep = toText(a[1]);
          if (a[0] instanceof BRegex) return recv.replace(new RegExp(a[0].re.source, a[0].re.flags + 'g'), rep);
          var pat = toText(a[0]);
          return pat ? recv.split(pat).join(rep) : recv;
        }
        case 'split': {
          var parts = a[0] instanceof BRegex ? recv.split(a[0].re) : recv.split(toText(a[0]));
          return a[1] != null ? parts.slice(0, Math.max(0, a[1])) : parts;
        }
        case 'matches': if (a[0] instanceof BRegex) return a[0].re.test(recv); break;
      }
    } else if (t === 'number') {
      switch (name) {
        case 'abs': return Math.abs(recv);
        case 'ceil': return Math.ceil(recv);
        case 'floor': return Math.floor(recv);
        case 'round': { var dg = Math.min(15, Math.max(0, Math.floor(Number(a[0]) || 0))), f = Math.pow(10, dg); return Math.round(recv * f) / f; }
        case 'toFixed': return recv.toFixed(Math.min(20, Math.max(0, Math.floor(Number(a[0]) || 0))));
      }
    } else if (t === 'date') {
      switch (name) {
        case 'date': return new BDate(startOfDay(recv.ms), false);
        case 'time': return formatDate(recv, 'HH:mm:ss');
        case 'format': return formatDate(recv, a[0] == null ? 'YYYY-MM-DD' : toText(a[0]));
        case 'relative': return relativeDate(recv, c.now);
      }
    } else if (t === 'list') {
      switch (name) {
        case 'contains': return recv.some(function (x) { return eqValues(x, a[0], c); });
        case 'containsAll': return a.every(function (y) { return recv.some(function (x) { return eqValues(x, y, c); }); });
        case 'containsAny': return a.some(function (y) { return recv.some(function (x) { return eqValues(x, y, c); }); });
        case 'flat': return recv.reduce(function (o, x) { return o.concat(Array.isArray(x) ? x : [x]); }, []);
        case 'join': return recv.map(toText).join(a[0] == null ? ', ' : toText(a[0]));
        case 'reverse': return recv.slice().reverse();
        case 'sort': return recv.slice().sort(sortCompare);
        case 'unique': {
          var seen = [], u = [];
          recv.forEach(function (x) { if (!seen.some(function (s) { return eqValues(s, x, c); })) { seen.push(x); u.push(x); } });
          return u;
        }
        case 'slice': return recv.slice(a[0] == null ? 0 : a[0], a[1] == null ? undefined : a[1]);
        case 'sum': return numbersOf(recv).reduce(function (s, x) { return s + x; }, 0);
        case 'mean': case 'average': { var nums = numbersOf(recv); return nums.length ? nums.reduce(function (s, x) { return s + x; }, 0) / nums.length : null; }
        case 'median': return median(numbersOf(recv));
        case 'min': return extreme(recv, false);
        case 'max': return extreme(recv, true);
        case 'first': return recv.length ? recv[0] : null;
        case 'last': return recv.length ? recv[recv.length - 1] : null;
      }
    } else if (t === 'link') {
      if (name === 'asFile') {
        var row = recv.path && c.env && c.env.rowByPath ? c.env.rowByPath(recv.path) : null;
        return row ? new BFile(row) : null;
      }
    } else if (t === 'file') {
      var fr = recv.row;
      var fc = fr === c.row ? c : withRow(c, fr);
      switch (name) {
        case 'asLink': return fr ? new BLink(fr.path, toText(a[0]), fr.path) : null;
        case 'hasTag': {
          if (!a.length) throw ExprError('hasTag() needs at least one tag', n.pos);
          return !!fr && a.some(function (tg) { return tagMatches(fr.tags, toText(tg)); });
        }
        case 'inFolder': return !!fr && inFolder(fr.folder, normPath(toText(a[0])), true);
        case 'hasProperty': { var fm = contentOf(fc, fr).fm || {}; return hasOwn(fm, toText(a[0])); }
        case 'hasLink': {
          var want = pathOf(a[0], c);
          if (!want) return false;
          var wl = want.toLowerCase();
          return contentOf(fc, fr).links.some(function (l) { return (l.path || l.target || '').toLowerCase() === wl; });
        }
      }
    } else if (t === 'object') {
      if (name === 'keys') return Object.keys(recv);
      if (name === 'values') return Object.keys(recv).map(function (k) { return recv[k]; });
    } else if (t === 'regex') {
      if (name === 'matches') return recv.re.test(toText(a[0]));
    }
    if (ALL_METHODS[name]) throw ExprError('.' + name + '() is not available for ' + t + ' values', n.pos);
    throw ExprError('Unknown function .' + name + '()', n.pos);
  }

  /** Total order used by sorting: numbers < dates < text < booleans < other; empties last. */
  function sortCompare(a, b) {
    var ea = isEmptyValue(a), eb = isEmptyValue(b);
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    var r = cmpValues(a, b);
    if (r !== null) return r;
    var rank = function (v) {
      var tn = typeName(v);
      return tn === 'number' ? 0 : tn === 'date' ? 1 : tn === 'string' ? 2 : tn === 'boolean' ? 3 : 4;
    };
    var ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    return compareText(toText(a), toText(b));
  }

  /** Convenience: compile + evaluate one expression (used by tests and the editor). */
  function compileExpression(src) {
    try {
      var ast = parseExpression(src);
      return { ast: ast, info: analyze(ast), error: null };
    } catch (e) {
      return { ast: null, info: null, error: exprMessage(e, src) };
    }
  }
  function exprMessage(e, src) {
    var msg = errText(e);
    if (e && typeof e.pos === 'number') msg += ' (at column ' + (e.pos + 1) + ')';
    return msg;
  }
  function evaluateExpression(src, row, env, model) {
    var ast = typeof src === 'string' ? parseExpression(src) : src;
    return ev(ast, makeCtx(model || { formulas: {} }, row, env || {}));
  }

  /* ----------------------------- Model ------------------------------ */

  var TOP_KEYS = dict({ filters: 1, formulas: 1, properties: 1, summaries: 1, views: 1 });
  var VIEW_TYPES = dict({ table: 1, cards: 1, list: 1 });
  var VIEW_HANDLED = dict({ type: 1, name: 1, filters: 1, order: 1, sort: 1, groupBy: 1, limit: 1, summaries: 1, columnSize: 1, cardSize: 1, image: 1 });
  var VIEW_COSMETIC = dict({ rowHeight: 'row height', imageFit: 'image fit', imageAspectRatio: 'image aspect ratio', markers: 'map markers', coordinates: 'map coordinates', center: 'map centre', defaultZoom: 'map zoom' });
  var BUILTIN_SUMMARIES = ['Average', 'Min', 'Max', 'Sum', 'Range', 'Median', 'Stddev', 'Earliest', 'Latest', 'Checked', 'Unchecked', 'Empty', 'Filled', 'Unique'];
  var FILE_LABELS = dict({ name: 'Name', basename: 'Basename', path: 'Path', folder: 'Folder', ext: 'Extension', size: 'Size', ctime: 'Created', mtime: 'Modified', tags: 'Tags', links: 'Links', backlinks: 'Backlinks', embeds: 'Embeds', properties: 'Properties', file: 'File' });
  var DEFAULT_ORDER = ['file.name', 'file.folder', 'file.tags'];

  function diag(level, where, text, line) {
    var d = { level: level, where: where, text: text };
    if (line) d.line = line;
    return d;
  }

  function lineAt(text, offset) {
    var n = 1;
    for (var i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
  }
  function lineOfPath(model, path) {
    var doc = model.doc;
    if (!doc || typeof doc.getIn !== 'function') return null;
    try {
      var node = doc.getIn(path, true);
      if (node && node.range) return lineAt(model.source, node.range[0]);
    } catch (e) { /* ignore */ }
    return null;
  }

  function yamlDiag(e, text) {
    var line = e.linePos && e.linePos[0] ? e.linePos[0].line : (e.pos ? lineAt(text, e.pos[0]) : null);
    var col = e.linePos && e.linePos[0] ? e.linePos[0].col : null;
    var msg = str(e.message).split('\n')[0].replace(/ at line \d+, column \d+:?$/, '');
    return diag('error', 'YAML', msg + (line ? ' (line ' + line + (col ? ', column ' + col : '') + ')' : ''), line);
  }

  /** Resolve a property id (file.x, note.x, formula.x, bare x) to a reference. */
  function propRef(id, model) {
    var raw = str(id).trim(), ref = { id: raw, kind: 'note', key: raw, content: true, problem: null, unavailable: null };
    if (/^formula\./.test(raw)) {
      ref.kind = 'formula'; ref.key = raw.slice(8);
      var f = model.formulas[ref.key];
      if (!f) { ref.problem = 'unknown formula "' + ref.key + '"'; ref.content = false; }
      else {
        var cl = model.formulaClosure(ref.key);
        ref.content = cl.content;
        if (cl.problem) ref.problem = cl.problem;
        if (cl.unavailable.length) ref.unavailable = cl.unavailable.join(', ');
      }
    } else if (/^file\./.test(raw)) {
      ref.kind = 'file'; ref.key = raw.slice(5);
      ref.content = !!CONTENT_FILE_FIELDS[ref.key];
      if (!FILE_FIELDS[ref.key]) ref.problem = 'unknown file property "' + raw + '"';
      if (UNAVAILABLE_FILE_FIELDS[ref.key]) ref.unavailable = raw;
    } else if (/^note\./.test(raw)) {
      ref.key = raw.slice(5);
    } else if (/^this\./.test(raw)) {
      ref.kind = 'unsupported'; ref.content = false; ref.problem = '"this" properties cannot be used as columns';
    }
    if (!ref.key) ref.problem = 'empty property name';
    return ref;
  }

  function propLabel(ref, model) {
    var p = model.properties;
    var cand = [ref.id, ref.kind === 'note' ? 'note.' + ref.key : null, ref.kind === 'note' ? ref.key : null];
    for (var i = 0; i < cand.length; i++) {
      if (cand[i] && hasOwn(p, cand[i]) && p[cand[i]].displayName) return p[cand[i]].displayName;
    }
    if (ref.kind === 'file') return FILE_LABELS[ref.key] || ref.id;
    return ref.key || ref.id;
  }

  function propValue(ref, c) {
    if (ref.kind === 'formula') return evalFormula(ref.key, c);
    if (ref.kind === 'file') return fileField(c.row, ref.key, c);
    if (ref.kind === 'note') return noteProp(c, ref.key);
    return null;
  }

  function compileFormulas(raw, model, report) {
    model.formulas = Object.create(null);
    model.formulaOrder = [];
    if (raw == null) return;
    if (typeName(raw) !== 'object') {
      report.push(diag('error', 'formulas', '"formulas" must be a mapping of name: expression.', lineOfPath(model, ['formulas'])));
      return;
    }
    Object.keys(raw).forEach(function (name) {
      var src = raw[name], f = { name: name, src: '', ast: null, info: null, error: null, cycle: null };
      if (typeof src === 'number' || typeof src === 'boolean') src = String(src);
      if (typeof src !== 'string') f.error = 'a formula must be a text expression';
      else {
        f.src = src;
        try { f.ast = parseExpression(src); f.info = analyze(f.ast); }
        catch (e) { f.error = exprMessage(e, src); }
      }
      model.formulas[name] = f;
      model.formulaOrder.push(name);
    });
    // Cycle detection (DFS with an explicit path).
    var state = Object.create(null);
    function visit(name, path) {
      var f = model.formulas[name];
      if (!f || !f.info) return;
      if (state[name] === 2) return;
      if (state[name] === 1) {
        var cyc = path.slice(path.indexOf(name)).concat(name);
        cyc.slice(0, -1).forEach(function (n) { if (!model.formulas[n].cycle) model.formulas[n].cycle = cyc; });
        return;
      }
      state[name] = 1;
      path.push(name);
      f.info.formulas.forEach(function (d) { visit(d, path); });
      path.pop();
      state[name] = 2;
    }
    model.formulaOrder.forEach(function (n) { visit(n, []); });
    model.formulaOrder.forEach(function (n) {
      var f = model.formulas[n], line = lineOfPath(model, ['formulas', n]);
      if (f.error) report.push(diag('error', 'formula "' + n + '"', f.error, line));
      else if (f.cycle) report.push(diag('error', 'formula "' + n + '"', 'Circular reference: ' + f.cycle.join(' → '), line));
      else {
        f.info.formulas.forEach(function (d) {
          if (!model.formulas[d]) report.push(diag('error', 'formula "' + n + '"', 'Uses unknown formula "' + d + '"', line));
        });
      }
    });
  }

  /** Transitive needs/problems of a formula (memoized per model). */
  function makeClosure(model) {
    var memo = Object.create(null);
    return function closure(name, seen) {
      if (memo[name]) return memo[name];
      seen = seen || {};
      var out = { content: false, unknown: [], unavailable: [], textOnly: [], problem: null, usesThis: false };
      var f = model.formulas[name];
      if (!f) { out.problem = 'unknown formula "' + name + '"'; return out; }
      if (f.error) out.problem = 'formula "' + name + '" is invalid';
      else if (f.cycle) out.problem = 'formula "' + name + '" is circular';
      if (f.info) {
        out.content = f.info.content || f.info.dynamicFormula;
        f.info.unknown.forEach(function (u) { pushU(out.unknown, u); });
        f.info.unavailable.forEach(function (u) { pushU(out.unavailable, u); });
        f.info.textOnly.forEach(function (u) { pushU(out.textOnly, u); });
        out.usesThis = f.info.usesThis;
        if (!seen[name]) {
          seen[name] = true;
          f.info.formulas.forEach(function (d) {
            var sub = closure(d, seen);
            out.content = out.content || sub.content;
            sub.unknown.forEach(function (u) { pushU(out.unknown, u); });
            sub.unavailable.forEach(function (u) { pushU(out.unavailable, u); });
            sub.textOnly.forEach(function (u) { pushU(out.textOnly, u); });
            if (sub.problem && !out.problem) out.problem = sub.problem;
          });
        }
      }
      if (!out.problem && out.unknown.length) out.problem = 'uses unsupported ' + out.unknown.join(', ');
      memo[name] = out;
      return out;
    };
  }

  /** Expression info including referenced formulas. */
  function exprClosure(info, model) {
    var out = { content: info.content || info.dynamicFormula, unknown: info.unknown.slice(), unavailable: info.unavailable.slice(), textOnly: info.textOnly.slice(), problem: null };
    info.formulas.forEach(function (d) {
      var sub = model.formulaClosure(d);
      out.content = out.content || sub.content;
      sub.unknown.forEach(function (u) { pushU(out.unknown, u); });
      sub.unavailable.forEach(function (u) { pushU(out.unavailable, u); });
      sub.textOnly.forEach(function (u) { pushU(out.textOnly, u); });
      if (sub.problem && !out.problem) out.problem = sub.problem;
    });
    if (out.unknown.length) out.problem = 'uses unsupported ' + out.unknown.join(', ');
    return out;
  }

  /** Compile a filter node: string | {and|or|not: [...]} into a tri-state tree. */
  function compileFilter(node, where, path, model, report) {
    if (node == null) return null;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
      var src = String(node), cl = { kind: 'expr', src: src, ast: null, content: false, unsupported: null, where: where, errors: 0, sample: '' };
      var line = lineOfPath(model, path);
      try {
        cl.ast = parseExpression(src);
        var info = exprClosure(analyze(cl.ast), model);
        cl.content = info.content;
        if (info.problem) cl.unsupported = info.problem;
        info.unavailable.forEach(function (u) {
          report.push(diag('warn', where, u + ' (' + UNAVAILABLE_FILE_FIELDS[u.slice(5)] + ') is not provided by this app and is always empty in: ' + src, line));
        });
      } catch (e) {
        cl.unsupported = 'invalid expression: ' + exprMessage(e, src);
        report.push(diag('error', where, 'Invalid filter "' + src + '": ' + exprMessage(e, src), line));
        return cl;
      }
      if (cl.unsupported) report.push(diag('warn', where, 'Not evaluated (rows are not filtered by it): ' + src + ' — ' + cl.unsupported, line));
      return cl;
    }
    if (Array.isArray(node)) {
      report.push(diag('warn', where, 'A bare list of filters is treated as "and".', lineOfPath(model, path)));
      return compileFilter({ and: node }, where, path, model, report);
    }
    if (typeName(node) === 'object') {
      var keys = Object.keys(node);
      if (keys.length !== 1 || ['and', 'or', 'not'].indexOf(keys[0]) < 0) {
        report.push(diag('warn', where, 'Filter groups need exactly one of and / or / not (found: ' + (keys.join(', ') || 'nothing') + '); not evaluated.', lineOfPath(model, path)));
        return { kind: 'expr', src: '{' + keys.join(', ') + '}', unsupported: 'unrecognized filter group', content: false, where: where, errors: 0 };
      }
      var kind = keys[0], items = Array.isArray(node[kind]) ? node[kind] : [node[kind]];
      return {
        kind: kind,
        children: items.map(function (n, i) { return compileFilter(n, where, path.concat([kind, i]), model, report); }).filter(Boolean)
      };
    }
    report.push(diag('warn', where, 'Unrecognized filter value; not evaluated.', lineOfPath(model, path)));
    return { kind: 'expr', src: toText(node), unsupported: 'unrecognized filter value', content: false, where: where, errors: 0 };
  }

  function filterNeedsContent(f) {
    if (!f) return false;
    if (f.kind === 'expr') return !f.unsupported && f.content;
    return f.children.some(filterNeedsContent);
  }

  var T = 1, F = 0, U = 2, N = 3; // true, false, unsupported/unknown, needs content
  function filterState(f, c, run) {
    if (!f) return T;
    if (f.kind === 'expr') {
      if (f.unsupported) return U;
      try { return truthy(ev(f.ast, c)) ? T : F; }
      catch (e) {
        if (e === NEED) return N;
        if (e === SKIPPED) return U;
        f.errors = (f.errors || 0) + 1;
        if (!f.sample) f.sample = errText(e) + ' (' + (c.row ? c.row.path : '') + ')';
        if (run) run.clauseErrors.push(f);
        return F;
      }
    }
    var states = f.children.map(function (ch) { return filterState(ch, c, run); });
    var has = function (s) { return states.indexOf(s) >= 0; };
    if (f.kind === 'and') return has(F) ? F : has(N) ? N : has(U) ? U : T;
    var any = has(T) ? T : has(N) ? N : has(U) ? U : F; // or / not share "any child true"
    if (f.kind === 'or') return any;
    return any === T ? F : any === F ? T : any;
  }

  function compileView(v, i, model) {
    var report = [];
    var nameRaw = v && typeof v === 'object' && !Array.isArray(v) ? str(v.name).trim() : '';
    var where = 'View ' + (i + 1) + (nameRaw ? ' "' + nameRaw + '"' : '');
    var path = ['views', i];
    var view = {
      index: i, name: nameRaw || ('View ' + (i + 1)), where: where, type: 'table', renderType: 'table', broken: false,
      filter: null, columns: [], sort: [], groupBy: null, limit: null, summaries: [], image: null,
      columnSize: {}, cardSize: null, report: report, needs: {}
    };
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      view.broken = true;
      report.push(diag('error', where, 'Each view must be a mapping (type, name, order, …).', lineOfPath(model, path)));
      return view;
    }
    view.type = str(v.type || 'table');
    if (VIEW_TYPES[view.type]) view.renderType = view.type;
    else report.push(diag('warn', where, 'View type "' + view.type + '" is not supported; showing it as a table. Its settings are kept when saving.', lineOfPath(model, path.concat('type'))));
    if (v.name != null && typeof v.name !== 'string') report.push(diag('warn', where, '"name" should be text.', lineOfPath(model, path.concat('name'))));

    Object.keys(v).forEach(function (k) {
      if (VIEW_HANDLED[k]) return;
      if (VIEW_COSMETIC[k]) report.push(diag('info', where, '"' + k + '" (' + VIEW_COSMETIC[k] + ') is not applied; kept when saving.', lineOfPath(model, path.concat(k))));
      else report.push(diag('info', where, 'Unknown view option "' + k + '" is ignored; kept when saving.', lineOfPath(model, path.concat(k))));
    });

    var viewFilter = compileFilter(v.filters, where + ' › filters', path.concat('filters'), model, report);
    var parts = [model.globalFilter, viewFilter].filter(Boolean);
    view.filter = parts.length === 0 ? null : parts.length === 1 ? parts[0] : { kind: 'and', children: parts };

    var order = v.order;
    if (order != null && !Array.isArray(order)) {
      report.push(diag('warn', where, '"order" must be a list of property names; using the default columns.', lineOfPath(model, path.concat('order'))));
      order = null;
    }
    var ids = (order && order.length ? order : DEFAULT_ORDER).map(str).filter(function (x, k, arr) { return x.trim() && arr.indexOf(x) === k; });
    ids.forEach(function (id, k) {
      var ref = propRef(id, model);
      ref.label = propLabel(ref, model);
      if (ref.problem) report.push(diag('warn', where, 'Column "' + id + '": ' + ref.problem + '; shown empty.', lineOfPath(model, path.concat(['order', k]))));
      if (ref.unavailable) report.push(diag('warn', where, 'Column "' + id + '": ' + ref.unavailable + ' is not provided by this app; shown empty.', lineOfPath(model, path.concat(['order', k]))));
      view.columns.push(ref);
    });
    if (!view.columns.length) view.columns.push(Object.assign(propRef('file.name', model), { label: 'Name' }));

    if (v.sort != null) {
      if (!Array.isArray(v.sort)) report.push(diag('warn', where, '"sort" must be a list of {property, direction}; ignored.', lineOfPath(model, path.concat('sort'))));
      else v.sort.forEach(function (s, k) {
        var prop = s && typeof s === 'object' ? str(s.property) : str(s);
        if (!prop.trim()) { report.push(diag('warn', where, 'Sort entry ' + (k + 1) + ' has no property; ignored.', lineOfPath(model, path.concat(['sort', k])))); return; }
        var ref = propRef(prop, model);
        var dir = s && typeof s === 'object' && str(s.direction).toUpperCase() === 'DESC' ? 'desc' : 'asc';
        if (s && typeof s === 'object' && s.direction != null && ['ASC', 'DESC'].indexOf(str(s.direction).toUpperCase()) < 0) {
          report.push(diag('warn', where, 'Sort direction "' + str(s.direction) + '" is not ASC or DESC; using ASC.', lineOfPath(model, path.concat(['sort', k, 'direction']))));
        }
        if (ref.problem) report.push(diag('warn', where, 'Sort by "' + prop + '": ' + ref.problem + '.', lineOfPath(model, path.concat(['sort', k]))));
        view.sort.push({ ref: ref, dir: dir });
      });
    }

    if (v.groupBy != null) {
      var g = v.groupBy, gp = typeof g === 'string' ? g : g && typeof g === 'object' ? str(g.property) : '';
      if (!gp.trim()) report.push(diag('warn', where, '"groupBy" needs a property; ignored.', lineOfPath(model, path.concat('groupBy'))));
      else {
        var gref = propRef(gp, model);
        if (gref.problem) report.push(diag('warn', where, 'Group by "' + gp + '": ' + gref.problem + '.', lineOfPath(model, path.concat('groupBy'))));
        view.groupBy = { ref: gref, dir: g && typeof g === 'object' && str(g.direction).toUpperCase() === 'DESC' ? 'desc' : 'asc' };
      }
    }

    if (v.limit != null) {
      var lim = Number(v.limit);
      if (!isFinite(lim) || lim < 1 || typeof v.limit === 'boolean') report.push(diag('warn', where, '"limit" must be a positive number; ignored.', lineOfPath(model, path.concat('limit'))));
      else view.limit = Math.floor(lim);
    }

    if (v.summaries != null) {
      if (typeName(v.summaries) !== 'object') report.push(diag('warn', where, '"summaries" must map a property to a summary name; ignored.', lineOfPath(model, path.concat('summaries'))));
      else Object.keys(v.summaries).forEach(function (pid) {
        var sname = str(v.summaries[pid]);
        var builtin = BUILTIN_SUMMARIES.filter(function (b) { return b.toLowerCase() === sname.toLowerCase(); })[0];
        var custom = hasOwn(model.customSummaries, sname) ? model.customSummaries[sname] : null;
        var line = lineOfPath(model, path.concat(['summaries', pid]));
        if (!builtin && !custom) { report.push(diag('warn', where, 'Summary "' + sname + '" for "' + pid + '" is unknown; not computed.', line)); return; }
        if (custom && custom.error) { report.push(diag('warn', where, 'Summary "' + sname + '" is invalid: ' + custom.error, line)); return; }
        var ref = propRef(pid, model);
        if (ref.problem) report.push(diag('warn', where, 'Summary of "' + pid + '": ' + ref.problem + '.', line));
        view.summaries.push({ id: pid, ref: ref, name: builtin || sname, custom: builtin ? null : custom });
      });
    }

    if (typeName(v.columnSize) === 'object') Object.keys(v.columnSize).forEach(function (k) {
      var w = Number(v.columnSize[k]); if (isFinite(w) && w >= 40 && w <= 2000) view.columnSize[k] = Math.round(w);
    });
    if (v.cardSize != null) { var cs = Number(v.cardSize); if (isFinite(cs) && cs >= 120 && cs <= 800) view.cardSize = Math.round(cs); }
    if (v.image != null) {
      view.image = propRef(str(v.image), model);
      if (view.renderType === 'cards') report.push(diag('info', where, 'Card image "' + str(v.image) + '" is shown as text; images are not loaded in this preview.', lineOfPath(model, path.concat('image'))));
    }

    view.needs = {
      filter: filterNeedsContent(view.filter),
      sort: view.sort.some(function (s) { return s.ref.content; }),
      group: !!(view.groupBy && view.groupBy.ref.content),
      summaries: view.summaries.some(function (s) { return s.ref.content; }),
      columns: view.columns.some(function (r) { return r.content; }) || !!(view.image && view.image.content && view.renderType === 'cards')
    };
    return view;
  }

  /** Parse .base text into a model. Never throws; problems go to model.errors / reports. */
  function parseBaseSource(text, opts) {
    text = str(text);
    opts = opts || {};
    var model = {
      source: text, doc: null, data: null, errors: [], fileReport: [], formulas: Object.create(null), formulaOrder: [],
      properties: Object.create(null), customSummaries: Object.create(null), views: [], globalFilter: null,
      editable: false, parser: '', ok: false
    };
    model.formulaClosure = makeClosure(model);
    if (text.length > MAX_BASE_CHARS) { model.errors.push(diag('error', 'file', 'This .base file is larger than 1 MB.')); return model; }
    var Y = opts.yaml === false ? null : yamlLib(), data;
    if (Y) {
      model.parser = 'yaml ' + (Y.version || '');
      var doc;
      try { doc = Y.parseDocument(text, { prettyErrors: true, uniqueKeys: true, maxAliasCount: 100 }); }
      catch (e) { model.errors.push(diag('error', 'YAML', errText(e))); return model; }
      model.doc = doc;
      doc.errors.forEach(function (e) { model.errors.push(yamlDiag(e, text)); });
      (doc.warnings || []).forEach(function (w) { var d = yamlDiag(w, text); d.level = 'warn'; model.fileReport.push(d); });
      if (model.errors.length) return model;
      try { data = doc.toJS({ maxAliasCount: 100 }); }
      catch (e) { model.errors.push(diag('error', 'YAML', errText(e))); return model; }
      model.editable = true;
    } else {
      model.parser = 'built-in YAML subset';
      try { data = parseYaml(text); }
      catch (e) { model.errors.push(diag('error', 'YAML', errText(e))); return model; }
      model.fileReport.push(diag('info', 'file', 'The full YAML library is not loaded, so structured editing is off. Source edits still save exactly as typed.'));
    }
    data = cleanValue(data);
    if (data == null) data = {};
    if (typeName(data) !== 'object') {
      model.errors.push(diag('error', 'file', 'A .base file must be a mapping (key: value pairs) at the top level.'));
      return model;
    }
    model.data = data;
    var rep = model.fileReport;
    Object.keys(data).forEach(function (k) {
      if (!TOP_KEYS[k]) rep.push(diag('info', 'file', 'Top-level key "' + k + '" is not used here; it is kept unchanged when saving.', lineOfPath(model, [k])));
    });
    if (data.properties != null) {
      if (typeName(data.properties) !== 'object') rep.push(diag('warn', 'properties', '"properties" must be a mapping; ignored.', lineOfPath(model, ['properties'])));
      else Object.keys(data.properties).forEach(function (k) {
        var p = data.properties[k];
        if (typeName(p) !== 'object') return;
        model.properties[k] = { displayName: typeof p.displayName === 'string' ? p.displayName : '' };
        Object.keys(p).forEach(function (sub) {
          if (sub !== 'displayName') rep.push(diag('info', 'properties', 'Property option "' + k + '.' + sub + '" is not applied; kept when saving.', lineOfPath(model, ['properties', k, sub])));
        });
      });
    }
    compileFormulas(data.formulas, model, rep);
    if (data.summaries != null) {
      if (typeName(data.summaries) !== 'object') rep.push(diag('warn', 'summaries', '"summaries" must be a mapping of name: formula; ignored.', lineOfPath(model, ['summaries'])));
      else Object.keys(data.summaries).forEach(function (k) {
        var s = { name: k, src: str(data.summaries[k]), ast: null, error: null };
        try {
          s.ast = parseExpression(s.src);
          var info = analyze(s.ast, null, { values: 1 });
          if (info.unknown.length) s.error = 'uses unsupported ' + info.unknown.join(', ');
        } catch (e) { s.error = exprMessage(e, s.src); }
        if (s.error) rep.push(diag('error', 'summary "' + k + '"', s.error, lineOfPath(model, ['summaries', k])));
        model.customSummaries[k] = s;
      });
    }
    model.globalFilter = compileFilter(data.filters, 'Base filters', ['filters'], model, rep);
    if (data.views == null) {
      model.views.push(compileView({ type: 'table', name: 'All matching files' }, 0, model));
      model.implicitView = true;
    } else if (!Array.isArray(data.views)) {
      model.errors.push(diag('error', 'views', '"views" must be a list.', lineOfPath(model, ['views'])));
    } else {
      data.views.forEach(function (v, i) { model.views.push(compileView(v, i, model)); });
      if (!model.views.length) {
        model.views.push(compileView({ type: 'table', name: 'All matching files' }, 0, model));
        model.implicitView = true;
      }
    }
    model.ok = !model.errors.length;
    return model;
  }

  /* -------------------------- View execution ------------------------ */

  function computeSummary(s, values, c) {
    var nums = numbersOf(values), filled = values.filter(function (v) { return !isEmptyValue(v); });
    if (s.custom) {
      try { return ev(s.custom.ast, { model: c.model, row: null, env: c.env, locals: { values: values }, stack: [], memo: Object.create(null), now: c.now }); }
      catch (e) { return { error: errText(e) }; }
    }
    switch (s.name) {
      case 'Average': return nums.length ? nums.reduce(function (a, b) { return a + b; }, 0) / nums.length : null;
      case 'Sum': return nums.reduce(function (a, b) { return a + b; }, 0);
      case 'Min': return nums.length ? Math.min.apply(null, nums) : null;
      case 'Max': return nums.length ? Math.max.apply(null, nums) : null;
      case 'Median': return median(nums);
      case 'Range': {
        if (nums.length) return Math.max.apply(null, nums) - Math.min.apply(null, nums);
        var ds = values.map(asDate).filter(Boolean);
        if (!ds.length) return null;
        var lo = extreme(ds, false), hi = extreme(ds, true);
        return new BDuration(0, hi.ms - lo.ms);
      }
      case 'Stddev': {
        if (!nums.length) return null;
        var m = nums.reduce(function (a, b) { return a + b; }, 0) / nums.length;
        return Math.sqrt(nums.reduce(function (a, b) { return a + (b - m) * (b - m); }, 0) / nums.length);
      }
      case 'Earliest': return extreme(values.map(asDate).filter(Boolean), false);
      case 'Latest': return extreme(values.map(asDate).filter(Boolean), true);
      case 'Checked': return values.filter(function (v) { return v === true; }).length;
      case 'Unchecked': return values.filter(function (v) { return v === false; }).length;
      case 'Empty': return values.length - filled.length;
      case 'Filled': return filled.length;
      case 'Unique': {
        var seen = Object.create(null);
        filled.forEach(function (v) { seen[toText(v)] = 1; });
        return Object.keys(seen).length;
      }
    }
    return null;
  }

  /** Describe a value for rendering (pure; no DOM). */
  function cellOf(v, c, isTags) {
    if (v && v.error && typeName(v) === 'object' && Object.keys(v).length === 1) return { kind: 'error', text: str(v.error) };
    if (isEmptyValue(v)) return { kind: 'empty', text: '' };
    if (typeof v === 'boolean') return { kind: 'bool', value: v, text: v ? 'true' : 'false' };
    if (Array.isArray(v)) return { kind: 'list', tags: !!isTags, items: v.slice(0, 50).map(function (x) { return cellOf(x, c); }), more: Math.max(0, v.length - 50), text: toText(v) };
    if (v instanceof BFile) return { kind: 'link', path: v.row ? v.row.path : null, text: toText(v) };
    if (v instanceof BLink) return { kind: 'link', path: v.path, text: toText(v) };
    if (typeof v === 'string') {
      var l = linkFromString(v, c);
      if (l) return { kind: 'link', path: l.path, text: toText(l) };
    }
    if (typeof v === 'number') return { kind: 'number', text: toText(v) };
    return { kind: 'text', text: toText(v) };
  }

  /**
   * Plan + execute one view. Pure apart from env.load(). Reads note content
   * lazily: only rows whose filter outcome depends on note content are read
   * first; then, only if sorting / grouping / summaries need properties, the
   * remaining matches; otherwise only the rows actually displayed.
   *
   * env: { content(row), load(rows) -> Promise, resolve, rowByPath, thisRow, now }
   * opts: { displayCount, maxReads, sort: [{id, dir}] override, cancelled() }
   */
  function computeView(model, viewIndex, rows, env, opts) {
    opts = opts || {};
    var view = model.views[viewIndex];
    if (!view) return Promise.resolve(null);
    var displayCount = opts.displayCount || 200;
    var ctxs = new Map();
    function ctxFor(row) {
      var c = ctxs.get(row);
      if (!c) { c = makeCtx(model, row, env); ctxs.set(row, c); }
      return c;
    }
    var stats = { reads: 0, rounds: 0 };
    function resetClauses(f) {
      if (!f) return;
      if (f.kind === 'expr') { f.errors = 0; f.sample = ''; } else f.children.forEach(resetClauses);
    }
    function needContent(row) { return row.isNote !== false && !env.content(row); }

    function plan() {
      resetClauses(view.filter);
      var run = { clauseErrors: [] };
      var matched = [], need = [], uncertain = 0;
      if (view.broken) return { done: true, result: emptyResult() };
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i], s = filterState(view.filter, ctxFor(r), run);
        if (s === N) need.push(r);
        else if (s === T) matched.push(r);
        else if (s === U) { matched.push(r); uncertain++; }
      }
      if (need.length) return { need: need, phase: 'filter' };
      if (view.needs.sort || view.needs.group || view.needs.summaries) {
        need = matched.filter(needContent);
        if (need.length) return { need: need, phase: 'sort' };
      }
      // Sort (multi-key) with stable path tie-break.
      var sortKeys = view.sort;
      if (opts.sort && opts.sort.length) sortKeys = opts.sort.map(function (s) { return { ref: propRef(s.id, model), dir: s.dir === 'desc' ? 'desc' : 'asc' }; });
      var keyed = matched.map(function (r) {
        var c = ctxFor(r);
        return { row: r, keys: sortKeys.map(function (s) { return safeValue(s.ref, c); }) };
      });
      keyed.sort(function (a, b) {
        for (var k = 0; k < sortKeys.length; k++) {
          var x = a.keys[k], y = b.keys[k], ex = isEmptyValue(x), ey = isEmptyValue(y);
          if (ex || ey) { if (ex !== ey) return ex ? 1 : -1; continue; } // empties last in both directions
          var cmp = sortCompare(x, y);
          if (cmp) return sortKeys[k].dir === 'desc' ? -cmp : cmp;
        }
        return compareText(a.row.path, b.row.path);
      });
      var ordered = keyed.map(function (k) { return k.row; });
      var total = ordered.length;
      if (view.limit) ordered = ordered.slice(0, view.limit);
      // Grouping.
      var groups;
      if (view.groupBy) {
        var gmap = new Map(), glist = [];
        ordered.forEach(function (r) {
          var gv = safeValue(view.groupBy.ref, ctxFor(r));
          var key = isEmptyValue(gv) ? '\u0000empty' : typeName(gv) + ':' + toText(gv).toLowerCase();
          var g = gmap.get(key);
          if (!g) { g = { key: key, value: isEmptyValue(gv) ? null : gv, label: isEmptyValue(gv) ? '(empty)' : toText(gv), rows: [] }; gmap.set(key, g); glist.push(g); }
          g.rows.push(r);
        });
        glist.sort(function (a, b) {
          if (a.value == null || b.value == null) return a.value == null ? (b.value == null ? 0 : 1) : -1;
          var cmp = sortCompare(a.value, b.value);
          return view.groupBy.dir === 'desc' ? -cmp : cmp;
        });
        groups = glist;
      } else groups = [{ key: '', value: null, label: null, rows: ordered }];
      // Display window across groups.
      var shown = 0, display = [];
      groups.forEach(function (g) {
        var take = Math.max(0, Math.min(g.rows.length, displayCount - shown));
        g.shownRows = g.rows.slice(0, take);
        shown += take;
        display = display.concat(g.shownRows);
      });
      if (view.needs.columns) {
        need = display.filter(needContent);
        if (need.length) return { need: need, phase: 'columns' };
      }
      // Cells + summaries.
      var colErrors = view.columns.map(function () { return 0; });
      var outGroups = groups.map(function (g) {
        return {
          label: g.label, count: g.rows.length,
          rows: g.shownRows.map(function (r) {
            var c = ctxFor(r);
            var cells = view.columns.map(function (ref, ci) {
              var v;
              try { v = ref.problem && ref.kind !== 'formula' ? null : propValue(ref, c); }
              catch (e) {
                if (e === NEED || e === SKIPPED) return { kind: 'pending', text: '…' };
                colErrors[ci]++;
                return { kind: 'error', text: errText(e) };
              }
              return cellOf(v, c, ref.kind === 'file' && ref.key === 'tags');
            });
            var image = view.image && view.renderType === 'cards' ? cellOf(safeValue(view.image, c), c) : null;
            return { path: r.path, title: baseName(r.path), isNote: r.isNote !== false, cells: cells, image: image };
          }),
          summaries: summariesFor(g.rows)
        };
      });
      function summariesFor(list) {
        return view.summaries.map(function (s) {
          var c0 = makeCtx(model, null, env);
          var vals = list.map(function (r) { return safeValue(s.ref, ctxFor(r)); });
          var res = computeSummary(s, vals, c0);
          return { id: s.id, name: s.name, cell: cellOf(res, c0) };
        });
      }
      var runtime = [];
      collectClauseErrors(view.filter, runtime, view);
      view.columns.forEach(function (ref, ci) {
        if (colErrors[ci]) runtime.push(diag('warn', view.where, 'Column "' + ref.id + '" failed on ' + colErrors[ci] + ' shown row' + (colErrors[ci] === 1 ? '' : 's') + '.'));
      });
      if (uncertain) runtime.push(diag('warn', view.where, uncertain + ' row' + (uncertain === 1 ? ' is' : 's are') + ' included because a filter could not be evaluated for ' + (uncertain === 1 ? 'it' : 'them') + '.'));
      return {
        done: true,
        result: {
          view: view, groups: outGroups, grouped: !!view.groupBy, matched: total, limited: ordered.length,
          shown: shown, hasMore: shown < ordered.length, totals: view.groupBy ? summariesFor(ordered) : outGroups[0] ? outGroups[0].summaries : [],
          runtime: runtime, stats: stats, uncertain: uncertain
        }
      };
    }
    function emptyResult() {
      return { view: view, groups: [], grouped: false, matched: 0, limited: 0, shown: 0, hasMore: false, totals: [], runtime: [], stats: stats, uncertain: 0 };
    }
    function step() {
      if (opts.cancelled && opts.cancelled()) return Promise.resolve(null);
      var p = plan();
      if (p.done) return Promise.resolve(p.result);
      stats.rounds++;
      if (stats.rounds > 6) return Promise.reject(new Error('Could not finish loading note properties.'));
      return Promise.resolve(env.load(p.need, p.phase)).then(function () {
        stats.reads += p.need.length;
        return step();
      });
    }
    return step();
  }

  function safeValue(ref, c) {
    try { return ref.problem && ref.kind !== 'formula' ? null : propValue(ref, c); }
    catch (e) { return null; }
  }

  function collectClauseErrors(f, out, view) {
    if (!f) return;
    if (f.kind === 'expr') {
      if (f.errors) out.push(diag('warn', f.where, 'Filter "' + f.src + '" failed on ' + f.errors + ' file' + (f.errors === 1 ? '' : 's') + ' (treated as false), e.g. ' + f.sample));
      return;
    }
    f.children.forEach(function (ch) { collectClauseErrors(ch, out, view); });
  }

  /* ----------------------- Note content entries --------------------- */

  /** Extract and parse YAML front matter from Markdown. */
  function parseFrontmatter(content) {
    var text = str(content);
    var m = /^﻿?---[ \t]*\r?\n/.exec(text);
    if (!m) return { data: {} };
    var rest = text.slice(m[0].length);
    var close = /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(rest);
    if (!close) return { data: {}, error: 'Front matter is not closed with ---' };
    var y = rest.slice(0, close.index);
    if (!y.trim()) return { data: {} };
    var Y = yamlLib(), data;
    try {
      if (Y) {
        var doc = Y.parseDocument(y, { uniqueKeys: false, maxAliasCount: 50 });
        if (doc.errors.length) return { data: {}, error: str(doc.errors[0].message).split('\n')[0] };
        data = doc.toJS({ maxAliasCount: 50 });
      } else data = parseYaml(y);
    } catch (e) { return { data: {}, error: errText(e) }; }
    data = cleanValue(data);
    return { data: typeName(data) === 'object' ? data : {} };
  }

  /** Build a cached content entry from a host 'read' result. */
  function entryFromRead(res) {
    res = res || {};
    var content = str(res.content);
    var fm = parseFrontmatter(content);
    var embeds = [], re = /!\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g, m;
    while ((m = re.exec(content)) && embeds.length < 1000) embeds.push(m[1].trim());
    return {
      fm: fm.data, error: fm.error || null,
      links: (Array.isArray(res.links) ? res.links : []).map(function (l) {
        return { target: str(l && l.target), path: l && typeof l.path === 'string' ? normPath(l.path) : null };
      }),
      backlinks: (Array.isArray(res.backlinks) ? res.backlinks : []).map(function (b) { return normPath(b && b.path); }).filter(Boolean),
      embeds: embeds
    };
  }

  /** Rows for Bases: every listed file (notes carry tags; attachments do not). */
  function buildBaseRows(list) {
    var rows = buildRows(list);
    rows.forEach(function (r) { r.isNote = true; });
    var seen = Object.create(null);
    rows.forEach(function (r) { seen[r.path.toLowerCase()] = true; });
    (Array.isArray(list && list.files) ? list.files : []).forEach(function (f) {
      if (!f || typeof f.path !== 'string') return;
      var p = normPath(f.path);
      if (!p || seen[p.toLowerCase()]) return;
      seen[p.toLowerCase()] = true;
      rows.push({ path: p, title: baseName(p), folder: folderOf(p), tags: [], size: Number(f.size) || 0, isNote: false });
    });
    return rows;
  }

  /** Link resolver over rows: exact path, path + .md, then unique basename. */
  function makeResolver(rows) {
    var byPath = new Map(), byName = new Map();
    rows.forEach(function (r) {
      byPath.set(r.path.toLowerCase(), r);
      var b = baseName(r.path).toLowerCase(), f = fileName(r.path).toLowerCase();
      [b, f].forEach(function (k) { if (!byName.has(k)) byName.set(k, r); else if (byName.get(k) !== r && r.isNote !== false && byName.get(k).isNote === false) byName.set(k, r); });
    });
    return {
      resolve: function (target) {
        var t = normPath(target).toLowerCase();
        if (!t) return null;
        var r = byPath.get(t) || byPath.get(t + '.md') || (t.indexOf('/') < 0 ? byName.get(t) : null);
        if (!r && t.indexOf('/') >= 0) { var tail = t.slice(t.lastIndexOf('/') + 1); r = byName.get(tail); if (r && r.path.toLowerCase().slice(-t.length - 3).indexOf(t) < 0) r = null; }
        return r ? r.path : null;
      },
      rowByPath: function (p) { return byPath.get(normPath(p).toLowerCase()) || null; }
    };
  }

  /** Run async jobs with bounded concurrency. */
  function mapLimit(items, limit, fn, onEach) {
    var i = 0, done = 0;
    return new Promise(function (resolve) {
      if (!items.length) { resolve(); return; }
      var active = 0;
      function next() {
        while (active < limit && i < items.length) {
          active++;
          run(items[i++]);
        }
      }
      function run(item) {
        Promise.resolve().then(function () { return fn(item); }).then(function () {}, function () {}).then(function () {
          active--; done++;
          if (onEach) onEach(done, items.length);
          if (done === items.length) resolve(); else next();
        });
      }
      next();
    });
  }

  /**
   * Content cache + loader around a host reader.
   * reader(path) -> Promise<{content, links, backlinks}>
   */
  function makeContentStore(reader, opts) {
    opts = opts || {};
    var cache = new Map(), budget = { reads: 0, max: opts.maxReads || 5000 };
    var store = {
      cache: cache, budget: budget, errors: 0, skipped: 0, tooLarge: 0,
      content: function (row) {
        var e = cache.get(row.path);
        if (!e) return null;
        if (e.skipped) return 'skipped';
        if (e.size !== row.size) return null;
        return e;
      },
      load: function (rows, onProgress, isCancelled) {
        var todo = rows.filter(function (r) { return !store.content(r); });
        var allowed = [];
        todo.forEach(function (r) {
          if (r.size != null && r.size > MAX_NOTE_BYTES) {
            cache.set(r.path, { fm: {}, links: [], backlinks: [], embeds: [], error: 'too large to read', size: r.size });
            store.tooLarge++;
          } else if (budget.reads >= budget.max) {
            cache.set(r.path, { skipped: true, size: r.size });
            store.skipped++;
          } else { budget.reads++; allowed.push(r); }
        });
        return mapLimit(allowed, opts.concurrency || 6, function (r) {
          if (isCancelled && isCancelled()) return null;
          return Promise.resolve(reader(r.path)).then(function (res) {
            var e = entryFromRead(res);
            e.size = r.size;
            if (e.error) store.errors++;
            cache.set(r.path, e);
          }, function (err) {
            store.errors++;
            cache.set(r.path, { fm: {}, links: [], backlinks: [], embeds: [], error: errText(err), size: r.size });
          });
        }, onProgress);
      },
      invalidate: function (rows) {
        var live = new Map();
        rows.forEach(function (r) { live.set(r.path, r.size); });
        Array.from(cache.keys()).forEach(function (p) {
          var e = cache.get(p);
          if (!live.has(p) || live.get(p) !== e.size || e.skipped) cache.delete(p);
        });
        store.errors = 0; store.skipped = 0; store.tooLarge = 0;
      },
      clear: function () { cache.clear(); budget.reads = 0; store.errors = 0; store.skipped = 0; store.tooLarge = 0; }
    };
    return store;
  }

  /* ------------------------ Structured editing ---------------------- */

  function detectStyle(text) {
    // Keep "key:\n- item" (unindented sequences) when the source uses it.
    var unindented = /(^|\n)([ ]*)[^\s#\-][^\n]*:[ \t]*\n\2- /.test(text);
    var indented = /(^|\n)([ ]*)[^\s#\-][^\n]*:[ \t]*\n\2[ ]+- /.test(text);
    var m = /\n( +)\S/.exec(text);
    var indent = m ? Math.min(8, Math.max(2, m[1].length)) : 2;
    var padded = /[\[{] [^\s\]}]/.test(text), tight = /[\[{][^\s\]}]/.test(text);
    return { indentSeq: !(unindented && !indented), indent: indent === 4 ? 4 : 2, flowCollectionPadding: padded || !tight };
  }

  function editDoc(text) {
    var Y = yamlLib();
    if (!Y) throw new Error('Structured editing needs the YAML library.');
    var doc = Y.parseDocument(text, { prettyErrors: true, uniqueKeys: true, maxAliasCount: 100 });
    if (doc.errors.length) throw new Error('Fix the YAML errors before using the editor: ' + str(doc.errors[0].message).split('\n')[0]);
    if (doc.contents == null) doc.contents = doc.createNode({});
    if (!Y.isMap(doc.contents)) throw new Error('The file must be a mapping at the top level.');
    return { Y: Y, doc: doc };
  }

  function setValue(Y, doc, path, value) {
    if (value === undefined || value === null || (Array.isArray(value) && !value.length && path[path.length - 1] !== 'views')) {
      if (doc.hasIn(path)) doc.deleteIn(path);
      return;
    }
    var old = doc.hasIn(path) ? doc.getIn(path, true) : null;
    if (old && Y.isScalar(old) && typeof value !== 'object') {
      if (old.value !== value) old.value = value;
      return;
    }
    var node = doc.createNode(value);
    if (old && Y.isCollection(old) && Y.isCollection(node)) {
      node.flow = old.flow;
      // Reuse existing scalar nodes in sequences so comments/quoting survive.
      if (Y.isSeq(old) && Y.isSeq(node)) {
        node.items = node.items.map(function (it) {
          if (!Y.isScalar(it)) return it;
          for (var i = 0; i < old.items.length; i++) {
            var o = old.items[i];
            if (Y.isScalar(o) && o.value === it.value && !o.reused) { o.reused = true; return o; }
          }
          return it;
        });
        old.items.forEach(function (o) { if (o && o.reused) delete o.reused; });
      }
    }
    if (old && old.commentBefore) node.commentBefore = old.commentBefore;
    if (old && old.comment) node.comment = old.comment;
    doc.setIn(path, node);
  }

  /**
   * Apply one structured edit to .base text; returns the new text. Everything
   * the edit does not touch (unknown keys, comments, anchors, unsupported view
   * types and options) is preserved by editing the YAML document tree.
   */
  function editBase(text, op) {
    var E = editDoc(str(text)), Y = E.Y, doc = E.doc;
    var views = doc.getIn(['views'], true);
    function viewPath(i) {
      if (!Y.isSeq(views) || !views.items[i] || !Y.isMap(views.items[i])) throw new Error('View ' + (i + 1) + ' cannot be edited here.');
      return ['views', i];
    }
    switch (op.type) {
      case 'setView': { // { view, key, value }
        var vp = viewPath(op.view);
        setValue(Y, doc, vp.concat(op.key), op.value);
        break;
      }
      case 'setSort': {
        setValue(Y, doc, viewPath(op.view).concat('sort'), (op.sort || []).map(function (s) { return { property: s.property, direction: s.direction === 'desc' ? 'DESC' : 'ASC' }; }));
        break;
      }
      case 'setGroupBy': {
        setValue(Y, doc, viewPath(op.view).concat('groupBy'), op.property ? { property: op.property, direction: op.direction === 'desc' ? 'DESC' : 'ASC' } : null);
        break;
      }
      case 'setSummary': {
        var sp = viewPath(op.view).concat(['summaries', op.property]);
        if (op.summary) setValue(Y, doc, sp, op.summary);
        else {
          if (doc.hasIn(sp)) doc.deleteIn(sp);
          var rest = doc.getIn(viewPath(op.view).concat('summaries'), true);
          if (rest && Y.isMap(rest) && !rest.items.length) doc.deleteIn(viewPath(op.view).concat('summaries'));
        }
        break;
      }
      case 'setFilters': { // { view: index|null, mode: 'and'|'or', clauses: [] }
        var fp = op.view == null ? ['filters'] : viewPath(op.view).concat('filters');
        var cur = doc.hasIn(fp) ? doc.getIn(fp, true) : null;
        var clauses = (op.clauses || []).map(str).filter(function (s) { return s.trim(); });
        if (!clauses.length) { if (cur) doc.deleteIn(fp); break; }
        var shape = cur ? simpleFilterShape(cur.toJSON ? cur.toJSON() : null) : null;
        if (cur && !shape) throw new Error('These filters use nested groups; edit them in Source.');
        if (shape && shape.mode === op.mode && Y.isMap(cur)) setValue(Y, doc, fp.concat(op.mode), clauses);
        else setValue(Y, doc, fp, (function () { var o = {}; o[op.mode === 'or' ? 'or' : 'and'] = clauses; return o; })());
        break;
      }
      case 'addView': {
        var nv = op.view || { type: 'table', name: 'New view', order: DEFAULT_ORDER.slice() };
        if (!views) { doc.setIn(['views'], doc.createNode([nv])); }
        else if (!Y.isSeq(views)) throw new Error('"views" is not a list.');
        else views.items.push(doc.createNode(nv));
        break;
      }
      case 'duplicateView': {
        viewPath(op.view);
        var copy = views.items[op.view].clone();
        var nm = copy.get('name');
        copy.set('name', (nm ? str(nm) : 'View ' + (op.view + 1)) + ' copy');
        views.items.splice(op.view + 1, 0, copy);
        break;
      }
      case 'removeView': viewPath(op.view); views.items.splice(op.view, 1); break;
      case 'moveView': {
        viewPath(op.view);
        var to = op.view + op.delta;
        if (to < 0 || to >= views.items.length) break;
        var it = views.items.splice(op.view, 1)[0];
        views.items.splice(to, 0, it);
        break;
      }
      case 'setFormula': { // { name, src, oldName }
        var name = str(op.name).trim();
        if (!/^[A-Za-z_$À-￿][\w$À-￿]*$/.test(name)) throw new Error('Formula names must be identifiers (letters, digits, _).');
        var fm = doc.getIn(['formulas'], true);
        if (op.oldName && op.oldName !== name && fm && Y.isMap(fm)) {
          if (fm.has(name)) throw new Error('A formula named "' + name + '" already exists.');
          var pair = fm.items.filter(function (p) { return p.key && str(p.key.value != null ? p.key.value : p.key) === op.oldName; })[0];
          if (pair) { if (Y.isScalar(pair.key)) pair.key.value = name; else pair.key = doc.createNode(name); }
        } else if (!op.oldName && fm && Y.isMap(fm) && fm.has(name)) throw new Error('A formula named "' + name + '" already exists.');
        setValue(Y, doc, ['formulas', name], str(op.src));
        break;
      }
      case 'removeFormula': {
        if (doc.hasIn(['formulas', op.name])) doc.deleteIn(['formulas', op.name]);
        var fr = doc.getIn(['formulas'], true);
        if (fr && Y.isMap(fr) && !fr.items.length) doc.deleteIn(['formulas']);
        break;
      }
      case 'setDisplayName': {
        var pp = ['properties', op.property, 'displayName'];
        if (op.name) setValue(Y, doc, pp, op.name);
        else if (doc.hasIn(pp)) {
          doc.deleteIn(pp);
          var pr = doc.getIn(['properties', op.property], true);
          if (pr && Y.isMap(pr) && !pr.items.length) doc.deleteIn(['properties', op.property]);
          var all = doc.getIn(['properties'], true);
          if (all && Y.isMap(all) && !all.items.length) doc.deleteIn(['properties']);
        }
        break;
      }
      default: throw new Error('Unknown edit');
    }
    var style = detectStyle(str(text));
    return doc.toString({ lineWidth: 0, indentSeq: style.indentSeq, indent: style.indent, flowCollectionPadding: style.flowCollectionPadding });
  }

  /** {mode, clauses} when a filter node is a flat and/or list (or a single string). */
  function simpleFilterShape(node) {
    if (node == null) return { mode: 'and', clauses: [] };
    if (typeof node === 'string') return { mode: 'and', clauses: [node], single: true };
    if (typeName(node) !== 'object') return null;
    var keys = Object.keys(node);
    if (keys.length !== 1 || (keys[0] !== 'and' && keys[0] !== 'or')) return null;
    var list = node[keys[0]];
    if (!Array.isArray(list) || !list.every(function (x) { return typeof x === 'string'; })) return null;
    return { mode: keys[0], clauses: list.slice() };
  }

  var BASE_TEMPLATE = [
    'filters:',
    '  and:',
    '    - file.ext == "md"',
    'views:',
    '  - type: table',
    '    name: Table',
    '    order:',
    '      - file.name',
    '      - file.folder',
    '      - file.tags',
    ''
  ].join('\n');

  /** Validate a new .base path; returns the normalized path or throws. */
  function validateBasePath(input, folder) {
    var name = str(input).trim().replace(/\\/g, '/');
    if (!name) throw new Error('Enter a file name.');
    if (!/\.base$/i.test(name)) name += '.base';
    var full = normPath((folder ? normPath(folder) + '/' : '') + name);
    var parts = full.split('/');
    if (/^[a-z]:/i.test(name) || name[0] === '/') throw new Error('Use a path inside the vault.');
    parts.forEach(function (p) {
      if (!p || p === '.' || p === '..') throw new Error('Path segments cannot be empty, "." or "..".');
      if (/[<>:"|?*\u0000-\u001f]/.test(p)) throw new Error('File names cannot contain < > : " | ? * or control characters.');
      if (/[. ]$/.test(p)) throw new Error('File names cannot end with a dot or space.');
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(p)) throw new Error('"' + p + '" is a reserved name on Windows.');
      if (p[0] === '.') throw new Error('Hidden names (starting with ".") are not allowed.');
    });
    if (full.length > 240) throw new Error('The path is too long.');
    return full;
  }

  /** Diagnostics for one view: file-level + view static + runtime. */
  function viewReport(model, view, result) {
    var out = model.errors.concat(model.fileReport);
    if (view) out = out.concat(view.report);
    if (result && result.runtime) out = out.concat(result.runtime);
    return out;
  }


  function formatSize(n) {
    if (n == null || !isFinite(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  var core = {
    // Notes table + saved views
    normPath: normPath, folderOf: folderOf, baseName: baseName, fileName: fileName,
    buildRows: buildRows, collectFolders: collectFolders, collectTags: collectTags,
    tagMatches: tagMatches, inFolder: inFolder, normalizeView: normalizeView,
    filterRows: filterRows, sortRows: sortRows, storageKey: storageKey,
    parseStore: parseStore, serializeStore: serializeStore, upsertView: upsertView,
    removeView: removeView, sameQuery: sameQuery, formatSize: formatSize,
    // YAML
    parseYaml: parseYaml, yamlLib: yamlLib, setYamlLib: setYamlLib,
    // Expressions
    tokenize: tokenize, parseExpression: parseExpression, analyze: analyze, compileExpression: compileExpression,
    evaluateExpression: evaluateExpression, toText: toText, truthy: truthy, parseDuration: parseDuration,
    parseDateString: parseDateString, formatDate: formatDate, sortCompare: sortCompare,
    BDate: BDate, BDuration: BDuration, BLink: BLink, BFile: BFile,
    // Bases
    parseBaseSource: parseBaseSource, computeView: computeView, buildBaseRows: buildBaseRows,
    makeResolver: makeResolver, makeContentStore: makeContentStore, entryFromRead: entryFromRead,
    parseFrontmatter: parseFrontmatter, editBase: editBase, simpleFilterShape: simpleFilterShape,
    validateBasePath: validateBasePath, viewReport: viewReport, cellOf: cellOf, mapLimit: mapLimit,
    BASE_TEMPLATE: BASE_TEMPLATE, BUILTIN_SUMMARIES: BUILTIN_SUMMARIES
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  if (!global || !global.document) return;

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */

  var doc = global.document;
  var SCRIPT_SRC = (doc.currentScript && doc.currentScript.src) || '';
  var COLUMNS = {
    title: { label: 'Title' }, folder: { label: 'Folder' }, tags: { label: 'Tags' },
    size: { label: 'Size' }, path: { label: 'Path' }
  };
  var DEFAULT_COLUMNS = ['title', 'folder', 'tags', 'size'];
  var PAGE = 200;

  var ui = null;        // DOM references while open
  var state = null;     // data + current query
  var opener = null;    // element focused before open
  var loadSeq = 0;
  var computeSeq = 0;
  var yamlPromise = null;

  function ensureCss() {
    var links = doc.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      if (/(^|\/)collections\.css(\?|$)/.test(links[i].getAttribute('href') || '')) return;
    }
    var l = doc.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'collections.css';
    l.setAttribute('data-brain-collections', '');
    doc.head.appendChild(l);
  }

  /** Load the vendored YAML library once (classic script, same origin). */
  function ensureYaml() {
    if (yamlLib()) return Promise.resolve(yamlLib());
    if (yamlPromise) return yamlPromise;
    yamlPromise = new Promise(function (resolve) {
      var s = doc.createElement('script');
      var src = 'vendor/yaml/yaml.js';
      try { if (SCRIPT_SRC) src = new URL('vendor/yaml/yaml.js', SCRIPT_SRC).href; } catch (e) { /* keep relative */ }
      s.src = src;
      s.async = true;
      s.setAttribute('data-brain-collections', '');
      s.onload = function () { resolve(yamlLib()); };
      s.onerror = function () { resolve(null); };
      doc.head.appendChild(s);
    });
    return yamlPromise;
  }

  function el(tag, attrs, text) {
    var e = doc.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === false || v == null) return;
      if (k === 'className') e.className = v;
      else e.setAttribute(k, v === true ? '' : String(v));
    });
    if (text != null) e.textContent = String(text);
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function field(label, control, cls) {
    var l = el('label', { className: 'bc-collections-field' + (cls ? ' ' + cls : '') });
    l.appendChild(el('span', null, label));
    l.appendChild(control);
    return l;
  }

  function hostCall(cmd, payload) {
    var b = global.brain;
    if (!b || typeof b.call !== 'function') return Promise.reject(new Error('The local host is not available.'));
    try { return Promise.resolve(b.call(cmd, payload || {})); } catch (e) { return Promise.reject(e); }
  }

  function readStore() {
    try { return parseStore(global.localStorage.getItem(state.storeKey)); }
    catch (e) { return { views: [], active: '' }; }
  }

  function writeStore() {
    try { global.localStorage.setItem(state.storeKey, serializeStore(state.store)); return true; }
    catch (e) { announce('Could not save views: ' + errText(e)); return false; }
  }

  function announce(msg) {
    if (!ui) return;
    ui.live.textContent = '';
    // Re-set on next tick so screen readers repeat identical messages.
    setTimeout(function () { if (ui) ui.live.textContent = msg; }, 30);
  }

  function build() {
    var root = el('div', { className: 'bc-collections-overlay', 'data-brain-collections-overlay': '' });
    var panel = el('div', { className: 'bc-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bc-title', 'aria-describedby': 'bc-desc' });
    root.appendChild(panel);

    var head = el('header', { className: 'bc-head' });
    var titles = el('div', { className: 'bc-titles' });
    titles.appendChild(el('div', { className: 'bc-eyebrow', id: 'bc-vault' }, 'Vault'));
    titles.appendChild(el('h2', { id: 'bc-title' }, 'Collections'));
    titles.appendChild(el('p', { id: 'bc-desc', className: 'bc-collections-sr' },
      'Filter and sort notes, or open a .base file. Use arrow keys in results to move between files and Enter to open one. Ctrl+S saves an edited base. Escape closes.'));
    head.appendChild(titles);
    var closeBtn = el('button', { type: 'button', className: 'bc-icon', 'aria-label': 'Close collections', title: 'Close (Esc)' }, '×');
    head.appendChild(closeBtn);
    panel.appendChild(head);

    var tabs = el('div', { className: 'bc-tabs', role: 'tablist', 'aria-label': 'Collection source' });
    var tabNotes = el('button', { type: 'button', role: 'tab', id: 'bc-tab-notes', 'aria-controls': 'bc-pane-notes', 'aria-selected': 'true', tabindex: '0' }, 'Notes table');
    var tabBase = el('button', { type: 'button', role: 'tab', id: 'bc-tab-base', 'aria-controls': 'bc-pane-base', 'aria-selected': 'false', tabindex: '-1' }, 'Bases');
    tabs.appendChild(tabNotes); tabs.appendChild(tabBase);
    panel.appendChild(tabs);

    /* ---- Notes pane (saved views in localStorage) ---- */
    var paneNotes = el('section', { className: 'bc-pane', id: 'bc-pane-notes', role: 'tabpanel', 'aria-labelledby': 'bc-tab-notes' });
    var viewsBar = el('div', { className: 'bc-views', role: 'group', 'aria-label': 'Saved views' });
    var viewSelect = el('select', { id: 'bc-view' });
    viewsBar.appendChild(field('View', viewSelect));
    var modified = el('span', { className: 'bc-modified', hidden: true }, 'Modified');
    viewsBar.appendChild(modified);
    var saveBtn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Save');
    var saveAsBtn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Save as…');
    var deleteBtn = el('button', { type: 'button', className: 'bc-collections-btn bc-collections-danger' }, 'Delete');
    viewsBar.appendChild(saveBtn); viewsBar.appendChild(saveAsBtn); viewsBar.appendChild(deleteBtn);
    var saveForm = el('form', { className: 'bc-saveform', hidden: true });
    var nameInput = el('input', { type: 'text', maxlength: String(MAX_NAME), autocomplete: 'off', required: true });
    saveForm.appendChild(field('View name', nameInput));
    saveForm.appendChild(el('button', { type: 'submit', className: 'bc-collections-btn bc-collections-primary' }, 'Save view'));
    var cancelSave = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Cancel');
    saveForm.appendChild(cancelSave);
    viewsBar.appendChild(saveForm);
    paneNotes.appendChild(viewsBar);

    var filters = el('div', { className: 'bc-filters', role: 'search', 'aria-label': 'Filter notes' });
    var titleInput = el('input', { type: 'search', placeholder: 'Contains…', autocomplete: 'off', spellcheck: 'false' });
    var tagSelect = el('select');
    var dirSelect = el('select');
    var fSub = el('label', { className: 'bc-collections-check' });
    var subCheck = el('input', { type: 'checkbox', checked: true });
    fSub.appendChild(subCheck);
    fSub.appendChild(el('span', null, 'Include subfolders'));
    var resetBtn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Clear filters');
    [field('Title', titleInput, 'bc-grow'), field('Tag', tagSelect), field('Folder', dirSelect), fSub, resetBtn].forEach(function (n) { filters.appendChild(n); });
    paneNotes.appendChild(filters);

    var tableWrap = el('div', { className: 'bc-tablewrap' });
    var table = el('table', { className: 'bc-table', 'aria-label': 'Notes' });
    var thead = el('thead'); var tbody = el('tbody');
    table.appendChild(thead); table.appendChild(tbody);
    tableWrap.appendChild(table);
    var empty = el('div', { className: 'bc-collections-empty', hidden: true });
    tableWrap.appendChild(empty);
    paneNotes.appendChild(tableWrap);

    /* ---- Bases pane ---- */
    var paneBase = el('section', { className: 'bc-pane', id: 'bc-pane-base', role: 'tabpanel', 'aria-labelledby': 'bc-tab-base', hidden: true });
    var baseBar = el('div', { className: 'bc-views', role: 'toolbar', 'aria-label': 'Base' });
    var baseFileSelect = el('select');
    baseBar.appendChild(field('Base file', baseFileSelect));
    var newBaseBtn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'New base…');
    var importBtn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Import…');
    var importInput = el('input', { type: 'file', accept: '.base,.yaml,.yml,text/plain', className: 'bc-collections-sr', tabindex: '-1', 'aria-hidden': 'true' });
    baseBar.appendChild(newBaseBtn); baseBar.appendChild(importBtn); baseBar.appendChild(importInput);
    var baseViewSelect = el('select', { disabled: true });
    baseBar.appendChild(field('View', baseViewSelect));
    baseBar.appendChild(el('span', { className: 'bc-collections-spacer' }));
    var baseStatus = el('span', { className: 'bc-bstatus' });
    baseBar.appendChild(baseStatus);
    var editBtn = el('button', { type: 'button', className: 'bc-collections-btn', 'aria-pressed': 'false', disabled: true }, 'Edit');
    var revertBtn = el('button', { type: 'button', className: 'bc-collections-btn', disabled: true }, 'Revert');
    var saveBaseBtn = el('button', { type: 'button', className: 'bc-collections-btn bc-collections-primary', disabled: true, title: 'Save (Ctrl+S)' }, 'Save');
    baseBar.appendChild(editBtn); baseBar.appendChild(revertBtn); baseBar.appendChild(saveBaseBtn);
    paneBase.appendChild(baseBar);

    var newForm = el('form', { className: 'bc-views bc-newform', hidden: true, 'aria-label': 'Create a .base file' });
    var newFolder = el('select');
    var newName = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Projects.base', maxlength: '200' });
    newForm.appendChild(field('Folder', newFolder));
    newForm.appendChild(field('File name', newName, 'bc-grow'));
    var newSubmit = el('button', { type: 'submit', className: 'bc-collections-btn bc-collections-primary' }, 'Create');
    var newCancel = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Cancel');
    newForm.appendChild(newSubmit); newForm.appendChild(newCancel);
    var newMsg = el('span', { className: 'bc-binline-err', role: 'alert' });
    newForm.appendChild(newMsg);
    paneBase.appendChild(newForm);

    var alertBar = el('div', { className: 'bc-balert', role: 'alert', hidden: true });
    var alertText = el('span', { className: 'bc-balert-text' });
    var alertActions = el('span', { className: 'bc-balert-actions' });
    alertBar.appendChild(alertText); alertBar.appendChild(alertActions);
    paneBase.appendChild(alertBar);

    var compat = el('details', { className: 'bc-compat', hidden: true });
    var compatSummary = el('summary');
    var compatList = el('ul');
    compat.appendChild(compatSummary); compat.appendChild(compatList);
    paneBase.appendChild(compat);

    var progress = el('div', { className: 'bc-progress', hidden: true });
    paneBase.appendChild(progress);

    var baseBody = el('div', { className: 'bc-basebody' });
    var results = el('div', { className: 'bc-results', role: 'region', 'aria-label': 'Base results' });
    var baseEmpty = el('div', { className: 'bc-collections-empty' }, 'Choose a .base file, create a new one or import one.');
    results.appendChild(baseEmpty);
    baseBody.appendChild(results);

    var editor = el('aside', { className: 'bc-editor', 'aria-label': 'Base editor', hidden: true });
    var etabs = el('div', { className: 'bc-tabs bc-etabs', role: 'tablist', 'aria-label': 'Editor sections' });
    var etabButtons = {};
    var epanes = {};
    [['view', 'View'], ['formulas', 'Formulas'], ['source', 'Source']].forEach(function (d, i) {
      var b = el('button', { type: 'button', role: 'tab', id: 'bc-etab-' + d[0], 'aria-controls': 'bc-epane-' + d[0], 'aria-selected': i === 0 ? 'true' : 'false', tabindex: i === 0 ? '0' : '-1', 'data-etab': d[0] }, d[1]);
      etabs.appendChild(b);
      etabButtons[d[0]] = b;
      epanes[d[0]] = el('div', { className: 'bc-epane', id: 'bc-epane-' + d[0], role: 'tabpanel', 'aria-labelledby': 'bc-etab-' + d[0], hidden: i !== 0 });
    });
    editor.appendChild(etabs);
    var editErr = el('div', { className: 'bc-binline-err', role: 'alert' });
    editor.appendChild(editErr);
    editor.appendChild(epanes.view);
    editor.appendChild(epanes.formulas);
    var sourceArea = el('textarea', { className: 'bc-bsource', spellcheck: 'false', autocomplete: 'off', 'aria-label': '.base source (YAML)', wrap: 'off' });
    epanes.source.appendChild(sourceArea);
    var sourceDiag = el('ul', { className: 'bc-diag', 'aria-live': 'polite' });
    epanes.source.appendChild(sourceDiag);
    editor.appendChild(epanes.source);
    baseBody.appendChild(editor);
    paneBase.appendChild(baseBody);

    panel.appendChild(paneNotes);
    panel.appendChild(paneBase);

    var foot = el('footer', { className: 'bc-foot' });
    var count = el('span', { className: 'bc-count' }, 'Loading…');
    var live = el('span', { className: 'bc-collections-sr', role: 'status', 'aria-live': 'polite' });
    var reload = el('button', { type: 'button', className: 'bc-collections-btn', title: 'Re-read the vault and note properties' }, 'Reload');
    foot.appendChild(count); foot.appendChild(live);
    foot.appendChild(el('span', { className: 'bc-collections-spacer' }));
    foot.appendChild(reload);
    panel.appendChild(foot);

    return {
      root: root, panel: panel, closeBtn: closeBtn, vault: titles.firstChild,
      tabNotes: tabNotes, tabBase: tabBase, paneNotes: paneNotes, paneBase: paneBase,
      viewSelect: viewSelect, modified: modified, saveBtn: saveBtn, saveAsBtn: saveAsBtn, deleteBtn: deleteBtn,
      saveForm: saveForm, nameInput: nameInput, cancelSave: cancelSave,
      titleInput: titleInput, tagSelect: tagSelect, dirSelect: dirSelect, subCheck: subCheck, resetBtn: resetBtn,
      table: table, thead: thead, tbody: tbody, empty: empty,
      baseFileSelect: baseFileSelect, newBaseBtn: newBaseBtn, importBtn: importBtn, importInput: importInput,
      baseViewSelect: baseViewSelect, baseStatus: baseStatus, editBtn: editBtn, revertBtn: revertBtn, saveBaseBtn: saveBaseBtn,
      newForm: newForm, newFolder: newFolder, newName: newName, newCancel: newCancel, newMsg: newMsg,
      alertBar: alertBar, alertText: alertText, alertActions: alertActions,
      compat: compat, compatSummary: compatSummary, compatList: compatList, progress: progress,
      results: results, baseEmpty: baseEmpty, editor: editor, etabButtons: etabButtons, epanes: epanes, editErr: editErr,
      sourceArea: sourceArea, sourceDiag: sourceDiag,
      count: count, live: live, reload: reload
    };
  }

  /* --------------------------- Rendering ---------------------------- */

  function fillSelect(select, options, value) {
    while (select.firstChild) select.removeChild(select.firstChild);
    options.forEach(function (o) {
      var opt = el('option', { value: o.value }, o.label);
      select.appendChild(opt);
    });
    select.value = value;
    if (select.value !== value && options.length) select.value = options[0].value;
  }

  function renderFilterOptions() {
    var q = state.query;
    var tagOpts = [{ value: '', label: 'Any tag' }].concat(state.tags.map(function (t) {
      return { value: t.tag, label: '#' + t.tag + ' (' + t.count + ')' };
    }));
    var hasTag = !q.tag || state.tags.some(function (t) { return t.tag.toLowerCase() === q.tag.toLowerCase(); });
    if (!hasTag) tagOpts.push({ value: q.tag, label: '#' + q.tag + ' (0)' });
    var tagVal = q.tag;
    state.tags.forEach(function (t) { if (t.tag.toLowerCase() === q.tag.toLowerCase()) tagVal = t.tag; });
    fillSelect(ui.tagSelect, tagOpts, tagVal);

    var dirOpts = [{ value: '*', label: 'All folders' }, { value: '', label: '/ (vault root)' }].concat(
      state.folders.map(function (f) { return { value: f, label: f }; }));
    if (q.dir !== '*' && q.dir !== '' && state.folders.indexOf(q.dir) < 0) dirOpts.push({ value: q.dir, label: q.dir + ' (missing)' });
    fillSelect(ui.dirSelect, dirOpts, q.dir);
    ui.subCheck.checked = q.sub;
    ui.subCheck.disabled = q.dir === '*';
    if (ui.titleInput.value !== q.title) ui.titleInput.value = q.title;
  }

  function renderViews() {
    var opts = [{ value: '', label: 'All notes (unsaved)' }].concat(state.store.views.map(function (v) {
      return { value: v.name, label: v.name };
    }));
    fillSelect(ui.viewSelect, opts, state.activeView);
    updateModified();
  }

  function activeViewObj() {
    var k = state.activeView.toLowerCase();
    for (var i = 0; i < state.store.views.length; i++) if (state.store.views[i].name.toLowerCase() === k) return state.store.views[i];
    return null;
  }

  function updateModified() {
    var v = activeViewObj();
    var isMod = v ? !sameQuery(v, state.query) : !sameQuery(defaultView(), state.query);
    ui.modified.hidden = !isMod;
    ui.saveBtn.disabled = !v || !isMod;
    ui.deleteBtn.disabled = !v;
  }

  function sortHeader(thead, columns, sortKey, sortDir, onSort) {
    while (thead.firstChild) thead.removeChild(thead.firstChild);
    var tr = el('tr');
    columns.forEach(function (key) {
      var active = key === sortKey;
      var th = el('th', { scope: 'col', className: 'bc-col-' + key, 'aria-sort': onSort ? (active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none') : false });
      if (onSort) {
        var b = el('button', { type: 'button', className: 'bc-sort' + (active ? ' bc-active' : '') });
        b.appendChild(el('span', null, COLUMNS[key].label));
        b.appendChild(el('span', { className: 'bc-arrow', 'aria-hidden': 'true' }, active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'));
        b.title = 'Sort by ' + COLUMNS[key].label.toLowerCase();
        b.addEventListener('click', function () { onSort(key); });
        th.appendChild(b);
      } else {
        th.textContent = COLUMNS[key].label;
      }
      tr.appendChild(th);
    });
    thead.appendChild(tr);
  }

  function renderBody(tbody, rows, columns) {
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    var frag = doc.createDocumentFragment();
    rows.forEach(function (r) {
      var tr = el('tr', { 'data-path': r.path });
      columns.forEach(function (key) {
        var td = el(key === 'title' ? 'th' : 'td', key === 'title' ? { scope: 'row', className: 'bc-col-title' } : { className: 'bc-col-' + key });
        if (key === 'title') {
          var b = el('button', { type: 'button', className: 'bc-open', 'data-path': r.path, title: 'Open ' + r.path, tabindex: '-1' }, r.title);
          td.appendChild(b);
        } else if (key === 'folder') {
          td.textContent = r.folder || '/';
          if (!r.folder) td.className += ' bc-dim';
        } else if (key === 'tags') {
          if (!r.tags.length) { td.textContent = '—'; td.className += ' bc-dim'; }
          r.tags.forEach(function (t) { td.appendChild(el('span', { className: 'bc-tag' }, '#' + t)); });
        } else if (key === 'size') {
          td.textContent = formatSize(r.size);
        } else {
          td.textContent = r.path;
        }
        tr.appendChild(td);
      });
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
    // Roving tabindex: exactly one open-button is in the tab order.
    var first = tbody.querySelector('.bc-open');
    if (first) first.setAttribute('tabindex', '0');
  }

  function renderTable(keepFocusPath) {
    var q = state.query;
    var rows = sortRows(filterRows(state.rows, q), q.sortKey, q.sortDir);
    state.visible = rows;
    sortHeader(ui.thead, DEFAULT_COLUMNS, q.sortKey, q.sortDir, onSortClick);
    renderBody(ui.tbody, rows, DEFAULT_COLUMNS);
    if (keepFocusPath) setRovingByPath(ui.tbody, keepFocusPath, false);
    ui.empty.hidden = rows.length > 0;
    ui.empty.textContent = state.rows.length ? 'No notes match these filters.' : 'This vault has no notes yet.';
    var msg = rows.length + ' of ' + state.rows.length + ' note' + (state.rows.length === 1 ? '' : 's');
    ui.count.textContent = msg;
    updateModified();
    return msg;
  }

  function setRovingByPath(tbody, path, focus) {
    var btns = tbody.querySelectorAll('.bc-open');
    var target = null;
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('tabindex', '-1');
      if (btns[i].getAttribute('data-path') === path) target = btns[i];
    }
    target = target || btns[0];
    if (target) { target.setAttribute('tabindex', '0'); if (focus) target.focus(); }
  }

  /* ---------------------------- Actions ----------------------------- */

  function onSortClick(key) {
    var q = state.query;
    if (q.sortKey === key) q.sortDir = q.sortDir === 'asc' ? 'desc' : 'asc';
    else { q.sortKey = key; q.sortDir = key === 'size' ? 'desc' : 'asc'; }
    renderTable();
    var btn = ui.thead.querySelector('.bc-col-' + key + ' button');
    if (btn) btn.focus();
    announce('Sorted by ' + COLUMNS[key].label.toLowerCase() + ', ' + (q.sortDir === 'asc' ? 'ascending' : 'descending'));
  }

  function setQuery(patch, silent) {
    // Flush any pending title edit so other controls never revert typed text.
    clearTimeout(titleTimer);
    if (!Object.prototype.hasOwnProperty.call(patch, 'title')) patch.title = ui.titleInput.value;
    Object.keys(patch).forEach(function (k) { state.query[k] = patch[k]; });
    state.query = normalizeView(state.query);
    renderFilterOptions();
    var msg = renderTable();
    if (!silent) announce(msg);
  }

  var titleTimer = null;
  function onTitleInput() {
    clearTimeout(titleTimer);
    titleTimer = setTimeout(function () { if (ui) setQuery({ title: ui.titleInput.value }); }, 120);
  }

  function switchView(name) {
    state.activeView = name;
    var v = activeViewObj();
    if (!v) state.activeView = '';
    state.query = normalizeView(v || defaultView());
    state.store.active = state.activeView;
    writeStore();
    renderViews();
    renderFilterOptions();
    var msg = renderTable();
    announce((v ? 'View "' + v.name + '"' : 'All notes') + ': ' + msg);
  }

  function showSaveForm() {
    ui.saveForm.hidden = false;
    ui.nameInput.value = state.activeView || '';
    ui.nameInput.focus();
    ui.nameInput.select();
  }

  function hideSaveForm(focusBack) {
    ui.saveForm.hidden = true;
    if (focusBack) ui.saveAsBtn.focus();
  }

  function saveCurrentAs(name) {
    var q = normalizeView(state.query);
    q.name = str(name).trim();
    try { state.store.views = upsertView(state.store.views, q); }
    catch (e) { announce(errText(e)); return false; }
    state.activeView = q.name;
    // Use the stored casing if the name matched an existing view.
    var v = activeViewObj(); if (v) state.activeView = v.name;
    state.store.active = state.activeView;
    if (!writeStore()) return false;
    renderViews();
    announce('Saved view "' + state.activeView + '"');
    return true;
  }

  function deleteActiveView() {
    var v = activeViewObj();
    if (!v) return;
    state.store.views = removeView(state.store.views, v.name);
    state.activeView = '';
    state.store.active = '';
    writeStore();
    renderViews();
    ui.viewSelect.focus();
    announce('Deleted view "' + v.name + '". Filters kept as an unsaved view.');
  }

  function openNote(path) {
    var fn = global.brainOpenNote;
    if (typeof fn !== 'function') { announce('Opening notes is not available in this window.'); return; }
    guardDiscard('Open ' + path + ' and discard unsaved changes to the base?', function () {
      close();
      try {
        var r = fn(path);
        if (r && typeof r.then === 'function') r.then(null, function () {});
      } catch (e) { /* host reports its own errors */ }
    });
  }

  /* ------------------------------ Bases ----------------------------- */

  function normText(t) { return str(t).replace(/\r\n?/g, '\n'); }
  function baseDirty() { var b = state && state.base; return !!b && (b.savedText === null || b.text !== b.savedText); }
  function curView() { var b = state.base; return b && b.model.views[b.viewIndex] || null; }
  function rawViews() { var b = state.base; return b && b.model.data && Array.isArray(b.model.data.views) ? b.model.data.views : []; }

  function showAlert(text, actions) {
    clear(ui.alertActions);
    ui.alertText.textContent = text;
    (actions || []).forEach(function (a) {
      var btn = el('button', { type: 'button', className: 'bc-collections-btn' + (a.primary ? ' bc-collections-primary' : '') + (a.danger ? ' bc-collections-danger' : '') }, a.label);
      btn.addEventListener('click', function () { a.fn(); });
      ui.alertActions.appendChild(btn);
    });
    ui.alertBar.hidden = false;
    var first = ui.alertActions.querySelector('button');
    if (first) first.focus();
  }
  function hideAlert() { if (ui) { ui.alertBar.hidden = true; clear(ui.alertActions); } }

  /** Run fn now, or after the user confirms discarding unsaved base edits. */
  function guardDiscard(question, fn, onCancel) {
    if (!baseDirty()) { fn(); return; }
    if (state.tab !== 'base') selectTab('base');
    showAlert(question, [
      { label: 'Discard changes', danger: true, fn: function () { hideAlert(); state.base.savedText = state.base.text; fn(); } },
      { label: 'Keep editing', fn: function () { hideAlert(); if (onCancel) onCancel(); if (ui) ui.saveBaseBtn.focus(); } }
    ]);
  }

  function renderBaseFileOptions() {
    var b = state.base;
    var opts = [{ value: '', label: state.baseFiles.length ? 'Choose a .base file…' : 'No .base files in vault' }]
      .concat(state.baseFiles.map(function (p) { return { value: p, label: p }; }));
    var val = '';
    if (b && b.path) {
      val = b.path;
      if (state.baseFiles.indexOf(b.path) < 0) opts.push({ value: b.path, label: b.path });
    } else if (b) { opts.push({ value: '#draft', label: 'Unsaved: ' + b.label }); val = '#draft'; }
    fillSelect(ui.baseFileSelect, opts, val);
  }

  function renderBaseChrome() {
    var b = state.base;
    renderBaseFileOptions();
    var views = b ? b.model.views : [];
    fillSelect(ui.baseViewSelect, views.length ? views.map(function (v, i) {
      var t = v.type !== v.renderType ? ' (' + v.type + ' → table)' : v.renderType !== 'table' ? ' (' + v.renderType + ')' : '';
      return { value: String(i), label: v.name + t };
    }) : [{ value: '', label: '—' }], b ? String(b.viewIndex) : '');
    ui.baseViewSelect.disabled = !views.length;
    var dirty = baseDirty();
    ui.editBtn.disabled = !b;
    ui.editBtn.setAttribute('aria-pressed', String(!!state.editing));
    ui.editBtn.textContent = state.editing ? 'Close editor' : 'Edit';
    ui.revertBtn.disabled = !b || !dirty || b.savedText === null;
    ui.saveBaseBtn.disabled = !b || !dirty || !!b.saving;
    ui.saveBaseBtn.textContent = b && !b.path ? 'Save as…' : 'Save';
    var status = '';
    if (b) {
      if (b.saving) status = 'Saving…';
      else if (b.conflict) status = 'Changed on disk';
      else if (!b.model.ok) status = 'YAML errors';
      else if (dirty) status = b.path ? 'Unsaved changes' : 'Not saved yet';
      else status = 'Saved';
    }
    ui.baseStatus.textContent = status;
    ui.baseStatus.className = 'bc-bstatus' + (b && (!b.model.ok || b.conflict) ? ' bc-bstatus-bad' : dirty ? ' bc-bstatus-dirty' : '');
    ui.editor.hidden = !b || !state.editing;
    ui.paneBase.classList.toggle('bc-editing', !!(b && state.editing));
  }

  function renderCompat(result) {
    var b = state.base;
    if (!b) { ui.compat.hidden = true; return; }
    var v = curView();
    var items = viewReport(b.model, v, result);
    var store = state.content;
    if (store && store.errors) items.push({ level: 'warn', where: 'notes', text: store.errors + ' note' + (store.errors === 1 ? '' : 's') + ' could not be read or have invalid front matter; their properties are empty.' });
    if (store && store.tooLarge) items.push({ level: 'info', where: 'notes', text: store.tooLarge + ' note' + (store.tooLarge === 1 ? ' is' : 's are') + ' larger than 4 MB; properties were not read.' });
    if (store && store.skipped) items.push({ level: 'warn', where: 'notes', text: 'Stopped after reading ' + store.budget.max + ' notes; ' + store.skipped + ' were not read and are treated as unknown.', action: 'readAll' });
    clear(ui.compatList);
    var counts = { error: 0, warn: 0, info: 0 };
    items.forEach(function (d) {
      counts[d.level] = (counts[d.level] || 0) + 1;
      var li = el('li', { className: 'bc-d-' + d.level });
      li.appendChild(el('span', { className: 'bc-d-level' }, d.level === 'error' ? 'Error' : d.level === 'warn' ? 'Warning' : 'Note'));
      li.appendChild(el('span', { className: 'bc-d-where' }, d.where + (d.line ? ' · line ' + d.line : '')));
      li.appendChild(el('span', null, d.text));
      if (d.action === 'readAll') {
        var btn = el('button', { type: 'button', className: 'bc-collections-btn' }, 'Read all notes');
        btn.addEventListener('click', function () {
          store.budget.max = Infinity;
          store.invalidate(state.baseRows);
          schedulePreview(0);
        });
        li.appendChild(btn);
      }
      ui.compatList.appendChild(li);
    });
    ui.compat.hidden = !items.length;
    var parts = [];
    if (counts.error) parts.push(counts.error + ' error' + (counts.error === 1 ? '' : 's'));
    if (counts.warn) parts.push(counts.warn + ' warning' + (counts.warn === 1 ? '' : 's'));
    if (counts.info) parts.push(counts.info + ' note' + (counts.info === 1 ? '' : 's'));
    ui.compatSummary.textContent = 'Compatibility for ' + (v ? '"' + v.name + '"' : 'this base') + ': ' + parts.join(', ') +
      ' · parser: ' + b.model.parser;
    if (counts.error) ui.compat.open = true;
  }

  function setBaseText(text, fromSource) {
    var b = state.base;
    b.text = normText(text);
    b.model = parseBaseSource(b.text);
    if (b.viewIndex >= b.model.views.length) b.viewIndex = Math.max(0, b.model.views.length - 1);
    if (!fromSource && ui.sourceArea.value !== b.text) ui.sourceArea.value = b.text;
    renderSourceDiag();
    renderBaseChrome();
    renderEditor();
    if (b.model.ok) { b.lastGood = b.model; schedulePreview(fromSource ? 250 : 0); }
    else {
      renderCompat(null);
      ui.count.textContent = 'Fix the YAML errors to update the preview';
    }
  }

  function openBaseDraft(opts) {
    state.base = {
      path: opts.path || null, label: opts.label || opts.path || 'Untitled.base', origin: opts.origin,
      savedText: opts.savedText === undefined ? null : normText(opts.savedText), revision: opts.revision || null,
      text: '', model: null, viewIndex: 0, displayCount: PAGE, conflict: false, saving: false
    };
    hideAlert();
    setBaseText(opts.text, false);
    var v = state.base.model.views.length;
    announce('Loaded ' + state.base.label + (state.base.model.ok ? ' with ' + v + ' view' + (v === 1 ? '' : 's') : ' (has YAML errors)'));
  }

  function chooseBaseFile(path) {
    if (path === '#draft') return Promise.resolve();
    if (state.base && state.base.path === path && path) return Promise.resolve();
    var finished;
    var done = new Promise(function (resolve) { finished = resolve; });
    guardDiscard('Switch files and discard unsaved changes to the base?', function () {
      if (!path) { state.base = null; computeSeq++; renderBaseAll(); finished(); return; }
      var seq = ++loadSeq;
      clear(ui.results);
      ui.results.appendChild(el('div', { className: 'bc-collections-empty' }, 'Reading ' + path + '…'));
      Promise.all([hostCall('document.read', { path: path }), ensureYaml()]).then(function (res) {
        if (!ui || seq !== loadSeq) return;
        var r = res[0] || {};
        if (typeof r.content !== 'string') throw new Error('The host returned no content.');
        openBaseDraft({ path: path, label: path, origin: 'vault', text: r.content, savedText: r.content, revision: r.revision || null });
      }).catch(function (e) {
        if (!ui || seq !== loadSeq) return;
        state.base = null;
        renderBaseAll();
        showAlert('Could not read ' + path + ': ' + errText(e), [{ label: 'Dismiss', fn: hideAlert }]);
      }).then(finished, finished);
    }, function () { renderBaseFileOptions(); finished(); });
    return done;
  }

  function renderBaseAll() {
    renderBaseChrome();
    renderEditor();
    if (!state.base) {
      clear(ui.results);
      ui.results.appendChild(ui.baseEmpty);
      ui.compat.hidden = true;
      ui.progress.hidden = true;
      ui.count.textContent = state.baseFiles.length + ' .base file' + (state.baseFiles.length === 1 ? '' : 's') + ' in vault';
    } else if (state.base.model.ok) schedulePreview(0);
  }

  /* ---- preview ---- */

  var previewTimer = null;
  function schedulePreview(delay) {
    clearTimeout(previewTimer);
    var seq = ++computeSeq;
    previewTimer = setTimeout(function () { runPreview(seq); }, delay || 0);
  }

  function contentStore() {
    if (!state.content) {
      state.content = makeContentStore(function (path) { return hostCall('read', { path: path }); }, { concurrency: 6, maxReads: 5000 });
    }
    return state.content;
  }

  function runPreview(seq) {
    var b = state.base;
    if (!ui || !b || !b.model.ok || !state.baseRows) return;
    var store = contentStore();
    var cancelled = function () { return !ui || seq !== computeSeq; };
    var env = {
      now: Date.now(),
      content: store.content,
      resolve: state.resolver.resolve,
      rowByPath: state.resolver.rowByPath,
      thisRow: b.path ? state.resolver.rowByPath(b.path) : null,
      load: function (rows, phase) {
        ui.progress.hidden = false;
        var label = phase === 'filter' ? 'Reading properties to filter' : phase === 'sort' ? 'Reading properties to sort, group and summarize' : 'Reading properties for shown rows';
        ui.progress.textContent = label + ': 0 / ' + rows.length + '…';
        return store.load(rows, function (done, total) {
          if (!cancelled()) ui.progress.textContent = label + ': ' + done + ' / ' + total + '…';
        }, cancelled);
      }
    };
    ui.panel.setAttribute('aria-busy', 'true');
    computeView(b.model, b.viewIndex, state.baseRows, env, { displayCount: b.displayCount, cancelled: cancelled }).then(function (res) {
      if (cancelled() || !res) return;
      ui.panel.removeAttribute('aria-busy');
      ui.progress.hidden = true;
      state.lastResult = res;
      renderResults(res);
      renderCompat(res);
    }).catch(function (e) {
      if (cancelled()) return;
      ui.panel.removeAttribute('aria-busy');
      ui.progress.hidden = true;
      clear(ui.results);
      ui.results.appendChild(el('div', { className: 'bc-collections-empty' }, 'Could not build this view: ' + errText(e)));
    });
  }

  function renderCell(node, cell) {
    switch (cell.kind) {
      case 'empty': node.classList.add('bc-dim'); node.appendChild(el('span', { 'aria-label': 'empty' }, '—')); return;
      case 'pending': node.classList.add('bc-dim'); node.textContent = '…'; return;
      case 'error': node.appendChild(el('span', { className: 'bc-err', title: cell.text }, '⚠ ' + cell.text)); return;
      case 'bool': node.appendChild(el('span', { className: 'bc-bool' + (cell.value ? ' bc-on' : ''), 'aria-label': cell.value ? 'true' : 'false' }, cell.value ? '✓' : '✗')); return;
      case 'number': node.classList.add('bc-num'); node.textContent = cell.text; return;
      case 'link':
        if (cell.path) node.appendChild(el('button', { type: 'button', className: 'bc-blink', 'data-open': cell.path, title: 'Open ' + cell.path }, cell.text));
        else node.appendChild(el('span', { className: 'bc-unresolved', title: 'Not found in this vault' }, cell.text));
        return;
      case 'list':
        cell.items.forEach(function (it) {
          if (cell.tags && it.kind === 'text') { node.appendChild(el('span', { className: 'bc-tag' }, '#' + it.text)); return; }
          var chip = el('span', { className: 'bc-chip' });
          renderCell(chip, it);
          node.appendChild(chip);
        });
        if (cell.more) node.appendChild(el('span', { className: 'bc-dim' }, ' +' + cell.more));
        return;
      default: node.textContent = cell.text;
    }
  }

  function summaryText(s) {
    var c = s.cell;
    return s.name + ': ' + (c.kind === 'empty' ? '—' : c.text);
  }

  function openButton(r, text) {
    return el('button', {
      type: 'button', className: 'bc-open', 'data-path': r.path, tabindex: '-1',
      title: r.isNote ? 'Open ' + r.path : r.path + ' (attachment)', 'data-attachment': r.isNote ? false : 'true'
    }, text || r.title);
  }

  function nameColumn(view) {
    var c = view.columns[0];
    return c && c.kind === 'file' && (c.key === 'name' || c.key === 'basename' || c.key === 'path');
  }

  function renderResults(res) {
    clear(ui.results);
    var view = res.view, b = state.base;
    var editable = b.model.editable && !b.model.implicitView;
    if (!res.limited) {
      ui.results.appendChild(el('div', { className: 'bc-collections-empty' }, view.broken ? 'This view is not valid; see the compatibility notes.' : 'No files match this view.'));
    } else if (view.renderType === 'table') {
      var table = el('table', { className: 'bc-table bc-basetable', 'aria-label': view.name });
      var lead = !nameColumn(view);
      var cols = (lead ? [{ id: '#file', label: 'File' }] : []).concat(view.columns);
      var colgroup = el('colgroup');
      cols.forEach(function (c) {
        var w = view.columnSize[c.id];
        colgroup.appendChild(el('col', w ? { style: 'width:' + w + 'px' } : null));
      });
      table.appendChild(colgroup);
      var thead = el('thead'), htr = el('tr');
      var s0 = view.sort[0];
      cols.forEach(function (c) {
        var active = s0 && s0.ref.id === c.id;
        var th = el('th', { scope: 'col', 'aria-sort': active ? (s0.dir === 'asc' ? 'ascending' : 'descending') : 'none' });
        if (editable && c.id !== '#file') {
          var btn = el('button', { type: 'button', className: 'bc-sort' + (active ? ' bc-active' : ''), title: 'Sort by ' + c.label + ' (edits this view)', 'data-sort': c.id });
          btn.appendChild(el('span', null, c.label));
          btn.appendChild(el('span', { className: 'bc-arrow', 'aria-hidden': 'true' }, active ? (s0.dir === 'asc' ? '▲' : '▼') : '↕'));
          th.appendChild(btn);
        } else th.textContent = c.label;
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      table.appendChild(thead);
      res.groups.forEach(function (g) {
        var tb = el('tbody', { className: res.grouped ? 'bc-bgroup' : null });
        if (res.grouped) {
          var gtr = el('tr', { className: 'bc-grouprow' });
          var gth = el('th', { scope: 'rowgroup', colspan: String(cols.length) });
          gth.appendChild(el('span', { className: 'bc-glabel' }, (view.groupBy ? view.groupBy.ref.label || view.groupBy.ref.id : '') + ': ' + g.label));
          gth.appendChild(el('span', { className: 'bc-gcount' }, String(g.count)));
          gtr.appendChild(gth);
          tb.appendChild(gtr);
        }
        g.rows.forEach(function (r) {
          var tr = el('tr', { 'data-path': r.path });
          if (lead) {
            var th = el('th', { scope: 'row', className: 'bc-col-title' });
            th.appendChild(openButton(r));
            tr.appendChild(th);
          }
          r.cells.forEach(function (cell, ci) {
            var isName = !lead && ci === 0;
            var td = el(isName ? 'th' : 'td', isName ? { scope: 'row', className: 'bc-col-title' } : null);
            if (isName) td.appendChild(openButton(r, cell.text));
            else renderCell(td, cell);
            tr.appendChild(td);
          });
          tb.appendChild(tr);
        });
        if (res.grouped && g.summaries.length) tb.appendChild(summaryRow(cols, g.summaries, 'Group'));
        table.appendChild(tb);
      });
      if (res.totals.length) {
        var tf = el('tfoot');
        tf.appendChild(summaryRow(cols, res.totals, res.grouped ? 'All groups' : 'Summary'));
        table.appendChild(tf);
      }
      var wrap = el('div', { className: 'bc-tablewrap' });
      wrap.appendChild(table);
      ui.results.appendChild(wrap);
    } else {
      var isCards = view.renderType === 'cards';
      var holder = el('div', { className: isCards ? 'bc-cards' : 'bc-listview' });
      if (isCards && view.cardSize) holder.style.setProperty('--bc-card', view.cardSize + 'px');
      res.groups.forEach(function (g) {
        if (res.grouped) {
          var h = el('h3', { className: 'bc-ghead' }, (view.groupBy.ref.label || view.groupBy.ref.id) + ': ' + g.label + ' ');
          h.appendChild(el('span', { className: 'bc-gcount' }, String(g.count)));
          holder.appendChild(h);
        }
        var box = el(isCards ? 'div' : 'ul', { className: isCards ? 'bc-cardgrid' : 'bc-list', role: isCards ? 'list' : null });
        g.rows.forEach(function (r) {
          var item = el(isCards ? 'article' : 'li', { className: isCards ? 'bc-card' : 'bc-item', 'data-path': r.path, role: isCards ? 'listitem' : null });
          if (isCards && r.image && r.image.kind !== 'empty') item.appendChild(el('div', { className: 'bc-cardimg', title: 'Image: ' + r.image.text }, r.image.text));
          item.appendChild(openButton(r));
          var props = el(isCards ? 'dl' : 'span', { className: isCards ? 'bc-props' : 'bc-binline' });
          view.columns.forEach(function (ref, ci) {
            if (ref.kind === 'file' && (ref.key === 'name' || ref.key === 'basename')) return;
            var cell = r.cells[ci];
            if (isCards) {
              props.appendChild(el('dt', null, ref.label));
              var dd = el('dd');
              renderCell(dd, cell);
              props.appendChild(dd);
            } else {
              if (cell.kind === 'empty') return;
              var span = el('span', { className: 'bc-prop', title: ref.label });
              renderCell(span, cell);
              props.appendChild(span);
            }
          });
          item.appendChild(props);
          box.appendChild(item);
        });
        holder.appendChild(box);
        if (res.grouped && g.summaries.length) holder.appendChild(el('p', { className: 'bc-sumline' }, g.summaries.map(function (s) { return labelFor(view, s.id) + ' — ' + summaryText(s); }).join(' · ')));
      });
      if (res.totals.length) holder.appendChild(el('p', { className: 'bc-sumline bc-total' }, res.totals.map(function (s) { return labelFor(view, s.id) + ' — ' + summaryText(s); }).join(' · ')));
      ui.results.appendChild(holder);
    }
    if (res.hasMore) {
      var more = el('button', { type: 'button', className: 'bc-collections-btn bc-more' }, 'Show more (' + res.shown + ' of ' + res.limited + ')');
      more.addEventListener('click', function () { b.displayCount += PAGE; schedulePreview(0); });
      ui.results.appendChild(more);
    }
    var first = ui.results.querySelector('.bc-open');
    if (first) first.setAttribute('tabindex', '0');
    if (state.focusSort) {
      var sb = ui.results.querySelectorAll('[data-sort]');
      for (var si = 0; si < sb.length; si++) if (sb[si].getAttribute('data-sort') === state.focusSort) { sb[si].focus(); break; }
      state.focusSort = null;
    }
    var msg = res.limited + (res.limited === 1 ? ' file' : ' files') + ' in "' + view.name + '"';
    if (view.limit && res.matched > res.limited) msg += ' (limit ' + view.limit + ' of ' + res.matched + ')';
    if (res.hasMore) msg += ' · showing ' + res.shown;
    if (res.stats.reads) msg += ' · read ' + res.stats.reads + ' note' + (res.stats.reads === 1 ? '' : 's');
    ui.count.textContent = msg;
  }

  function labelFor(view, id) {
    for (var i = 0; i < view.columns.length; i++) if (view.columns[i].id === id) return view.columns[i].label;
    return id;
  }

  function summaryRow(cols, sums, label) {
    var tr = el('tr', { className: 'bc-sumrow' });
    cols.forEach(function (c, i) {
      var td = el('td');
      var s = sums.filter(function (x) { return x.id === c.id; });
      if (s.length) td.textContent = s.map(summaryText).join(' · ');
      else if (i === 0) { td.textContent = label; td.className = 'bc-dim'; }
      tr.appendChild(td);
    });
    // Summaries for properties that are not shown as columns.
    var extra = sums.filter(function (x) { return !cols.some(function (c) { return c.id === x.id; }); });
    if (extra.length) tr.lastChild.textContent += (tr.lastChild.textContent ? ' · ' : '') + extra.map(function (x) { return x.id + ' ' + summaryText(x); }).join(' · ');
    return tr;
  }

  /* ---- structured editing ---- */

  function applyEdit(op, after) {
    var b = state.base;
    ui.editErr.textContent = '';
    var next;
    try { next = editBase(b.text, op); }
    catch (e) { ui.editErr.textContent = errText(e); announce(errText(e)); return false; }
    if (after) after();
    setBaseText(next, false);
    return true;
  }

  function knownProperties() {
    var ids = Object.keys(FILE_LABELS).filter(function (k) { return k !== 'file'; }).map(function (k) { return 'file.' + k; });
    var b = state.base;
    if (b && b.model) b.model.formulaOrder.forEach(function (f) { ids.push('formula.' + f); });
    var seen = Object.create(null);
    if (state.content) state.content.cache.forEach(function (e) {
      if (e && e.fm) Object.keys(e.fm).forEach(function (k) { if (!seen[k]) { seen[k] = 1; ids.push('note.' + k); } });
    });
    return ids;
  }

  function propInput(value, fk, onCommit, label) {
    var input = el('input', { type: 'text', value: value || '', list: 'bc-props-list', 'data-fk': fk, autocomplete: 'off', spellcheck: 'false', 'aria-label': label });
    input.value = value || '';
    input.addEventListener('change', function () { onCommit(input.value.trim()); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); onCommit(input.value.trim()); } });
    return input;
  }

  function smallBtn(text, label, fk, fn, disabled) {
    var bt = el('button', { type: 'button', className: 'bc-collections-btn bc-bmini', 'aria-label': label, title: label, 'data-fk': fk, disabled: !!disabled }, text);
    bt.addEventListener('click', fn);
    return bt;
  }

  function section(title) {
    var s = el('fieldset', { className: 'bc-esec' });
    s.appendChild(el('legend', null, title));
    return s;
  }

  function moved(list, i, d) {
    var out = list.slice(), j = i + d;
    if (j < 0 || j >= out.length) return out;
    var t = out[i]; out[i] = out[j]; out[j] = t;
    return out;
  }

  function filterEditor(sec, rawNode, viewIndex, fkp) {
    var shape = simpleFilterShape(rawNode);
    if (!shape) {
      sec.appendChild(el('p', { className: 'bc-note' }, 'These filters use nested and / or / not groups. Edit them in Source; they are evaluated as written.'));
      return;
    }
    var mode = el('select', { 'data-fk': fkp + 'mode', 'aria-label': 'Match mode' });
    [['and', 'All conditions (and)'], ['or', 'Any condition (or)']].forEach(function (o) { mode.appendChild(el('option', { value: o[0] }, o[1])); });
    mode.value = shape.mode;
    mode.addEventListener('change', function () { applyEdit({ type: 'setFilters', view: viewIndex, mode: mode.value, clauses: shape.clauses }); });
    sec.appendChild(field('Match', mode));
    var ul = el('ul', { className: 'bc-erows' });
    shape.clauses.forEach(function (cl, i) {
      var li = el('li');
      var input = el('input', { type: 'text', 'data-fk': fkp + 'c' + i, spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Condition ' + (i + 1) });
      input.value = cl;
      var msg = el('span', { className: 'bc-binline-err' });
      var check = function () { var r = compileExpression(input.value); msg.textContent = r.error ? r.error : r.info.unknown.length ? 'Unsupported: ' + r.info.unknown.join(', ') : ''; };
      check();
      input.addEventListener('input', check);
      var commit = function () {
        var next = shape.clauses.slice(); next[i] = input.value;
        if (next[i] !== cl) applyEdit({ type: 'setFilters', view: viewIndex, mode: shape.mode, clauses: next });
      };
      input.addEventListener('change', commit);
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); commit(); } });
      li.appendChild(input);
      li.appendChild(smallBtn('✕', 'Remove condition ' + (i + 1), fkp + 'x' + i, function () {
        applyEdit({ type: 'setFilters', view: viewIndex, mode: shape.mode, clauses: shape.clauses.filter(function (_, k) { return k !== i; }) });
      }));
      li.appendChild(msg);
      ul.appendChild(li);
    });
    sec.appendChild(ul);
    var add = el('input', { type: 'text', 'data-fk': fkp + 'add', spellcheck: 'false', autocomplete: 'off', placeholder: 'e.g. status != "done"', 'aria-label': 'New condition' });
    var addMsg = el('span', { className: 'bc-binline-err' });
    var doAdd = function () {
      var v = add.value.trim();
      if (!v) return;
      var r = compileExpression(v);
      if (r.error) { addMsg.textContent = r.error; return; }
      applyEdit({ type: 'setFilters', view: viewIndex, mode: shape.mode, clauses: shape.clauses.concat([v]) });
    };
    add.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
    var row = el('div', { className: 'bc-erow-add' });
    row.appendChild(add);
    row.appendChild(smallBtn('Add', 'Add condition', fkp + 'addbtn', doAdd));
    sec.appendChild(row);
    sec.appendChild(addMsg);
  }

  function renderViewEditor(pane) {
    var b = state.base, m = b.model;
    if (m.implicitView || !rawViews().length) {
      pane.appendChild(el('p', { className: 'bc-note' }, 'This base has no "views" list yet, so it shows one default table.'));
      pane.appendChild(smallBtn('Add a table view', 'Add a table view', 'v-addfirst', function () { applyEdit({ type: 'addView' }, function () { b.viewIndex = 0; }); }));
      var gsec0 = section('Base filters (all views)');
      filterEditor(gsec0, m.data.filters, null, 'gf-');
      pane.appendChild(gsec0);
      return;
    }
    var vi = b.viewIndex, raw = rawViews()[vi], view = m.views[vi];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      pane.appendChild(el('p', { className: 'bc-note' }, 'This view is not a mapping; fix it in Source.'));
      return;
    }
    var basics = section('View');
    var name = el('input', { type: 'text', 'data-fk': 'v-name', maxlength: '120', autocomplete: 'off' });
    name.value = str(raw.name);
    name.addEventListener('change', function () { applyEdit({ type: 'setView', view: vi, key: 'name', value: name.value.trim() || null }); });
    basics.appendChild(field('Name', name));
    var type = el('select', { 'data-fk': 'v-type' });
    var types = ['table', 'cards', 'list'];
    if (types.indexOf(view.type) < 0) types.push(view.type);
    types.forEach(function (t) { type.appendChild(el('option', { value: t }, VIEW_TYPES[t] ? t : t + ' (shown as table)')); });
    type.value = view.type;
    type.addEventListener('change', function () { applyEdit({ type: 'setView', view: vi, key: 'type', value: type.value }); });
    basics.appendChild(field('Layout', type));
    var limit = el('input', { type: 'number', min: '1', step: '1', 'data-fk': 'v-limit', placeholder: 'none' });
    limit.value = view.limit ? String(view.limit) : '';
    limit.addEventListener('change', function () {
      var n = Math.floor(Number(limit.value));
      applyEdit({ type: 'setView', view: vi, key: 'limit', value: limit.value === '' ? null : n > 0 ? n : null });
    });
    basics.appendChild(field('Limit', limit));
    var acts = el('div', { className: 'bc-erow-add' });
    acts.appendChild(smallBtn('Add view', 'Add a new table view', 'v-add', function () { applyEdit({ type: 'addView' }, function () { b.viewIndex = rawViews().length; }); }));
    acts.appendChild(smallBtn('Duplicate', 'Duplicate this view', 'v-dup', function () { applyEdit({ type: 'duplicateView', view: vi }, function () { b.viewIndex = vi + 1; }); }));
    acts.appendChild(smallBtn('↑', 'Move view earlier', 'v-up', function () { applyEdit({ type: 'moveView', view: vi, delta: -1 }, function () { b.viewIndex = vi - 1; }); }, vi === 0));
    acts.appendChild(smallBtn('↓', 'Move view later', 'v-down', function () { applyEdit({ type: 'moveView', view: vi, delta: 1 }, function () { b.viewIndex = vi + 1; }); }, vi >= rawViews().length - 1));
    var del = smallBtn('Delete view', 'Delete this view', 'v-del', function () {
      if (del.getAttribute('data-armed') !== '1') { del.setAttribute('data-armed', '1'); del.textContent = 'Confirm delete'; return; }
      applyEdit({ type: 'removeView', view: vi }, function () { b.viewIndex = Math.max(0, vi - 1); });
    });
    del.classList.add('bc-collections-danger');
    acts.appendChild(del);
    basics.appendChild(acts);
    pane.appendChild(basics);

    // Columns (order) with summaries and display names.
    var colsSec = section('Columns');
    var order = Array.isArray(raw.order) ? raw.order.map(str) : [];
    if (!Array.isArray(raw.order)) colsSec.appendChild(el('p', { className: 'bc-note' }, 'No "order" list: showing ' + DEFAULT_ORDER.join(', ') + '. Adding a column creates the list.'));
    var effective = order.length ? order : DEFAULT_ORDER.slice();
    var sums = typeName(raw.summaries) === 'object' ? raw.summaries : {};
    var ul = el('ul', { className: 'bc-erows' });
    effective.forEach(function (id, i) {
      var li = el('li');
      li.appendChild(el('code', { className: 'bc-pid' }, id));
      var disp = el('input', { type: 'text', 'data-fk': 'c-dn' + i, placeholder: propLabel(propRef(id, m), m), 'aria-label': 'Display name for ' + id, autocomplete: 'off' });
      disp.value = m.properties[id] ? m.properties[id].displayName : '';
      disp.addEventListener('change', function () { applyEdit({ type: 'setDisplayName', property: id, name: disp.value.trim() }); });
      li.appendChild(disp);
      var sum = el('select', { 'data-fk': 'c-sum' + i, 'aria-label': 'Summary for ' + id });
      sum.appendChild(el('option', { value: '' }, 'No summary'));
      BUILTIN_SUMMARIES.concat(Object.keys(m.customSummaries)).forEach(function (s) { sum.appendChild(el('option', { value: s }, s)); });
      sum.value = hasOwn(sums, id) ? str(sums[id]) : '';
      if (sum.value !== (hasOwn(sums, id) ? str(sums[id]) : '')) { sum.appendChild(el('option', { value: str(sums[id]) }, str(sums[id]) + ' (unknown)')); sum.value = str(sums[id]); }
      sum.addEventListener('change', function () { applyEdit({ type: 'setSummary', view: vi, property: id, summary: sum.value || null }); });
      li.appendChild(sum);
      li.appendChild(smallBtn('↑', 'Move ' + id + ' left', 'c-up' + i, function () { applyEdit({ type: 'setView', view: vi, key: 'order', value: moved(effective, i, -1) }); }, i === 0));
      li.appendChild(smallBtn('↓', 'Move ' + id + ' right', 'c-dn-' + i, function () { applyEdit({ type: 'setView', view: vi, key: 'order', value: moved(effective, i, 1) }); }, i === effective.length - 1));
      li.appendChild(smallBtn('✕', 'Remove column ' + id, 'c-x' + i, function () { applyEdit({ type: 'setView', view: vi, key: 'order', value: effective.filter(function (_, k) { return k !== i; }) }); }));
      ul.appendChild(li);
    });
    colsSec.appendChild(ul);
    var addRow = el('div', { className: 'bc-erow-add' });
    var addCol = propInput('', 'c-add', function (v) {
      if (!v) return;
      if (effective.indexOf(v) >= 0) { ui.editErr.textContent = '"' + v + '" is already a column.'; return; }
      applyEdit({ type: 'setView', view: vi, key: 'order', value: effective.concat([v]) });
    }, 'Add column (property id)');
    addCol.placeholder = 'file.size, note.status, formula.x';
    addRow.appendChild(addCol);
    addRow.appendChild(smallBtn('Add', 'Add column', 'c-addbtn', function () { addCol.dispatchEvent(new global.Event('change')); }));
    colsSec.appendChild(addRow);
    pane.appendChild(colsSec);

    // Sort keys.
    var sortSec = section('Sort (first key wins, then the next)');
    var sorts = Array.isArray(raw.sort) ? raw.sort.map(function (s) {
      return { property: s && typeof s === 'object' ? str(s.property) : str(s), direction: s && typeof s === 'object' && str(s.direction).toUpperCase() === 'DESC' ? 'desc' : 'asc' };
    }) : [];
    var sul = el('ul', { className: 'bc-erows' });
    sorts.forEach(function (s, i) {
      var li = el('li');
      li.appendChild(propInput(s.property, 's-p' + i, function (v) {
        var next = sorts.slice(); next[i] = { property: v, direction: s.direction };
        applyEdit({ type: 'setSort', view: vi, sort: next.filter(function (x) { return x.property; }) });
      }, 'Sort key ' + (i + 1)));
      var dir = el('select', { 'data-fk': 's-d' + i, 'aria-label': 'Direction for sort key ' + (i + 1) });
      dir.appendChild(el('option', { value: 'asc' }, 'Ascending'));
      dir.appendChild(el('option', { value: 'desc' }, 'Descending'));
      dir.value = s.direction;
      dir.addEventListener('change', function () { var next = sorts.slice(); next[i] = { property: s.property, direction: dir.value }; applyEdit({ type: 'setSort', view: vi, sort: next }); });
      li.appendChild(dir);
      li.appendChild(smallBtn('↑', 'Move sort key up', 's-up' + i, function () { applyEdit({ type: 'setSort', view: vi, sort: moved(sorts, i, -1) }); }, i === 0));
      li.appendChild(smallBtn('↓', 'Move sort key down', 's-down' + i, function () { applyEdit({ type: 'setSort', view: vi, sort: moved(sorts, i, 1) }); }, i === sorts.length - 1));
      li.appendChild(smallBtn('✕', 'Remove sort key', 's-x' + i, function () { applyEdit({ type: 'setSort', view: vi, sort: sorts.filter(function (_, k) { return k !== i; }) }); }));
      sul.appendChild(li);
    });
    sortSec.appendChild(sul);
    var sadd = el('div', { className: 'bc-erow-add' });
    var sAddIn = propInput('', 's-add', function (v) { if (v) applyEdit({ type: 'setSort', view: vi, sort: sorts.concat([{ property: v, direction: 'asc' }]) }); }, 'Add sort key');
    sAddIn.placeholder = 'property id';
    sadd.appendChild(sAddIn);
    sadd.appendChild(smallBtn('Add', 'Add sort key', 's-addbtn', function () { sAddIn.dispatchEvent(new global.Event('change')); }));
    sortSec.appendChild(sadd);
    pane.appendChild(sortSec);

    // Group by.
    var gSec = section('Group by');
    var g = raw.groupBy, gprop = typeof g === 'string' ? g : g && typeof g === 'object' ? str(g.property) : '';
    var gdir = g && typeof g === 'object' && str(g.direction).toUpperCase() === 'DESC' ? 'desc' : 'asc';
    var grow = el('div', { className: 'bc-erow-add' });
    var gIn = propInput(gprop, 'g-p', function (v) { applyEdit({ type: 'setGroupBy', view: vi, property: v, direction: gdir }); }, 'Group by property');
    gIn.placeholder = 'none';
    grow.appendChild(gIn);
    var gd = el('select', { 'data-fk': 'g-d', 'aria-label': 'Group order' });
    gd.appendChild(el('option', { value: 'asc' }, 'Ascending'));
    gd.appendChild(el('option', { value: 'desc' }, 'Descending'));
    gd.value = gdir;
    gd.disabled = !gprop;
    gd.addEventListener('change', function () { applyEdit({ type: 'setGroupBy', view: vi, property: gprop, direction: gd.value }); });
    grow.appendChild(gd);
    grow.appendChild(smallBtn('Clear', 'Stop grouping', 'g-x', function () { applyEdit({ type: 'setGroupBy', view: vi, property: '' }); }, !gprop));
    gSec.appendChild(grow);
    pane.appendChild(gSec);

    var vf = section('View filters');
    filterEditor(vf, raw.filters, vi, 'vf-');
    pane.appendChild(vf);
    var gf = section('Base filters (all views)');
    filterEditor(gf, m.data.filters, null, 'gf-');
    pane.appendChild(gf);
  }

  function renderFormulaEditor(pane) {
    var m = state.base.model;
    pane.appendChild(el('p', { className: 'bc-note' }, 'Formulas are computed per file and can be used as formula.name in columns, sorting, grouping, filters and other formulas.'));
    var ul = el('ul', { className: 'bc-erows bc-formulas' });
    m.formulaOrder.forEach(function (name, i) {
      var f = m.formulas[name];
      var li = el('li');
      var nm = el('input', { type: 'text', 'data-fk': 'f-n' + i, 'aria-label': 'Formula name', autocomplete: 'off', spellcheck: 'false', className: 'bc-fname' });
      nm.value = name;
      var ex = el('textarea', { rows: '2', 'data-fk': 'f-e' + i, 'aria-label': 'Expression for ' + name, spellcheck: 'false', className: 'bc-fexpr' });
      ex.value = f.src;
      var msg = el('span', { className: 'bc-binline-err' }, f.error ? f.error : f.cycle ? 'Circular: ' + f.cycle.join(' → ') : '');
      var commit = function () {
        if (nm.value.trim() === name && ex.value === f.src) return;
        applyEdit({ type: 'setFormula', name: nm.value.trim(), src: ex.value, oldName: name });
      };
      nm.addEventListener('change', commit);
      ex.addEventListener('change', commit);
      ex.addEventListener('input', function () { var r = compileExpression(ex.value); msg.textContent = r.error || (r.info.unknown.length ? 'Unsupported: ' + r.info.unknown.join(', ') : ''); });
      li.appendChild(nm);
      li.appendChild(ex);
      li.appendChild(smallBtn('✕', 'Remove formula ' + name, 'f-x' + i, function () { applyEdit({ type: 'removeFormula', name: name }); }));
      li.appendChild(msg);
      ul.appendChild(li);
    });
    pane.appendChild(ul);
    var add = el('div', { className: 'bc-erow-add' });
    var an = el('input', { type: 'text', 'data-fk': 'f-addn', placeholder: 'name', 'aria-label': 'New formula name', autocomplete: 'off', spellcheck: 'false', className: 'bc-fname' });
    var ae = el('input', { type: 'text', 'data-fk': 'f-adde', placeholder: 'e.g. (price * qty).round(2)', 'aria-label': 'New formula expression', autocomplete: 'off', spellcheck: 'false' });
    var doAdd = function () {
      if (!an.value.trim() || !ae.value.trim()) { ui.editErr.textContent = 'Enter a formula name and expression.'; return; }
      var r = compileExpression(ae.value);
      if (r.error) { ui.editErr.textContent = r.error; return; }
      applyEdit({ type: 'setFormula', name: an.value.trim(), src: ae.value.trim() });
    };
    [an, ae].forEach(function (x) { x.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } }); });
    add.appendChild(an); add.appendChild(ae);
    add.appendChild(smallBtn('Add', 'Add formula', 'f-addbtn', doAdd));
    pane.appendChild(add);
  }

  function renderSourceDiag() {
    clear(ui.sourceDiag);
    var b = state.base;
    if (!b) return;
    var items = b.model.errors.length ? b.model.errors : b.model.fileReport.filter(function (d) { return d.level !== 'info'; });
    if (!items.length) { ui.sourceDiag.appendChild(el('li', { className: 'bc-d-ok' }, 'Valid YAML · ' + b.model.views.length + ' view' + (b.model.views.length === 1 ? '' : 's'))); return; }
    items.forEach(function (d) { ui.sourceDiag.appendChild(el('li', { className: 'bc-d-' + d.level }, d.where + (d.line ? ' · line ' + d.line : '') + ': ' + d.text)); });
  }

  function renderEditor() {
    if (!ui) return;
    var b = state.base;
    if (!b || !state.editing) return;
    var act = doc.activeElement, fk = act && act.getAttribute ? act.getAttribute('data-fk') : null;
    ['view', 'formulas'].forEach(function (k) { clear(ui.epanes[k]); });
    var dl = el('datalist', { id: 'bc-props-list' });
    knownProperties().forEach(function (p) { dl.appendChild(el('option', { value: p })); });
    ui.epanes.view.appendChild(dl);
    if (!b.model.editable) {
      var why = !yamlLib() ? 'The YAML library could not be loaded, so only Source editing is available.' : 'Fix the YAML errors in Source to use the structured editor.';
      ui.epanes.view.appendChild(el('p', { className: 'bc-note' }, why));
      ui.epanes.formulas.appendChild(el('p', { className: 'bc-note' }, why));
    } else {
      renderViewEditor(ui.epanes.view);
      renderFormulaEditor(ui.epanes.formulas);
    }
    if (fk) {
      var all = ui.editor.querySelectorAll('[data-fk]');
      for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-fk') === fk) { all[i].focus(); break; }
    }
  }

  function selectEditorTab(which, focus) {
    state.etab = which;
    Object.keys(ui.etabButtons).forEach(function (k) {
      var on = k === which;
      ui.etabButtons[k].setAttribute('aria-selected', String(on));
      ui.etabButtons[k].tabIndex = on ? 0 : -1;
      ui.epanes[k].hidden = !on;
    });
    if (focus) ui.etabButtons[which].focus();
  }

  function toggleEditor() {
    state.editing = !state.editing;
    renderBaseChrome();
    if (state.editing) {
      renderEditor();
      selectEditorTab(state.etab || 'view', true);
    } else ui.editBtn.focus();
  }

  var sourceTimer = null;
  function onSourceInput() {
    clearTimeout(sourceTimer);
    sourceTimer = setTimeout(function () {
      if (!ui || !state.base) return;
      setBaseText(ui.sourceArea.value, true);
    }, 200);
  }

  function flushSource() {
    clearTimeout(sourceTimer);
    if (state.base && normText(ui.sourceArea.value) !== state.base.text && state.editing) setBaseText(ui.sourceArea.value, true);
  }

  /* ---- saving ---- */

  function isConflict(e) { return /conflict|changed on disk/i.test(errText(e)); }

  function saveBase(overwrite) {
    flushSource();
    var b = state.base;
    if (!b || b.saving) return;
    if (!b.model.ok) {
      showAlert('This file has YAML errors and cannot be saved until they are fixed.', [{ label: 'Show source', fn: function () { hideAlert(); if (!state.editing) toggleEditor(); selectEditorTab('source', true); } }, { label: 'Dismiss', fn: hideAlert }]);
      return;
    }
    if (!b.path) { showNewForm(b.label); return; }
    b.saving = true;
    hideAlert();
    renderBaseChrome();
    var text = b.text;
    var pre = overwrite ? hostCall('document.read', { path: b.path }).then(function (r) { return r && r.revision; }) : Promise.resolve(b.revision);
    pre.then(function (rev) {
      return hostCall('document.write', { path: b.path, content: text, revision: rev });
    }).then(function (res) {
      if (!ui || state.base !== b) return;
      b.saving = false;
      b.conflict = false;
      b.revision = res && res.revision ? res.revision : b.revision;
      b.savedText = text;
      renderBaseChrome();
      announce('Saved ' + b.path);
    }).catch(function (e) {
      if (!ui || state.base !== b) return;
      b.saving = false;
      if (isConflict(e)) {
        b.conflict = true;
        renderBaseChrome();
        showAlert(b.path + ' changed on disk after it was opened. Your edits are still here.', [
          { label: 'Reload from disk', fn: function () { hideAlert(); b.savedText = b.text; chooseBaseReload(b.path); } },
          { label: 'Overwrite with my version', danger: true, fn: function () { saveBase(true); } },
          { label: 'Keep editing', fn: function () { hideAlert(); } }
        ]);
      } else {
        renderBaseChrome();
        showAlert('Could not save ' + b.path + ': ' + errText(e), [{ label: 'Dismiss', fn: hideAlert }]);
      }
    });
  }

  function chooseBaseReload(path) {
    var keep = state.base ? state.base.viewIndex : 0;
    state.base = null;
    var seq = ++loadSeq;
    hostCall('document.read', { path: path }).then(function (r) {
      if (!ui || seq !== loadSeq) return;
      openBaseDraft({ path: path, label: path, origin: 'vault', text: r.content, savedText: r.content, revision: r.revision || null });
      if (keep < state.base.model.views.length) { state.base.viewIndex = keep; renderBaseAll(); }
    }).catch(function (e) {
      if (!ui || seq !== loadSeq) return;
      renderBaseAll();
      showAlert('Could not read ' + path + ': ' + errText(e), [{ label: 'Dismiss', fn: hideAlert }]);
    });
  }

  function revertBase() {
    var b = state.base;
    if (!b || b.savedText === null) return;
    setBaseText(b.savedText, false);
    announce('Reverted to the saved version');
  }

  /* ---- new / import ---- */

  function showNewForm(suggest) {
    ui.newMsg.textContent = '';
    var folders = [{ value: '', label: '/ (vault root)' }].concat(state.folders.map(function (f) { return { value: f, label: f }; }));
    fillSelect(ui.newFolder, folders, '');
    ui.newName.value = suggest ? fileName(suggest) : 'Untitled.base';
    ui.newForm.hidden = false;
    ui.newName.focus();
    ui.newName.select();
  }
  function hideNewForm(focus) { ui.newForm.hidden = true; if (focus) ui.newBaseBtn.focus(); }

  function submitNewForm() {
    var path;
    try { path = validateBasePath(ui.newName.value, ui.newFolder.value); }
    catch (e) { ui.newMsg.textContent = errText(e); ui.newName.focus(); return; }
    var exists = state.baseRows && state.resolver.rowByPath(path);
    if (exists) { ui.newMsg.textContent = 'A file named ' + path + ' already exists.'; return; }
    var draft = state.base && !state.base.path ? state.base : null;
    var text = draft ? draft.text : BASE_TEMPLATE;
    if (draft && !draft.model.ok) { ui.newMsg.textContent = 'Fix the YAML errors before saving.'; return; }
    ui.newMsg.textContent = 'Creating…';
    hostCall('document.write', { path: path, content: text, revision: null }).then(function (res) {
      if (!ui) return;
      hideNewForm(false);
      if (draft) draft.savedText = draft.text;
      var content = res && typeof res.content === 'string' ? res.content : text;
      return load(true).then(function () {
        if (!ui) return;
        openBaseDraft({ path: path, label: path, origin: 'vault', text: content, savedText: content, revision: res && res.revision || null });
        if (!draft) { state.editing = true; renderBaseChrome(); renderEditor(); selectEditorTab('view', false); }
        announce('Created ' + path);
      });
    }).catch(function (e) {
      if (ui) ui.newMsg.textContent = 'Could not create ' + path + ': ' + errText(e);
    });
  }

  function importFromDisk(file) {
    if (!file) return;
    if (file.size > MAX_BASE_CHARS) { showAlert('File is larger than 1 MB; not loaded.', [{ label: 'Dismiss', fn: hideAlert }]); return; }
    var reader = new global.FileReader();
    reader.onload = function () {
      if (!ui) return;
      guardDiscard('Import ' + file.name + ' and discard unsaved changes?', function () {
        ensureYaml().then(function () {
          if (ui) openBaseDraft({ path: null, label: file.name, origin: 'import', text: str(reader.result) });
        });
      });
    };
    reader.onerror = function () { if (ui) showAlert('Could not read ' + file.name + '.', [{ label: 'Dismiss', fn: hideAlert }]); };
    reader.readAsText(file);
  }

  function sortByColumn(id) {
    var b = state.base, v = curView();
    if (!b || !v || !b.model.editable) return;
    var s0 = v.sort[0];
    var dir = s0 && s0.ref.id === id && s0.dir === 'asc' ? 'desc' : 'asc';
    var rest = v.sort.filter(function (s) { return s.ref.id !== id; }).map(function (s) { return { property: s.ref.id, direction: s.dir }; });
    if (applyEdit({ type: 'setSort', view: b.viewIndex, sort: [{ property: id, direction: dir }].concat(rest) })) {
      announce('Sorted by ' + id + ', ' + (dir === 'asc' ? 'ascending' : 'descending') + ' (unsaved)');
      state.focusSort = id; // restored by renderResults once the preview is rebuilt
    }
  }

  function selectTab(which, focus) {
    var notes = which === 'notes';
    ui.tabNotes.setAttribute('aria-selected', String(notes));
    ui.tabBase.setAttribute('aria-selected', String(!notes));
    ui.tabNotes.tabIndex = notes ? 0 : -1;
    ui.tabBase.tabIndex = notes ? -1 : 0;
    ui.paneNotes.hidden = !notes;
    ui.paneBase.hidden = notes;
    state.tab = which;
    if (focus) (notes ? ui.tabNotes : ui.tabBase).focus();
    if (notes) { if (state.rows) renderTable(); }
    else if (state.base && state.lastResult) renderResults(state.lastResult);
    else if (!state.base) ui.count.textContent = state.baseFiles.length + ' .base file' + (state.baseFiles.length === 1 ? '' : 's') + ' in vault';
    if (!notes) ensureYaml();
  }

  /* ---------------------------- Keyboard ---------------------------- */

  function focusables() {
    var sel = 'button:not([disabled]), input:not([disabled]):not([type="file"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]';
    return Array.prototype.filter.call(ui.panel.querySelectorAll(sel), function (n) {
      if (n.getAttribute('tabindex') === '-1') return false;
      for (var p = n; p && p !== ui.panel; p = p.parentNode) {
        if (p.hidden) return false;
        if (p.tagName === 'DETAILS' && !p.open && n.tagName !== 'SUMMARY') return false;
      }
      return true;
    });
  }

  function onTableKey(e, container) {
    var t = e.target;
    if (!t.classList || !t.classList.contains('bc-open')) return;
    var btns = Array.prototype.slice.call(container.querySelectorAll('.bc-open'));
    var i = btns.indexOf(t), n = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') n = Math.min(btns.length - 1, i + 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') n = Math.max(0, i - 1);
    else if (e.key === 'Home' && e.ctrlKey) n = 0;
    else if (e.key === 'End' && e.ctrlKey) n = btns.length - 1;
    else if (e.key === 'PageDown') n = Math.min(btns.length - 1, i + 10);
    else if (e.key === 'PageUp') n = Math.max(0, i - 10);
    else return;
    e.preventDefault();
    if (n >= 0 && btns[n]) {
      setRovingByPath(container, btns[n].getAttribute('data-path'), true);
      btns[n].scrollIntoView({ block: 'nearest' });
    }
  }

  function requestClose() {
    guardDiscard('Close and discard unsaved changes to the base?', close);
  }

  function onKeyDown(e) {
    if (!ui) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (!ui.saveForm.hidden && ui.saveForm.contains(e.target)) { hideSaveForm(true); return; }
      if (!ui.newForm.hidden && ui.newForm.contains(e.target)) { hideNewForm(true); return; }
      if (!ui.alertBar.hidden) { hideAlert(); ui.saveBaseBtn.focus(); return; }
      requestClose();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      if (state.tab === 'base' && state.base) saveBase(false);
      return;
    }
    if (e.key === 'Tab') {
      var f = focusables();
      if (!f.length) { e.preventDefault(); return; }
      var first = f[0], last = f[f.length - 1];
      var active = doc.activeElement;
      if (e.shiftKey && (active === first || !ui.panel.contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !ui.panel.contains(active))) { e.preventDefault(); first.focus(); }
      return;
    }
    if (e.target === ui.tabNotes || e.target === ui.tabBase) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        var toBase = e.key === 'End' || (e.key !== 'Home' && e.target === ui.tabNotes);
        selectTab(toBase ? 'base' : 'notes', true);
      }
      return;
    }
    var et = e.target.getAttribute && e.target.getAttribute('data-etab');
    if (et && (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End')) {
      e.preventDefault();
      var order = ['view', 'formulas', 'source'], k = order.indexOf(et);
      k = e.key === 'Home' ? 0 : e.key === 'End' ? 2 : (k + (e.key === 'ArrowRight' ? 1 : 2)) % 3;
      selectEditorTab(order[k], true);
      return;
    }
    if (ui.tbody.contains(e.target)) onTableKey(e, ui.tbody);
    else if (ui.results.contains(e.target)) onTableKey(e, ui.results);
    if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F') && state.tab === 'notes') {
      e.preventDefault(); ui.titleInput.focus(); ui.titleInput.select();
    }
  }

  /** Keys typed while focus sits on <body> (after clicking blank panel space) still belong to the overlay. */
  function onDocKeyDown(e) {
    if (!ui) return;
    if (ui.root.contains(e.target) || e.target === doc.body || e.target === doc.documentElement) onKeyDown(e);
  }

  function onFocusIn(e) {
    // Keep focus inside the modal if something outside receives it.
    if (ui && !ui.root.contains(e.target)) {
      var f = focusables(); if (f[0]) f[0].focus();
    }
  }

  function bind() {
    ui.closeBtn.addEventListener('click', requestClose);
    ui.root.addEventListener('mousedown', function (e) { if (e.target === ui.root) { e.preventDefault(); requestClose(); } });
    doc.addEventListener('keydown', onDocKeyDown, true);
    doc.addEventListener('focusin', onFocusIn, true);
    ui.tabNotes.addEventListener('click', function () { selectTab('notes'); });
    ui.tabBase.addEventListener('click', function () { selectTab('base'); });

    ui.titleInput.addEventListener('input', onTitleInput);
    ui.titleInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(titleTimer); setQuery({ title: ui.titleInput.value }); }
      else if (e.key === 'ArrowDown') {
        var b = ui.tbody.querySelector('.bc-open[tabindex="0"]');
        if (b) { e.preventDefault(); b.focus(); }
      }
    });
    ui.tagSelect.addEventListener('change', function () { setQuery({ tag: ui.tagSelect.value }); });
    ui.dirSelect.addEventListener('change', function () { setQuery({ dir: ui.dirSelect.value }); });
    ui.subCheck.addEventListener('change', function () { setQuery({ sub: ui.subCheck.checked }); });
    ui.resetBtn.addEventListener('click', function () {
      clearTimeout(titleTimer);
      setQuery({ title: '', tag: '', dir: '*', sub: true });
    });

    ui.viewSelect.addEventListener('change', function () { hideSaveForm(false); switchView(ui.viewSelect.value); });
    ui.saveBtn.addEventListener('click', function () { var v = activeViewObj(); if (v) saveCurrentAs(v.name); });
    ui.saveAsBtn.addEventListener('click', function () { if (ui.saveForm.hidden) showSaveForm(); else ui.nameInput.focus(); });
    ui.cancelSave.addEventListener('click', function () { hideSaveForm(true); });
    ui.saveForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = ui.nameInput.value.trim();
      if (!name) { announce('Enter a name for the view.'); ui.nameInput.focus(); return; }
      if (saveCurrentAs(name)) { hideSaveForm(false); ui.viewSelect.focus(); }
    });
    ui.deleteBtn.addEventListener('click', deleteActiveView);

    function openFrom(e) {
      var link = e.target.closest ? e.target.closest('[data-open]') : null;
      if (link) { openNote(link.getAttribute('data-open')); return; }
      var sortBtn = e.target.closest ? e.target.closest('[data-sort]') : null;
      if (sortBtn) { sortByColumn(sortBtn.getAttribute('data-sort')); return; }
      var row = e.target.closest ? e.target.closest('[data-path]') : null;
      if (!row) return;
      var btn = row.classList.contains('bc-open') ? row : row.querySelector('.bc-open');
      if (btn && btn.getAttribute('data-attachment') === 'true') { announce(row.getAttribute('data-path') + ' is an attachment; open it from the file list.'); return; }
      openNote(row.getAttribute('data-path'));
    }
    ui.tbody.addEventListener('click', openFrom);
    ui.results.addEventListener('click', openFrom);
    ui.tbody.addEventListener('focusin', function (e) {
      if (e.target.classList.contains('bc-open')) setRovingByPath(ui.tbody, e.target.getAttribute('data-path'), false);
    });
    ui.results.addEventListener('focusin', function (e) {
      if (e.target.classList.contains('bc-open')) setRovingByPath(ui.results, e.target.getAttribute('data-path'), false);
    });

    ui.baseFileSelect.addEventListener('change', function () { chooseBaseFile(ui.baseFileSelect.value); });
    ui.baseViewSelect.addEventListener('change', function () {
      if (!state.base) return;
      state.base.viewIndex = Number(ui.baseViewSelect.value) || 0;
      state.base.displayCount = PAGE;
      renderBaseChrome();
      renderEditor();
      schedulePreview(0);
    });
    ui.newBaseBtn.addEventListener('click', function () { if (ui.newForm.hidden) showNewForm(''); else ui.newName.focus(); });
    ui.newCancel.addEventListener('click', function () { hideNewForm(true); });
    ui.newForm.addEventListener('submit', function (e) { e.preventDefault(); submitNewForm(); });
    ui.importBtn.addEventListener('click', function () { ui.importInput.value = ''; ui.importInput.click(); });
    ui.importInput.addEventListener('change', function () { importFromDisk(ui.importInput.files && ui.importInput.files[0]); ui.importBtn.focus(); });
    ui.editBtn.addEventListener('click', toggleEditor);
    ui.revertBtn.addEventListener('click', revertBase);
    ui.saveBaseBtn.addEventListener('click', function () { saveBase(false); });
    Object.keys(ui.etabButtons).forEach(function (k) { ui.etabButtons[k].addEventListener('click', function () { flushSource(); selectEditorTab(k); }); });
    ui.sourceArea.addEventListener('input', onSourceInput);
    ui.sourceArea.addEventListener('keydown', function (e) {
      // Tab moves focus (keyboard trap avoidance); Ctrl+] / Ctrl+[ indent.
      if (e.ctrlKey && (e.key === ']' || e.key === '[')) {
        e.preventDefault();
        var ta = ui.sourceArea, s = ta.selectionStart, en = ta.selectionEnd, v = ta.value;
        var ls = v.lastIndexOf('\n', s - 1) + 1;
        var block = v.slice(ls, en);
        var out = e.key === ']' ? block.replace(/^/gm, '  ') : block.replace(/^ {1,2}/gm, '');
        ta.value = v.slice(0, ls) + out + v.slice(en);
        ta.selectionStart = ls; ta.selectionEnd = ls + out.length;
        onSourceInput();
      }
    });
    ui.reload.addEventListener('click', function () {
      if (state.content) state.content.clear();
      load(true);
    });
  }

  /* ----------------------------- Loading ---------------------------- */

  function load(isReload) {
    var seq = ++loadSeq;
    ui.count.textContent = 'Loading…';
    ui.panel.setAttribute('aria-busy', 'true');
    return Promise.all([
      hostCall('current', {}).catch(function () { return {}; }),
      hostCall('list', {})
    ]).then(function (res) {
      if (!ui || seq !== loadSeq) return;
      var cur = res[0] || {}, list = res[1] || {};
      var root = str(cur.root) || str(list.name) || 'default';
      var name = str(cur.name) || str(list.name) || 'Local vault';
      ui.vault.textContent = name;
      ui.vault.title = str(cur.root);
      var newKey = storageKey(root);
      var vaultChanged = !state.storeKey || state.storeKey !== newKey;
      state.storeKey = newKey;
      state.rows = buildRows(list);
      state.folders = collectFolders(list, state.rows);
      state.tags = collectTags(state.rows);
      state.baseRows = buildBaseRows(list);
      state.resolver = makeResolver(state.baseRows);
      if (state.content) { if (vaultChanged) state.content.clear(); else state.content.invalidate(state.baseRows); }
      state.baseFiles = (Array.isArray(list.files) ? list.files : [])
        .map(function (f) { return f && normPath(f.path); })
        .filter(function (p) { return p && extOf(p) === 'base'; })
        .sort(compareText);
      if (vaultChanged) {
        state.store = readStore();
        state.activeView = state.store.active;
        var v = activeViewObj();
        state.query = normalizeView(v || defaultView());
        if (state.base && state.storeKey !== newKey) state.base = null;
      }
      ui.panel.removeAttribute('aria-busy');
      renderViews();
      renderFilterOptions();
      renderBaseFileOptions();
      var msg = renderTable();
      if (state.tab === 'base') { selectTab('base'); renderBaseAll(); }
      announce((isReload ? 'Reloaded. ' : '') + msg);
    }).catch(function (e) {
      if (!ui || seq !== loadSeq) return;
      ui.panel.removeAttribute('aria-busy');
      state.rows = state.rows || [];
      ui.count.textContent = 'Could not load notes';
      ui.empty.hidden = false;
      ui.empty.textContent = 'Could not load notes: ' + errText(e);
      announce('Could not load notes: ' + errText(e));
    });
  }

  var loaded = null;
  function open() {
    if (ui) {
      var f = focusables(); if (f.length) (state.tab === 'notes' ? ui.titleInput : f[0]).focus();
      return loaded || Promise.resolve();
    }
    ensureCss();
    ensureYaml();
    opener = doc.activeElement;
    state = { rows: null, visible: [], folders: [], tags: [], baseFiles: [], baseRows: null, resolver: null, content: null, storeKey: '',
      store: { views: [], active: '' }, activeView: '', query: defaultView(), base: null, tab: 'notes', editing: false, etab: 'view', lastResult: null };
    ui = build();
    bind();
    doc.body.appendChild(ui.root);
    renderViews();
    renderFilterOptions();
    sortHeader(ui.thead, DEFAULT_COLUMNS, 'title', 'asc', onSortClick);
    ui.titleInput.focus();
    loaded = load(false);
    return loaded;
  }

  /** Close immediately (API). The UI's close button and Escape ask first when a base has unsaved edits. */
  function close() {
    if (!ui) return;
    clearTimeout(titleTimer);
    clearTimeout(previewTimer);
    clearTimeout(sourceTimer);
    loadSeq++;
    computeSeq++;
    loaded = null;
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onDocKeyDown, true);
    var root = ui.root;
    ui = null;
    if (root.parentNode) root.parentNode.removeChild(root);
    var back = opener; opener = null;
    if (back && typeof back.focus === 'function' && doc.contains(back)) {
      try { back.focus(); } catch (e) { /* ignore */ }
    }
  }

  global.BrainCollections = {
    open: open,
    /** Open the Bases tab with a vault .base file (used by the file tree). */
    openBase: function (path) {
      return Promise.resolve(open()).then(function () {
        if (!ui) return;
        selectTab('base');
        if (path) {
          var p = normPath(path);
          return chooseBaseFile(p);
        }
      });
    },
    close: close,
    isOpen: function () { return !!ui; },
    hasUnsavedChanges: baseDirty,
    _core: core
  };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
