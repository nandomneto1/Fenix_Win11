/*
 * IA Brain V1 — Canvas editor.
 * Visual editor for Obsidian-compatible JSON Canvas (.canvas) files.
 * Self-contained: no network, no dependencies, safe text-only DOM.
 *
 * Public API (browser):  window.BrainCanvas.open(path?)  -> Promise<boolean>
 *                        window.BrainCanvas.close()      -> Promise<boolean>
 *                        window.BrainCanvas.beforeClose()-> Promise<boolean>
 *                        window.BrainCanvas.isOpen() / isDirty() / save()
 * Node.js: module.exports = pure core (parsing, model ops, geometry, Session).
 */
(function (global) {
  'use strict';

  /* ======================================================================
   * Core — pure, DOM-free logic (exported for tests)
   * ==================================================================== */
  var PRESET_COLORS = { '1': '#e5534b', '2': '#e8914a', '3': '#d8c25a', '4': '#57b97a', '5': '#3fb8c6', '6': '#9b80e0' };
  var COLOR_NAMES = { '1': 'Red', '2': 'Orange', '3': 'Yellow', '4': 'Green', '5': 'Cyan', '6': 'Purple' };
  var SIDES = ['top', 'right', 'bottom', 'left'];
  var NODE_TYPES = ['text', 'file', 'link', 'group'];
  var MIN_SCALE = 0.1;
  var MAX_SCALE = 3;
  var MIN_W = 80;
  var MIN_H = 50;
  var DEFAULT_SIZE = { text: [260, 140], file: [300, 110], link: [300, 90], group: [420, 300] };

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function setOwn(o, k, v) {
    Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  }

  /** Returns a CSS-safe color for a JSON Canvas color ("1".."6" or #hex), else null. */
  function safeColor(c) {
    if (typeof c !== 'string') return null;
    if (Object.prototype.hasOwnProperty.call(PRESET_COLORS, c)) return PRESET_COLORS[c];
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c)) return c;
    return null;
  }

  /** Normalizes a vault-relative path; returns null if unsafe (absolute, traversal, etc.). */
  function normalizePath(p) {
    if (typeof p !== 'string') return null;
    p = p.trim().replace(/\\/g, '/');
    while (p.indexOf('./') === 0) p = p.slice(2);
    if (!p || p.length > 1024) return null;
    if (p.charAt(0) === '/' || /^[a-zA-Z]:/.test(p) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p)) return null;
    if (/[\u0000-\u001f<>:"|?*]/.test(p)) return null;
    var parts = p.split('/');
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i];
      if (s === '' || s === '.' || s === '..' || /[. ]$/.test(s)) return null;
    }
    return p;
  }

  /** Normalizes a .canvas path. With appendExt, adds ".canvas" when missing. */
  function toCanvasPath(p, appendExt) {
    var n = normalizePath(p);
    if (!n) return null;
    if (!/\.canvas$/i.test(n)) {
      if (!appendExt) return null;
      n = normalizePath(n + '.canvas');
      if (!n) return null;
    }
    var base = n.slice(n.lastIndexOf('/') + 1);
    if (base.toLowerCase() === '.canvas') return null;
    return n;
  }

  function isNotePath(p) { return typeof p === 'string' && /\.md$/i.test(p); }
  function baseName(p) { p = String(p || ''); return p.slice(p.lastIndexOf('/') + 1); }

  function randomHex(len) {
    var s = '';
    var c = global && global.crypto;
    if (c && typeof c.getRandomValues === 'function') {
      var a = new Uint8Array(Math.ceil(len / 2));
      c.getRandomValues(a);
      for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
      return s.slice(0, len);
    }
    for (var j = 0; j < len; j++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }

  function idSet(model) {
    var ids = Object.create(null);
    model.nodes.forEach(function (n) { if (isObj(n) && typeof n.id === 'string') ids[n.id] = true; });
    model.edges.forEach(function (e) { if (isObj(e) && typeof e.id === 'string') ids[e.id] = true; });
    return ids;
  }

  function newId(model) {
    var ids = idSet(model);
    var id;
    do { id = randomHex(16); } while (ids[id]);
    return id;
  }

  /**
   * Parses canvas JSON. Model = { doc, nodes, edges }; doc keeps all unknown
   * top-level fields, and node/edge objects are kept as-is (unknown fields intact).
   */
  function parseCanvas(text) {
    var doc;
    if (text == null || /^\s*$/.test(String(text))) {
      doc = {};
    } else {
      try { doc = JSON.parse(String(text).replace(/^﻿/, '')); } catch (e) {
        throw new Error('Invalid canvas JSON: ' + e.message);
      }
    }
    if (!isObj(doc)) throw new Error('Canvas file must contain a JSON object.');
    if (doc.nodes != null && !Array.isArray(doc.nodes)) throw new Error('Canvas "nodes" must be an array.');
    if (doc.edges != null && !Array.isArray(doc.edges)) throw new Error('Canvas "edges" must be an array.');
    var model = { doc: doc, nodes: doc.nodes ? doc.nodes.slice() : [], edges: doc.edges ? doc.edges.slice() : [] };
    // Repair: every node/edge needs an id to be addressable.
    model.nodes.concat(model.edges).forEach(function (o) {
      if (isObj(o) && (typeof o.id !== 'string' || !o.id)) o.id = newId(model);
    });
    return model;
  }

  /** Serializes model to JSON text, keeping the original top-level key order. */
  function serializeCanvas(model) {
    var out = {};
    var hasN = false;
    var hasE = false;
    Object.keys(model.doc).forEach(function (k) {
      if (k === 'nodes') { setOwn(out, k, model.nodes); hasN = true; }
      else if (k === 'edges') { setOwn(out, k, model.edges); hasE = true; }
      else setOwn(out, k, model.doc[k]);
    });
    if (!hasN) setOwn(out, 'nodes', model.nodes);
    if (!hasE) setOwn(out, 'edges', model.edges);
    return JSON.stringify(out, null, '\t');
  }

  function isRenderable(n) {
    return isObj(n) && typeof n.id === 'string' && isNum(n.x) && isNum(n.y) &&
      isNum(n.width) && isNum(n.height) && n.width > 0 && n.height > 0;
  }

  function findNode(model, id) {
    for (var i = 0; i < model.nodes.length; i++) {
      var n = model.nodes[i];
      if (isObj(n) && n.id === id) return n;
    }
    return null;
  }

  function findEdge(model, id) {
    for (var i = 0; i < model.edges.length; i++) {
      var e = model.edges[i];
      if (isObj(e) && e.id === id) return e;
    }
    return null;
  }

  function addNode(model, type, props) {
    if (NODE_TYPES.indexOf(type) < 0) throw new Error('Unknown card type: ' + type);
    props = props || {};
    var size = DEFAULT_SIZE[type];
    var n = { id: newId(model), type: type };
    if (type === 'text') n.text = typeof props.text === 'string' ? props.text : '';
    if (type === 'file') n.file = String(props.file || '');
    if (type === 'link') n.url = String(props.url || '');
    if (type === 'group' && props.label) n.label = String(props.label);
    n.x = Math.round(isNum(props.x) ? props.x : 0);
    n.y = Math.round(isNum(props.y) ? props.y : 0);
    n.width = Math.max(MIN_W, Math.round(isNum(props.width) ? props.width : size[0]));
    n.height = Math.max(MIN_H, Math.round(isNum(props.height) ? props.height : size[1]));
    if (safeColor(props.color)) n.color = props.color;
    model.nodes.push(n);
    return n;
  }

  function edgesOf(model, id) {
    return model.edges.filter(function (e) { return isObj(e) && (e.fromNode === id || e.toNode === id); });
  }

  /** Removes a node and every edge attached to it. Returns removed edge count, or -1. */
  function removeNode(model, id) {
    var before = model.nodes.length;
    model.nodes = model.nodes.filter(function (n) { return !(isObj(n) && n.id === id); });
    if (model.nodes.length === before) return -1;
    var eb = model.edges.length;
    model.edges = model.edges.filter(function (e) { return !(isObj(e) && (e.fromNode === id || e.toNode === id)); });
    return eb - model.edges.length;
  }

  function removeEdge(model, id) {
    var before = model.edges.length;
    model.edges = model.edges.filter(function (e) { return !(isObj(e) && e.id === id); });
    return model.edges.length !== before;
  }

  function centerOf(n) { return { x: n.x + n.width / 2, y: n.y + n.height / 2 }; }

  /** Picks [fromSide, toSide] facing each other. */
  function chooseSides(a, b) {
    var ca = centerOf(a);
    var cb = centerOf(b);
    var dx = cb.x - ca.x;
    var dy = cb.y - ca.y;
    if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
    return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
  }

  /** Creates an edge; returns null for self-loops, missing nodes or duplicates. */
  function addEdge(model, fromId, toId) {
    var a = findNode(model, fromId);
    var b = findNode(model, toId);
    if (!a || !b || a === b || !isRenderable(a) || !isRenderable(b)) return null;
    var dup = model.edges.some(function (e) { return isObj(e) && e.fromNode === fromId && e.toNode === toId; });
    if (dup) return null;
    var sides = chooseSides(a, b);
    var e = { id: newId(model), fromNode: fromId, fromSide: sides[0], toNode: toId, toSide: sides[1] };
    model.edges.push(e);
    return e;
  }

  function anchor(n, side) {
    switch (side) {
      case 'top': return { x: n.x + n.width / 2, y: n.y };
      case 'bottom': return { x: n.x + n.width / 2, y: n.y + n.height };
      case 'left': return { x: n.x, y: n.y + n.height / 2 };
      default: return { x: n.x + n.width, y: n.y + n.height / 2 };
    }
  }

  function sideDir(side) {
    switch (side) {
      case 'top': return { x: 0, y: -1 };
      case 'bottom': return { x: 0, y: 1 };
      case 'left': return { x: -1, y: 0 };
      default: return { x: 1, y: 0 };
    }
  }

  function r1(v) { return Math.round(v * 10) / 10; }

  function arrowPoints(tip, dir) {
    var size = 11;
    var half = 5.5;
    var bx = tip.x - dir.x * size;
    var by = tip.y - dir.y * size;
    var px = -dir.y;
    var py = dir.x;
    return [tip.x, tip.y, bx + px * half, by + py * half, bx - px * half, by - py * half]
      .map(r1).join(' ').replace(/(\S+) (\S+)/g, '$1,$2');
  }

  /** Path geometry for an edge, or null when an endpoint cannot be drawn. */
  function edgeGeometry(model, e) {
    if (!isObj(e)) return null;
    var a = findNode(model, e.fromNode);
    var b = findNode(model, e.toNode);
    if (!isRenderable(a) || !isRenderable(b)) return null;
    var auto = chooseSides(a, b);
    var fs = SIDES.indexOf(e.fromSide) >= 0 ? e.fromSide : auto[0];
    var ts = SIDES.indexOf(e.toSide) >= 0 ? e.toSide : auto[1];
    return curveBetween(anchor(a, fs), fs, anchor(b, ts), ts, e.fromEnd === 'arrow', e.toEnd !== 'none');
  }

  function curveBetween(p1, fs, p2, ts, arrowStart, arrowEnd) {
    var d1 = sideDir(fs);
    var d2 = ts ? sideDir(ts) : { x: 0, y: 0 };
    var dist = Math.sqrt((p2.x - p1.x) * (p2.x - p1.x) + (p2.y - p1.y) * (p2.y - p1.y));
    var k = clamp(dist * 0.4, 30, 160);
    var c1 = { x: p1.x + d1.x * k, y: p1.y + d1.y * k };
    var c2 = { x: p2.x + d2.x * k, y: p2.y + d2.y * k };
    var d = 'M' + r1(p1.x) + ',' + r1(p1.y) + ' C' + r1(c1.x) + ',' + r1(c1.y) + ' ' +
      r1(c2.x) + ',' + r1(c2.y) + ' ' + r1(p2.x) + ',' + r1(p2.y);
    var mid = { x: r1((p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8), y: r1((p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8) };
    var arrows = [];
    if (arrowEnd && ts) arrows.push(arrowPoints(p2, { x: -d2.x, y: -d2.y }));
    if (arrowStart) arrows.push(arrowPoints(p1, { x: -d1.x, y: -d1.y }));
    return { d: d, mid: mid, arrows: arrows, from: p1, to: p2 };
  }

  function bounds(nodes) {
    var b = null;
    nodes.forEach(function (n) {
      if (!isRenderable(n)) return;
      if (!b) b = { minX: n.x, minY: n.y, maxX: n.x + n.width, maxY: n.y + n.height };
      else {
        b.minX = Math.min(b.minX, n.x); b.minY = Math.min(b.minY, n.y);
        b.maxX = Math.max(b.maxX, n.x + n.width); b.maxY = Math.max(b.maxY, n.y + n.height);
      }
    });
    return b;
  }

  function clampScale(s) { return clamp(isNum(s) ? s : 1, MIN_SCALE, MAX_SCALE); }

  /** View transform that fits bounds b into a vw x vh viewport (never zooms past 100%). */
  function fitView(b, vw, vh, pad) {
    pad = isNum(pad) ? pad : 48;
    if (!b) return { x: Math.round(vw / 2), y: Math.round(vh / 2), scale: 1 };
    var bw = Math.max(1, b.maxX - b.minX);
    var bh = Math.max(1, b.maxY - b.minY);
    var s = clampScale(Math.min(1, (vw - 2 * pad) / bw, (vh - 2 * pad) / bh));
    return { x: vw / 2 - (b.minX + bw / 2) * s, y: vh / 2 - (b.minY + bh / 2) * s, scale: s };
  }

  /** Zooms by factor keeping the screen point (sx, sy) fixed. */
  function zoomAt(view, factor, sx, sy) {
    var ns = clampScale(view.scale * factor);
    var wx = (sx - view.x) / view.scale;
    var wy = (sy - view.y) / view.scale;
    return { x: sx - wx * ns, y: sy - wy * ns, scale: ns };
  }

  function screenToWorld(view, sx, sy) {
    return { x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale };
  }

  /** Nodes fully inside a group's rectangle (moved together with the group). */
  function nodesInside(model, group) {
    return model.nodes.filter(function (n) {
      return n !== group && isRenderable(n) && n.x >= group.x && n.y >= group.y &&
        n.x + n.width <= group.x + group.width && n.y + n.height <= group.y + group.height;
    });
  }

  function firstLine(s, max) {
    s = String(s == null ? '' : s).trim().split(/\r?\n/)[0];
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function nodeTitle(n, titles) {
    if (!isObj(n)) return 'Unknown card';
    switch (n.type) {
      case 'text': return firstLine(n.text, 60) || 'Empty text card';
      case 'file': return (titles && n.file && titles[n.file]) || baseName(n.file).replace(/\.md$/i, '') || 'No file';
      case 'link': return firstLine(n.url, 60) || 'Empty link';
      case 'group': return firstLine(n.label, 60) || 'Untitled group';
      default: return 'Card (' + firstLine(n.type, 20) + ')';
    }
  }

  function describeNode(n, titles) {
    if (!isObj(n)) return 'Unknown card';
    var kind = { text: 'Text card', link: 'Link card', group: 'Group' }[n.type] ||
      (n.type === 'file' ? (isNotePath(n.file) ? 'Note card' : 'File card') : 'Card');
    return kind + ': ' + nodeTitle(n, titles);
  }

  function describeEdge(model, e, titles) {
    var a = findNode(model, e.fromNode);
    var b = findNode(model, e.toNode);
    var s = 'Connection from ' + nodeTitle(a, titles) + ' to ' + nodeTitle(b, titles);
    if (typeof e.label === 'string' && e.label) s += ', labelled ' + firstLine(e.label, 40);
    return s;
  }

  /** Normalizes a host response; host error objects become rejections. */
  function unwrap(p) {
    return Promise.resolve(p).then(function (r) {
      if (isObj(r) && r.error != null && r.error !== false) {
        var m = typeof r.error === 'string' ? r.error : (isObj(r.error) && r.error.message) || 'Host error';
        throw new Error(String(m));
      }
      return r;
    });
  }

  /** One open canvas document: path, revision, model and saved snapshot. */
  function Session(call) {
    this.call = call;
    this.reset();
  }
  Session.prototype.reset = function () {
    this.path = null;
    this.revision = null;
    this.model = null;
    this.snapshot = null;
    this.isNew = false;
    this.saving = null;
  };
  Session.prototype.isDirty = function () {
    return !!this.model && serializeCanvas(this.model) !== this.snapshot;
  };
  Session.prototype.create = function (path) {
    var p = toCanvasPath(path, true);
    if (!p) throw new Error('Not a valid vault-relative .canvas path.');
    this.reset();
    this.model = parseCanvas('');
    this.path = p;
    this.isNew = true;
    this.snapshot = serializeCanvas(this.model);
    return this.model;
  };
  Session.prototype.open = function (path) {
    var self = this;
    var p = toCanvasPath(path);
    if (!p) return Promise.reject(new Error('Not a vault-relative .canvas path: ' + String(path)));
    return unwrap(Promise.resolve().then(function () { return self.call('document.read', { path: p }); }))
      .then(function (res) {
        if (!isObj(res)) throw new Error('Unexpected response from host.');
        var m = parseCanvas(res.content);
        self.reset();
        self.model = m;
        self.path = toCanvasPath(res.path) || p;
        self.revision = res.revision == null ? null : String(res.revision);
        self.isNew = self.revision === null;
        self.snapshot = serializeCanvas(m);
        return m;
      });
  };
  Session.prototype.save = function () {
    var self = this;
    if (!this.model) return Promise.resolve(null);
    if (this.saving) return this.saving;
    var model = this.model;
    var content = serializeCanvas(model);
    var payload = { path: this.path, content: content, revision: this.revision == null ? null : this.revision };
    this.saving = unwrap(Promise.resolve().then(function () { return self.call('document.write', payload); }))
      .then(function (res) {
        if (!isObj(res) || res.revision == null) throw new Error('The host did not confirm the save.');
        if (self.model === model) {
          self.revision = String(res.revision);
          self.path = toCanvasPath(res.path) || self.path;
          self.snapshot = content;
          self.isNew = false;
        }
        return res;
      });
    var clear = function () { self.saving = null; };
    this.saving.then(clear, clear);
    return this.saving;
  };

  var Core = {
    PRESET_COLORS: PRESET_COLORS, COLOR_NAMES: COLOR_NAMES, SIDES: SIDES, NODE_TYPES: NODE_TYPES,
    MIN_SCALE: MIN_SCALE, MAX_SCALE: MAX_SCALE, MIN_W: MIN_W, MIN_H: MIN_H,
    isObj: isObj, safeColor: safeColor, normalizePath: normalizePath, toCanvasPath: toCanvasPath,
    isNotePath: isNotePath, baseName: baseName, newId: newId, parseCanvas: parseCanvas,
    serializeCanvas: serializeCanvas, isRenderable: isRenderable, findNode: findNode, findEdge: findEdge,
    addNode: addNode, removeNode: removeNode, addEdge: addEdge, removeEdge: removeEdge, edgesOf: edgesOf,
    chooseSides: chooseSides, anchor: anchor, edgeGeometry: edgeGeometry, curveBetween: curveBetween,
    bounds: bounds, fitView: fitView, zoomAt: zoomAt, clampScale: clampScale, screenToWorld: screenToWorld,
    nodesInside: nodesInside, nodeTitle: nodeTitle, describeNode: describeNode, describeEdge: describeEdge,
    unwrap: unwrap, Session: Session
  };

  if (typeof module === 'object' && module && module.exports) module.exports = Core;
  if (typeof document === 'undefined' || !global || !global.document) return;

  /* ======================================================================
   * UI
   * ==================================================================== */
  var doc = global.document;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var scriptEl = doc.currentScript;
  var CSS_HREF = (function () {
    try { return new URL('canvas.css', (scriptEl && scriptEl.src) || doc.baseURI).href; } catch (e) { return 'canvas.css'; }
  })();

  function hostCall(command, payload) {
    var b = global.brain;
    if (!b || typeof b.call !== 'function') return Promise.reject(new Error('The AI Brain host bridge is unavailable.'));
    try { return Promise.resolve(b.call(command, payload)); } catch (e) { return Promise.reject(e); }
  }

  var S = {
    built: false,
    open: false,
    session: new Session(hostCall),
    view: { x: 0, y: 0, scale: 1 },
    sel: null,               // { kind: 'node'|'edge', id }
    connectFrom: null,       // node id while in keyboard/toolbar connect mode
    drag: null,
    listing: { notes: [], files: [] },
    titles: Object.create(null),
    lastFocus: null,
    guardPromise: null,
    modalDepth: 0,
    addCount: 0,
    edgeFrame: 0
  };
  var E = {};

  function model() { return S.session.model; }

  /* ---------- safe DOM helpers ---------- */
  function h(tag, attrs, children) {
    var el = doc.createElement(tag);
    applyAttrs(el, attrs);
    (children || []).forEach(function (c) {
      if (c == null) return;
      el.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
    });
    return el;
  }
  function s(tag, attrs) {
    var el = doc.createElementNS(SVG_NS, tag);
    applyAttrs(el, attrs);
    return el;
  }
  function applyAttrs(el, attrs) {
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') el.textContent = String(v);
      else if (k.indexOf('on') === 0 && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    });
  }
  function clear(el) { while (el && el.firstChild) el.removeChild(el.firstChild); }
  function button(label, attrs, onClick) {
    var a = { type: 'button', class: 'bc-btn', text: label };
    Object.keys(attrs || {}).forEach(function (k) { a[k] = attrs[k]; });
    var b = h('button', a);
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }
  function field(labelText, control, hint) {
    var id = 'bc-f-' + Math.random().toString(36).slice(2, 9);
    control.id = id;
    var wrap = h('div', { class: 'bc-field' }, [h('label', { for: id, text: labelText }), control]);
    if (hint) wrap.appendChild(h('div', { class: 'bc-hint', text: hint }));
    return wrap;
  }
  function focusEl(el) { if (el && typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); } } }

  function ensureCss() {
    var links = doc.querySelectorAll('link[rel~="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      if (/(^|\/)canvas\.css([?#]|$)/.test(links[i].getAttribute('href') || '')) return;
    }
    if (doc.getElementById('bc-stylesheet')) return;
    var l = doc.createElement('link');
    l.id = 'bc-stylesheet';
    l.rel = 'stylesheet';
    l.href = CSS_HREF;
    (doc.head || doc.documentElement).appendChild(l);
  }

  /* ---------- status ---------- */
  var statusTimer = 0;
  function status(msg) {
    if (!E.status) return;
    E.alert.textContent = '';
    E.status.textContent = msg;
    clearTimeout(statusTimer);
  }
  function alertMsg(msg) {
    if (!E.alert) return;
    E.alert.textContent = '';
    // Re-set on next tick so repeated identical alerts are announced.
    setTimeout(function () { E.alert.textContent = msg; }, 30);
    E.status.textContent = '';
  }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function errText(e) { return (e && e.message) ? String(e.message) : String(e); }

  /* ---------- build ---------- */
  function build() {
    if (S.built) return;
    S.built = true;
    ensureCss();

    E.root = h('div', {
      class: 'bc-overlay', role: 'dialog', 'aria-modal': 'true',
      'aria-labelledby': 'bc-title', 'aria-describedby': 'bc-help', hidden: true
    });
    E.main = h('div', { class: 'bc-shell' });

    // Toolbar
    E.fileLabel = h('span', { class: 'bc-file', text: 'No canvas open' });
    E.dirtyMark = h('span', { class: 'bc-dirty', hidden: true, text: 'Unsaved' });
    E.btnNew = button('New', { title: 'New canvas' }, function () { doNew(); });
    E.btnOpen = button('Open…', { title: 'Open a canvas' }, function () { doChoose(); });
    E.btnSave = button('Save', { title: 'Save canvas (Ctrl+S)', class: 'bc-btn bc-primary' }, function () { doSave(); });
    E.btnText = button('+ Text', { title: 'Add a text card' }, function () { addText(); });
    E.btnNote = button('+ Note', { title: 'Add a note card' }, function () { addFileCard('note'); });
    E.btnFile = button('+ File', { title: 'Add a file card' }, function () { addFileCard('file'); });
    E.btnConnect = button('Connect', { title: 'Connect the selected card to another (C)', 'aria-pressed': 'false' }, function () {
      if (S.connectFrom) cancelConnect(); else startConnect();
    });
    E.btnZoomOut = button('−', { title: 'Zoom out (-)', 'aria-label': 'Zoom out' }, function () { zoomBy(1 / 1.2); });
    E.zoomLabel = button('100%', { title: 'Reset zoom to 100%', 'aria-label': 'Reset zoom to 100%', class: 'bc-btn bc-zoom' }, function () {
      var r = E.viewport.getBoundingClientRect();
      S.view = zoomAt(S.view, 1 / S.view.scale, r.width / 2, r.height / 2);
      applyView();
    });
    E.btnZoomIn = button('+', { title: 'Zoom in (+)', 'aria-label': 'Zoom in' }, function () { zoomBy(1.2); });
    E.btnFit = button('Fit', { title: 'Fit all cards (0)' }, function () { fit(); });
    E.btnDelete = button('Delete', { title: 'Remove selection (Delete)', class: 'bc-btn bc-danger' }, function () { deleteSelection(); });
    E.btnClose = button('Close', { title: 'Close canvas (Esc)' }, function () { close(); });

    var toolbar = h('div', { class: 'bc-toolbar', role: 'toolbar', 'aria-label': 'Canvas tools' }, [
      h('div', { class: 'bc-titlebox' }, [h('h2', { id: 'bc-title', text: 'Canvas' }), E.fileLabel, E.dirtyMark]),
      h('div', { class: 'bc-group' }, [E.btnNew, E.btnOpen, E.btnSave]),
      h('div', { class: 'bc-group' }, [E.btnText, E.btnNote, E.btnFile, E.btnConnect]),
      h('div', { class: 'bc-group' }, [E.btnZoomOut, E.zoomLabel, E.btnZoomIn, E.btnFit]),
      h('div', { class: 'bc-group' }, [E.btnDelete]),
      h('div', { class: 'bc-spacer' }),
      E.btnClose
    ]);

    // Board
    E.svg = s('svg', { class: 'bc-edges', focusable: 'false' });
    E.edgeLayer = s('g', {});
    E.tempPath = s('path', { class: 'bc-temp-edge', d: '' });
    E.svg.appendChild(E.edgeLayer);
    E.svg.appendChild(E.tempPath);
    E.nodes = h('div', { class: 'bc-nodes' });
    E.world = h('div', { class: 'bc-world' }, [E.svg, E.nodes]);
    E.empty = h('div', { class: 'bc-empty' }, [
      h('p', { class: 'bc-empty-title', text: 'No canvas open' }),
      h('p', { text: 'Create a new canvas or open an existing .canvas file from this vault.' }),
      h('div', { class: 'bc-row' }, [
        button('New canvas', { class: 'bc-btn bc-primary' }, function () { doNew(); }),
        button('Open canvas…', {}, function () { doChoose(); })
      ])
    ]);
    E.viewport = h('div', {
      class: 'bc-viewport', tabindex: '0', role: 'region', 'aria-roledescription': 'canvas board',
      'aria-label': 'Canvas board', 'aria-describedby': 'bc-help'
    }, [E.world, E.empty]);

    E.insp = h('div', { class: 'bc-insp-body' });
    var inspector = h('aside', { class: 'bc-inspector', 'aria-labelledby': 'bc-insp-title' }, [
      h('h3', { id: 'bc-insp-title', text: 'Inspector' }), E.insp
    ]);
    E.datalist = h('datalist', { id: 'bc-paths' });

    E.status = h('span', { class: 'bc-status', role: 'status', 'aria-live': 'polite' });
    E.alert = h('span', { class: 'bc-alert', role: 'alert' });
    var footer = h('div', { class: 'bc-footer' }, [
      E.status, E.alert, h('span', { class: 'bc-spacer' }),
      h('span', { class: 'bc-keys', 'aria-hidden': 'true', text: 'Drag background to pan · Ctrl+wheel to zoom · Drag ● to connect' })
    ]);
    var help = h('p', {
      id: 'bc-help', class: 'bc-sr',
      text: 'Use Tab to move between cards and connections. Arrow keys move the focused card (Shift for larger steps), ' +
        'Alt plus arrow keys resize it. Enter edits a card. C starts a connection from the focused card; ' +
        'then focus another card and press Enter. Delete removes the selection. Plus and minus zoom, 0 fits all cards, ' +
        'arrow keys on the empty board pan. Ctrl+S saves. Escape closes the canvas.'
    });

    E.main.appendChild(toolbar);
    E.main.appendChild(h('div', { class: 'bc-body' }, [E.viewport, inspector]));
    E.main.appendChild(footer);
    E.main.appendChild(help);
    E.main.appendChild(E.datalist);
    E.modalLayer = h('div', { class: 'bc-modal-layer' });
    E.root.appendChild(E.main);
    E.root.appendChild(E.modalLayer);
    (doc.body || doc.documentElement).appendChild(E.root);

    // Events
    E.root.addEventListener('keydown', onKey);
    E.viewport.addEventListener('pointerdown', onPointerDown);
    E.viewport.addEventListener('pointermove', onPointerMove);
    E.viewport.addEventListener('pointerup', onPointerUp);
    E.viewport.addEventListener('pointercancel', onPointerCancel);
    E.viewport.addEventListener('lostpointercapture', onPointerCancel);
    E.viewport.addEventListener('wheel', onWheel, { passive: false });
    E.viewport.addEventListener('dblclick', onDblClick);
    E.viewport.addEventListener('scroll', function () { E.viewport.scrollTop = 0; E.viewport.scrollLeft = 0; });
    E.viewport.addEventListener('focusin', onFocusIn);
    global.addEventListener('keydown', onGlobalKey, true);
    global.addEventListener('beforeunload', function (ev) {
      if (S.session.isDirty()) { ev.preventDefault(); ev.returnValue = ''; return ''; }
      return undefined;
    });
    global.addEventListener('resize', function () { if (S.open) renderEdges(); });
  }

  /* ---------- chrome / rendering ---------- */
  function updateChrome() {
    if (!S.built) return;
    var m = model();
    var dirty = S.session.isDirty();
    E.fileLabel.textContent = m ? S.session.path : 'No canvas open';
    E.fileLabel.title = m ? S.session.path : '';
    E.dirtyMark.hidden = !dirty;
    E.dirtyMark.textContent = S.session.isNew && !dirty ? 'New' : 'Unsaved';
    if (S.session.isNew && m) E.dirtyMark.hidden = false;
    E.btnSave.disabled = !m || !!S.session.saving || (!dirty && !S.session.isNew);
    [E.btnText, E.btnNote, E.btnFile, E.btnZoomOut, E.btnZoomIn, E.zoomLabel, E.btnFit].forEach(function (b) { b.disabled = !m; });
    E.btnConnect.disabled = !m || !(S.connectFrom || (S.sel && S.sel.kind === 'node'));
    E.btnConnect.setAttribute('aria-pressed', S.connectFrom ? 'true' : 'false');
    E.btnDelete.disabled = !m || !S.sel;
    E.root.classList.toggle('bc-connecting', !!S.connectFrom);
  }

  function applyView() {
    var v = S.view;
    E.world.style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.scale + ')';
    var g = 24 * v.scale;
    E.viewport.style.backgroundSize = g + 'px ' + g + 'px';
    E.viewport.style.backgroundPosition = v.x + 'px ' + v.y + 'px';
    E.zoomLabel.textContent = Math.round(v.scale * 100) + '%';
  }

  function sortedNodes(m) {
    var groups = [];
    var rest = [];
    m.nodes.forEach(function (n) { if (isRenderable(n)) (n.type === 'group' ? groups : rest).push(n); });
    return groups.concat(rest);
  }

  function renderAll() {
    if (!S.built) return;
    var m = model();
    var active = doc.activeElement;
    var focusId = null;
    var focusEdge = null;
    if (active && E.world.contains(active)) {
      if (active.classList.contains('bc-node')) focusId = active.getAttribute('data-id');
      else if (active.getAttribute('data-edge-id')) focusEdge = active.getAttribute('data-edge-id');
    }
    clear(E.nodes);
    clear(E.edgeLayer);
    E.empty.hidden = !!m;
    E.world.hidden = !m;
    if (m) {
      if (S.sel && !(S.sel.kind === 'node' ? findNode(m, S.sel.id) : findEdge(m, S.sel.id))) S.sel = null;
      sortedNodes(m).forEach(function (n) { E.nodes.appendChild(buildNode(n)); });
      renderEdges();
      applyView();
    }
    renderInspector();
    updateChrome();
    if (focusId && nodeEl(focusId)) focusEl(nodeEl(focusId));
    else if (focusEdge) {
      var he = E.edgeLayer.querySelector('[data-edge-id="' + cssEsc(focusEdge) + '"]');
      if (he) focusEl(he); else focusEl(E.viewport);
    }
  }

  function cssEsc(v) {
    return (global.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }
  function nodeEl(id) {
    return E.nodes.querySelector('.bc-node[data-id="' + cssEsc(id) + '"]');
  }

  function kindLabel(n) {
    if (n.type === 'text') return 'Text';
    if (n.type === 'file') return isNotePath(n.file) ? 'Note' : 'File';
    if (n.type === 'link') return 'Link';
    if (n.type === 'group') return 'Group';
    return 'Card';
  }

  function isKnownPath(p) {
    if (!p) return false;
    if (S.titles[p] !== undefined) return true;
    return S.listing.files.some(function (f) { return f && f.path === p; });
  }

  function buildNode(n) {
    var sel = S.sel && S.sel.kind === 'node' && S.sel.id === n.id;
    var el = h('div', {
      class: 'bc-node bc-type-' + (NODE_TYPES.indexOf(n.type) >= 0 ? n.type : 'other') + (sel ? ' bc-selected' : '') +
        (S.connectFrom === n.id ? ' bc-source' : ''),
      'data-id': n.id, tabindex: '0', role: 'group', 'aria-roledescription': 'card',
      'aria-label': describeNode(n, S.titles)
    });
    positionNode(el, n);
    var c = safeColor(n.color);
    if (c) el.style.setProperty('--bc-card-accent', c);
    var head = h('div', { class: 'bc-node-head' }, [h('span', { class: 'bc-kind', text: kindLabel(n) })]);
    if (n.type === 'group') head.appendChild(h('span', { class: 'bc-group-label', text: nodeTitle(n) }));
    if (n.type === 'file' && n.file && (isNotePath(n.file) || S.titles[n.file] !== undefined)) {
      var ob = button('Open', { class: 'bc-mini', 'aria-label': 'Open ' + nodeTitle(n, S.titles) + ' in the editor' }, function (ev) {
        ev.stopPropagation();
        openNote(n.file);
      });
      head.appendChild(ob);
    }
    el.appendChild(head);
    var body = h('div', { class: 'bc-node-body' });
    fillBody(body, n);
    el.appendChild(body);
    el.appendChild(h('span', { class: 'bc-handle', 'aria-hidden': 'true', title: 'Drag to connect' }));
    el.appendChild(h('span', { class: 'bc-resize', 'aria-hidden': 'true', title: 'Drag to resize' }));
    return el;
  }

  function fillBody(body, n) {
    clear(body);
    if (n.type === 'text') {
      body.classList.add('bc-text');
      var t = typeof n.text === 'string' ? n.text : '';
      if (t) body.textContent = t;
      else body.appendChild(h('span', { class: 'bc-placeholder', text: 'Empty — press Enter or double-click to edit' }));
    } else if (n.type === 'file') {
      body.appendChild(h('div', { class: 'bc-file-title', text: nodeTitle(n, S.titles) }));
      body.appendChild(h('div', { class: 'bc-path', text: (n.file || '') + (typeof n.subpath === 'string' ? n.subpath : '') }));
      if (n.file && S.listing.loaded && !isKnownPath(n.file)) {
        body.appendChild(h('div', { class: 'bc-warn', text: 'Not found in vault' }));
      }
    } else if (n.type === 'link') {
      body.appendChild(h('div', { class: 'bc-path', text: typeof n.url === 'string' ? n.url : '' }));
    } else if (n.type !== 'group') {
      body.appendChild(h('div', { class: 'bc-placeholder', text: 'Unsupported card type (kept unchanged)' }));
    }
  }

  function positionNode(el, n) {
    el.style.left = n.x + 'px';
    el.style.top = n.y + 'px';
    el.style.width = n.width + 'px';
    el.style.height = n.height + 'px';
  }

  function refreshNode(n) {
    var old = nodeEl(n.id);
    if (!old) return;
    var fresh = buildNode(n);
    old.parentNode.replaceChild(fresh, old);
  }

  function scheduleEdges() {
    if (S.edgeFrame) return;
    var raf = global.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    S.edgeFrame = raf(function () { S.edgeFrame = 0; renderEdges(); });
  }

  function renderEdges() {
    var m = model();
    clear(E.edgeLayer);
    if (!m) return;
    var b = bounds(m.nodes) || { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    var pad = 2000;
    var left = Math.floor(b.minX - pad);
    var top = Math.floor(b.minY - pad);
    E.svg.style.left = left + 'px';
    E.svg.style.top = top + 'px';
    E.svg.setAttribute('width', String(Math.ceil(b.maxX - b.minX + 2 * pad)));
    E.svg.setAttribute('height', String(Math.ceil(b.maxY - b.minY + 2 * pad)));
    E.edgeLayer.setAttribute('transform', 'translate(' + (-left) + ',' + (-top) + ')');
    E.tempPath.setAttribute('transform', 'translate(' + (-left) + ',' + (-top) + ')');
    m.edges.forEach(function (e) {
      var g = edgeGeometry(m, e);
      if (!g) return;
      var sel = S.sel && S.sel.kind === 'edge' && S.sel.id === e.id;
      var c = safeColor(e.color);
      var grp = s('g', { class: 'bc-edge' + (sel ? ' bc-selected' : '') });
      var line = s('path', { class: 'bc-edge-line', d: g.d });
      if (c) line.style.stroke = c;
      grp.appendChild(line);
      g.arrows.forEach(function (pts) {
        var a = s('polygon', { class: 'bc-edge-arrow', points: pts });
        if (c) a.style.fill = c;
        grp.appendChild(a);
      });
      if (typeof e.label === 'string' && e.label) {
        var t = s('text', { class: 'bc-edge-label', x: g.mid.x, y: g.mid.y, 'text-anchor': 'middle', 'dominant-baseline': 'middle' });
        t.textContent = e.label.length > 80 ? e.label.slice(0, 79) + '…' : e.label;
        grp.appendChild(t);
      }
      var hit = s('path', {
        class: 'bc-edge-hit', d: g.d, tabindex: '0', role: 'button', focusable: 'true',
        'data-edge-id': e.id, 'aria-label': describeEdge(m, e, S.titles)
      });
      grp.appendChild(hit);
      E.edgeLayer.appendChild(grp);
    });
  }

  function markSelection() {
    var olds = E.world.querySelectorAll('.bc-selected');
    for (var i = 0; i < olds.length; i++) olds[i].classList.remove('bc-selected');
    if (!S.sel) return;
    if (S.sel.kind === 'node') {
      var el = nodeEl(S.sel.id);
      if (el) el.classList.add('bc-selected');
    } else {
      var hit = E.edgeLayer.querySelector('[data-edge-id="' + cssEsc(S.sel.id) + '"]');
      if (hit && hit.parentNode) hit.parentNode.classList.add('bc-selected');
    }
  }

  function select(sel) {
    var same = (!sel && !S.sel) || (sel && S.sel && sel.kind === S.sel.kind && sel.id === S.sel.id);
    S.sel = sel;
    markSelection();
    if (!same) renderInspector();
    updateChrome();
  }

  function markChanged() { updateChrome(); }

  /* ---------- inspector ---------- */
  function colorSelect(current, onChange) {
    var sel = h('select', {});
    sel.appendChild(h('option', { value: '', text: 'Default' }));
    Object.keys(PRESET_COLORS).forEach(function (k) { sel.appendChild(h('option', { value: k, text: COLOR_NAMES[k] })); });
    if (typeof current === 'string' && current && !PRESET_COLORS[current]) {
      sel.appendChild(h('option', { value: current, text: 'Custom (' + current + ')' }));
    }
    sel.value = typeof current === 'string' ? current : '';
    sel.addEventListener('change', function () { onChange(sel.value); });
    return sel;
  }

  function numberInput(value, min, onChange) {
    var inp = h('input', { type: 'number', step: '10', inputmode: 'numeric' });
    if (min != null) inp.min = String(min);
    inp.value = String(value);
    inp.addEventListener('change', function () {
      var v = Number(inp.value);
      if (!isFinite(v) || inp.value === '') { inp.value = String(value); return; }
      v = Math.round(v);
      if (min != null) v = Math.max(min, v);
      inp.value = String(v);
      value = v;
      onChange(v);
    });
    return inp;
  }

  function renderInspector() {
    if (!S.built) return;
    clear(E.insp);
    var m = model();
    if (!m) {
      E.insp.appendChild(h('p', { class: 'bc-muted', text: 'Open or create a canvas to start.' }));
      return;
    }
    if (!S.sel) {
      var hidden = m.nodes.filter(function (n) { return !isRenderable(n); }).length;
      var shown = m.nodes.length - hidden;
      var drawn = m.edges.filter(function (e) { return edgeGeometry(m, e); }).length;
      E.insp.appendChild(h('p', { text: shown + (shown === 1 ? ' card, ' : ' cards, ') + drawn + (drawn === 1 ? ' connection.' : ' connections.') }));
      if (hidden || drawn !== m.edges.length) {
        E.insp.appendChild(h('p', { class: 'bc-muted', text: 'Some entries cannot be drawn; they are kept unchanged in the file.' }));
      }
      E.insp.appendChild(h('p', { class: 'bc-muted', text: 'Select a card or connection to edit it. Drag the dot on a card’s right edge onto another card to connect them.' }));
      return;
    }
    if (S.sel.kind === 'node') inspectNode(m, findNode(m, S.sel.id));
    else inspectEdge(m, findEdge(m, S.sel.id));
  }

  function inspectNode(m, n) {
    if (!n) return;
    var box = E.insp;
    box.appendChild(h('p', { class: 'bc-insp-kind', text: describeNode(n, S.titles) }));
    var after = function () { refreshNode(n); markSelection(); markChanged(); };
    if (n.type === 'text') {
      var ta = h('textarea', { rows: '8', class: 'bc-insp-text', spellcheck: 'true' });
      ta.value = typeof n.text === 'string' ? n.text : '';
      ta.addEventListener('input', function () { n.text = ta.value; after(); });
      box.appendChild(field('Text (Markdown)', ta));
    } else if (n.type === 'file') {
      var fi = h('input', { type: 'text', list: 'bc-paths', autocomplete: 'off', spellcheck: 'false' });
      fi.value = typeof n.file === 'string' ? n.file : '';
      fi.addEventListener('change', function () {
        var p = normalizePath(fi.value);
        if (!p) { alertMsg('That is not a valid vault-relative path.'); fi.value = n.file || ''; return; }
        n.file = p;
        after();
        renderInspector();
        focusEl(E.insp.querySelector('input'));
      });
      box.appendChild(field('File path', fi, 'Vault-relative, e.g. Projects/Plan.md'));
      if (n.file && (isNotePath(n.file) || S.titles[n.file] !== undefined)) {
        box.appendChild(button('Open in editor', { class: 'bc-btn bc-primary' }, function () { openNote(n.file); }));
      }
    } else if (n.type === 'link') {
      var ui = h('input', { type: 'text', spellcheck: 'false' });
      ui.value = typeof n.url === 'string' ? n.url : '';
      ui.addEventListener('input', function () { n.url = ui.value; after(); });
      box.appendChild(field('URL (shown as text only)', ui));
    } else if (n.type === 'group') {
      var li = h('input', { type: 'text' });
      li.value = typeof n.label === 'string' ? n.label : '';
      li.addEventListener('input', function () {
        if (li.value) n.label = li.value; else delete n.label;
        after();
      });
      box.appendChild(field('Group label', li));
    }
    box.appendChild(field('Color', colorSelect(n.color, function (v) {
      if (v) n.color = v; else delete n.color;
      after();
    })));
    var geo = h('div', { class: 'bc-grid' });
    var geoChange = function () { refreshNode(n); markSelection(); renderEdges(); markSelection(); markChanged(); };
    geo.appendChild(field('X', numberInput(n.x, null, function (v) { n.x = v; geoChange(); })));
    geo.appendChild(field('Y', numberInput(n.y, null, function (v) { n.y = v; geoChange(); })));
    geo.appendChild(field('Width', numberInput(n.width, MIN_W, function (v) { n.width = v; geoChange(); })));
    geo.appendChild(field('Height', numberInput(n.height, MIN_H, function (v) { n.height = v; geoChange(); })));
    box.appendChild(geo);

    var conns = edgesOf(m, n.id);
    box.appendChild(h('h4', { text: 'Connections (' + conns.length + ')' }));
    if (conns.length) {
      var ul = h('ul', { class: 'bc-conn-list' });
      conns.forEach(function (e) {
        var out = e.fromNode === n.id;
        var other = findNode(m, out ? e.toNode : e.fromNode);
        var label = (out ? '→ ' : '← ') + nodeTitle(other, S.titles);
        var item = h('li', {}, [
          button(label, { class: 'bc-link', title: 'Select this connection' }, function () { selectAndFocusEdge(e.id); }),
          button('Remove', { class: 'bc-mini', 'aria-label': 'Remove connection ' + (out ? 'to ' : 'from ') + nodeTitle(other, S.titles) }, function () {
            removeEdge(m, e.id);
            renderAll();
            status('Connection removed.');
            focusEl(nodeEl(n.id));
          })
        ]);
        ul.appendChild(item);
      });
      box.appendChild(ul);
    } else {
      box.appendChild(h('p', { class: 'bc-muted', text: 'None. Press C or use Connect to link this card.' }));
    }
    box.appendChild(h('div', { class: 'bc-row' }, [
      button('Connect…', {}, function () { startConnect(); }),
      button('Delete card', { class: 'bc-btn bc-danger' }, function () { deleteSelection(); })
    ]));
  }

  function inspectEdge(m, e) {
    if (!e) return;
    var box = E.insp;
    box.appendChild(h('p', { class: 'bc-insp-kind', text: describeEdge(m, e, S.titles) }));
    var after = function () { renderEdges(); markSelection(); markChanged(); };
    var li = h('input', { type: 'text' });
    li.value = typeof e.label === 'string' ? e.label : '';
    li.addEventListener('input', function () { if (li.value) e.label = li.value; else delete e.label; after(); });
    box.appendChild(field('Label', li));
    box.appendChild(field('Color', colorSelect(e.color, function (v) { if (v) e.color = v; else delete e.color; after(); })));
    var endBox = h('input', { type: 'checkbox' });
    endBox.checked = e.toEnd !== 'none';
    endBox.addEventListener('change', function () {
      if (endBox.checked) { if (e.toEnd !== undefined) e.toEnd = 'arrow'; } else e.toEnd = 'none';
      after();
    });
    var startBox = h('input', { type: 'checkbox' });
    startBox.checked = e.fromEnd === 'arrow';
    startBox.addEventListener('change', function () {
      if (startBox.checked) e.fromEnd = 'arrow'; else if (e.fromEnd !== undefined) e.fromEnd = 'none';
      after();
    });
    box.appendChild(h('div', { class: 'bc-check' }, [endBox, h('label', { text: 'Arrow at target' })]));
    box.appendChild(h('div', { class: 'bc-check' }, [startBox, h('label', { text: 'Arrow at source' })]));
    endBox.id = 'bc-end-arrow'; endBox.nextSibling.setAttribute('for', 'bc-end-arrow');
    startBox.id = 'bc-start-arrow'; startBox.nextSibling.setAttribute('for', 'bc-start-arrow');
    box.appendChild(h('div', { class: 'bc-row' }, [
      button('Go to source', {}, function () { selectAndFocusNode(e.fromNode); }),
      button('Go to target', {}, function () { selectAndFocusNode(e.toNode); })
    ]));
    box.appendChild(button('Delete connection', { class: 'bc-btn bc-danger' }, function () { deleteSelection(); }));
  }

  function selectAndFocusNode(id) {
    var m = model();
    var n = m && findNode(m, id);
    if (!n || !isRenderable(n)) return;
    select({ kind: 'node', id: id });
    ensureVisible(n);
    focusEl(nodeEl(id));
  }
  function selectAndFocusEdge(id) {
    select({ kind: 'edge', id: id });
    var hit = E.edgeLayer.querySelector('[data-edge-id="' + cssEsc(id) + '"]');
    if (hit) focusEl(hit);
  }

  /* ---------- view ops ---------- */
  function viewportSize() {
    var r = E.viewport.getBoundingClientRect();
    return { w: r.width || 800, h: r.height || 600, left: r.left, top: r.top };
  }
  function zoomBy(f) {
    if (!model()) return;
    var v = viewportSize();
    S.view = zoomAt(S.view, f, v.w / 2, v.h / 2);
    applyView();
  }
  function fit() {
    var m = model();
    if (!m) return;
    var v = viewportSize();
    S.view = fitView(bounds(m.nodes), v.w, v.h, 48);
    applyView();
  }
  function ensureVisible(n) {
    var v = viewportSize();
    var sc = S.view.scale;
    var margin = 32;
    var x1 = n.x * sc + S.view.x;
    var y1 = n.y * sc + S.view.y;
    var x2 = x1 + n.width * sc;
    var y2 = y1 + n.height * sc;
    var dx = 0;
    var dy = 0;
    if (x2 > v.w - margin) dx = v.w - margin - x2;
    if (x1 + dx < margin) dx = margin - x1;
    if (y2 > v.h - margin) dy = v.h - margin - y2;
    if (y1 + dy < margin) dy = margin - y1;
    if (dx || dy) { S.view.x += dx; S.view.y += dy; applyView(); }
  }
  function centerWorld() {
    var v = viewportSize();
    return screenToWorld(S.view, v.w / 2, v.h / 2);
  }
  function nextPlacement(type) {
    var c = centerWorld();
    var sz = DEFAULT_SIZE[type];
    var k = (S.addCount++ % 8) * 24;
    return { x: c.x - sz[0] / 2 + k, y: c.y - sz[1] / 2 + k };
  }

  /* ---------- editing ops ---------- */
  function addText() {
    var m = model();
    if (!m) return;
    var n = addNode(m, 'text', nextPlacement('text'));
    S.sel = { kind: 'node', id: n.id };
    renderAll();
    ensureVisible(n);
    status('Text card added.');
    startInlineEdit(n.id);
  }

  function addFileCard(kind) {
    var m = model();
    if (!m) return;
    pickPath(kind).then(function (path) {
      if (!path || model() !== m) return;
      var n = addNode(m, 'file', Object.assign({ file: path }, nextPlacement('file')));
      S.sel = { kind: 'node', id: n.id };
      renderAll();
      ensureVisible(n);
      focusEl(nodeEl(n.id));
      status((kind === 'note' ? 'Note' : 'File') + ' card added: ' + path);
    });
  }

  function deleteSelection() {
    var m = model();
    if (!m || !S.sel) return;
    if (S.sel.kind === 'node') {
      var n = findNode(m, S.sel.id);
      var label = describeNode(n, S.titles);
      var removed = removeNode(m, S.sel.id);
      if (removed < 0) return;
      status(label + ' deleted' + (removed ? ' with ' + removed + (removed === 1 ? ' connection.' : ' connections.') : '.'));
    } else {
      if (!removeEdge(m, S.sel.id)) return;
      status('Connection deleted.');
    }
    if (S.connectFrom && !findNode(m, S.connectFrom)) S.connectFrom = null;
    S.sel = null;
    renderAll();
    focusEl(E.viewport);
  }

  function startConnect() {
    var m = model();
    if (!m || !S.sel || S.sel.kind !== 'node') { status('Select a card first, then press C to connect it.'); return; }
    S.connectFrom = S.sel.id;
    var el = nodeEl(S.connectFrom);
    if (el) el.classList.add('bc-source');
    updateChrome();
    status('Connecting from ' + nodeTitle(findNode(m, S.connectFrom), S.titles) +
      '. Click a card, or focus one and press Enter. Escape cancels.');
    if (el && doc.activeElement !== el) focusEl(el);
  }
  function cancelConnect(silent) {
    if (!S.connectFrom) return;
    var el = nodeEl(S.connectFrom);
    if (el) el.classList.remove('bc-source');
    S.connectFrom = null;
    updateChrome();
    if (!silent) status('Connection cancelled.');
  }
  function connect(fromId, toId) {
    var m = model();
    if (!m) return;
    if (fromId === toId) { status('A card cannot connect to itself.'); return; }
    var e = addEdge(m, fromId, toId);
    if (!e) { status('These cards are already connected.'); return; }
    renderEdges();
    markSelection();
    renderInspector();
    markChanged();
    status('Connected ' + nodeTitle(findNode(m, fromId), S.titles) + ' to ' + nodeTitle(findNode(m, toId), S.titles) + '.');
  }
  function completeConnect(toId) {
    var from = S.connectFrom;
    cancelConnect(true);
    connect(from, toId);
  }

  function startInlineEdit(id) {
    var m = model();
    var n = m && findNode(m, id);
    var el = nodeEl(id);
    if (!n || !el) return;
    if (n.type !== 'text') {
      var first = E.insp.querySelector('input, textarea, select');
      if (S.sel && S.sel.id === id && first) focusEl(first);
      return;
    }
    var body = el.querySelector('.bc-node-body');
    if (!body || body.querySelector('textarea')) return;
    var ta = h('textarea', { class: 'bc-inline', 'aria-label': 'Card text', spellcheck: 'true' });
    ta.value = typeof n.text === 'string' ? n.text : '';
    clear(body);
    body.appendChild(ta);
    el.classList.add('bc-editing');
    focusEl(ta);
    var done = false;
    var finish = function (refocus) {
      if (done) return;
      done = true;
      el.classList.remove('bc-editing');
      fillBody(body, n);
      el.setAttribute('aria-label', describeNode(n, S.titles));
      markChanged();
      if (refocus) focusEl(el);
    };
    ta.addEventListener('input', function () {
      n.text = ta.value;
      var it = E.insp.querySelector('.bc-insp-text');
      if (it && S.sel && S.sel.id === id) it.value = ta.value;
      markChanged();
    });
    ta.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) {
        ev.preventDefault();
        ev.stopPropagation();
        finish(true);
      }
    });
    ta.addEventListener('blur', function () { finish(false); });
  }

  /* ---------- pointer ---------- */
  function clientToWorld(cx, cy) {
    var v = viewportSize();
    return screenToWorld(S.view, cx - v.left, cy - v.top);
  }

  function onPointerDown(ev) {
    var m = model();
    if (!m) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0 && ev.button !== 1) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('button, input, textarea, select, a, .bc-empty')) return;
    var nodeE = t.closest('.bc-node');
    var hit = t.closest('[data-edge-id]');
    var id = nodeE && nodeE.getAttribute('data-id');
    var n = id && findNode(m, id);
    var pan = ev.button === 1 || (!nodeE && !hit);

    if (!pan && n && t.closest('.bc-handle')) {
      S.drag = { kind: 'connect', from: id, sx: ev.clientX, sy: ev.clientY, moved: false };
    } else if (!pan && n && t.closest('.bc-resize')) {
      select({ kind: 'node', id: id });
      S.drag = { kind: 'resize', n: n, el: nodeE, sx: ev.clientX, sy: ev.clientY, w0: n.width, h0: n.height, moved: false };
    } else if (!pan && n) {
      if (S.connectFrom) {
        ev.preventDefault();
        if (S.connectFrom !== id) completeConnect(id); else cancelConnect();
        return;
      }
      select({ kind: 'node', id: id });
      focusEl(nodeE);
      var items = [{ n: n, x0: n.x, y0: n.y }];
      if (n.type === 'group') {
        nodesInside(m, n).forEach(function (c) { items.push({ n: c, x0: c.x, y0: c.y }); });
      }
      S.drag = { kind: 'move', items: items, sx: ev.clientX, sy: ev.clientY, moved: false };
    } else if (!pan && hit) {
      ev.preventDefault();
      selectAndFocusEdge(hit.getAttribute('data-edge-id'));
      return;
    } else {
      S.drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, vx: S.view.x, vy: S.view.y, moved: false };
      E.viewport.classList.add('bc-panning');
    }
    try { E.viewport.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    S.drag.pointerId = ev.pointerId;
    ev.preventDefault();
  }

  function onPointerMove(ev) {
    var d = S.drag;
    if (!d || ev.pointerId !== d.pointerId) return;
    var dxs = ev.clientX - d.sx;
    var dys = ev.clientY - d.sy;
    if (!d.moved && Math.abs(dxs) + Math.abs(dys) < 3) return;
    d.moved = true;
    var sc = S.view.scale;
    if (d.kind === 'pan') {
      S.view.x = d.vx + dxs;
      S.view.y = d.vy + dys;
      applyView();
    } else if (d.kind === 'move') {
      d.items.forEach(function (it) {
        it.n.x = Math.round(it.x0 + dxs / sc);
        it.n.y = Math.round(it.y0 + dys / sc);
        var el = nodeEl(it.n.id);
        if (el) positionNode(el, it.n);
      });
      scheduleEdges();
    } else if (d.kind === 'resize') {
      d.n.width = Math.max(MIN_W, Math.round(d.w0 + dxs / sc));
      d.n.height = Math.max(MIN_H, Math.round(d.h0 + dys / sc));
      var rel = nodeEl(d.n.id);
      if (rel) positionNode(rel, d.n);
      scheduleEdges();
    } else if (d.kind === 'connect') {
      var m = model();
      var a = m && findNode(m, d.from);
      if (!a) return;
      var p = clientToWorld(ev.clientX, ev.clientY);
      var target = nodeUnder(ev.clientX, ev.clientY);
      var g;
      if (target && target !== a) {
        var sides = chooseSides(a, target);
        g = curveBetween(anchor(a, sides[0]), sides[0], anchor(target, sides[1]), sides[1], false, true);
      } else {
        var fs = Math.abs(p.x - (a.x + a.width / 2)) >= Math.abs(p.y - (a.y + a.height / 2))
          ? (p.x >= a.x + a.width / 2 ? 'right' : 'left') : (p.y >= a.y + a.height / 2 ? 'bottom' : 'top');
        g = curveBetween(anchor(a, fs), fs, p, null, false, false);
      }
      E.tempPath.setAttribute('d', g.d);
      var over = E.nodes.querySelectorAll('.bc-drop');
      for (var i = 0; i < over.length; i++) over[i].classList.remove('bc-drop');
      if (target && target !== a) { var te = nodeEl(target.id); if (te) te.classList.add('bc-drop'); }
    }
  }

  function nodeUnder(cx, cy) {
    var el = doc.elementFromPoint(cx, cy);
    var ne = el && el.closest ? el.closest('.bc-node') : null;
    if (!ne || !E.nodes.contains(ne)) return null;
    return findNode(model(), ne.getAttribute('data-id'));
  }

  function endDrag(ev, cancelled) {
    var d = S.drag;
    if (!d) return;
    if (ev && d.pointerId !== undefined && ev.pointerId !== d.pointerId) return;
    S.drag = null;
    E.viewport.classList.remove('bc-panning');
    try { if (ev && E.viewport.hasPointerCapture(ev.pointerId)) E.viewport.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    if (d.kind === 'pan') {
      if (!d.moved && !cancelled) { select(null); cancelConnect(true); focusEl(E.viewport); }
    } else if (d.kind === 'move' || d.kind === 'resize') {
      if (d.moved) { renderEdges(); markSelection(); renderInspector(); markChanged(); }
    } else if (d.kind === 'connect') {
      E.tempPath.setAttribute('d', '');
      var over = E.nodes.querySelectorAll('.bc-drop');
      for (var i = 0; i < over.length; i++) over[i].classList.remove('bc-drop');
      if (!cancelled && ev) {
        var target = nodeUnder(ev.clientX, ev.clientY);
        if (target && target.id !== d.from) connect(d.from, target.id);
        else if (!d.moved) { select({ kind: 'node', id: d.from }); startConnect(); }
      }
    }
  }
  function onPointerUp(ev) { endDrag(ev, false); }
  function onPointerCancel(ev) { if (S.drag && ev.pointerId === S.drag.pointerId) endDrag(ev, true); }

  function onWheel(ev) {
    if (!model()) return;
    if (ev.target && ev.target.closest && ev.target.closest('textarea')) return;
    ev.preventDefault();
    var unit = ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1;
    if (ev.ctrlKey || ev.metaKey) {
      var v = viewportSize();
      S.view = zoomAt(S.view, Math.exp(-ev.deltaY * unit * 0.0015), ev.clientX - v.left, ev.clientY - v.top);
    } else {
      var dx = ev.deltaX * unit;
      var dy = ev.deltaY * unit;
      if (ev.shiftKey && !dx) { dx = dy; dy = 0; }
      S.view.x -= dx;
      S.view.y -= dy;
    }
    applyView();
  }

  function onDblClick(ev) {
    var m = model();
    if (!m || !ev.target.closest) return;
    if (ev.target.closest('button, input, textarea, select')) return;
    var ne = ev.target.closest('.bc-node');
    if (ne) { startInlineEdit(ne.getAttribute('data-id')); return; }
    if (ev.target.closest('[data-edge-id]')) {
      var f = E.insp.querySelector('input');
      if (f) focusEl(f);
      return;
    }
    // Double-click on empty board: add a text card there.
    var p = clientToWorld(ev.clientX, ev.clientY);
    var n = addNode(m, 'text', { x: p.x - DEFAULT_SIZE.text[0] / 2, y: p.y - DEFAULT_SIZE.text[1] / 2 });
    S.sel = { kind: 'node', id: n.id };
    renderAll();
    status('Text card added.');
    startInlineEdit(n.id);
  }

  function onFocusIn(ev) {
    var t = ev.target;
    if (!t || !t.classList) return;
    var m = model();
    if (!m) return;
    if (t.classList.contains('bc-node')) {
      var id = t.getAttribute('data-id');
      if (!S.sel || S.sel.kind !== 'node' || S.sel.id !== id) select({ kind: 'node', id: id });
      if (!S.drag) { var n = findNode(m, id); if (n) ensureVisible(n); }
    } else if (t.getAttribute && t.getAttribute('data-edge-id')) {
      var eid = t.getAttribute('data-edge-id');
      if (!S.sel || S.sel.kind !== 'edge' || S.sel.id !== eid) select({ kind: 'edge', id: eid });
    }
  }

  /* ---------- keyboard ---------- */
  var FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function trapTab(ev) {
    var layer = E.modalLayer.lastElementChild;
    var container = layer ? layer.querySelector('.bc-modal') : E.main;
    var list = Array.prototype.filter.call(container.querySelectorAll(FOCUSABLE), function (el) {
      return !el.closest('[hidden]') && el.getClientRects().length > 0;
    });
    if (!list.length) { ev.preventDefault(); return; }
    var first = list[0];
    var last = list[list.length - 1];
    var a = doc.activeElement;
    if (!container.contains(a)) { ev.preventDefault(); focusEl(first); }
    else if (ev.shiftKey && a === first) { ev.preventDefault(); focusEl(last); }
    else if (!ev.shiftKey && a === last) { ev.preventDefault(); focusEl(first); }
  }

  function onGlobalKey(ev) {
    if (!S.open) return;
    var k = (ev.key || '').toLowerCase();
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && k === 's') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (S.modalDepth === 0) doSave();
    }
  }

  function onKey(ev) {
    if (ev.key === 'Tab') { trapTab(ev); ev.stopPropagation(); return; }
    if (S.modalDepth > 0) { ev.stopPropagation(); return; }
    var t = ev.target;
    var typing = t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]');
    var mod = ev.ctrlKey || ev.metaKey;
    var m = model();
    ev.stopPropagation(); // keep canvas keys away from the main app shortcuts

    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (S.drag) { endDrag(null, true); return; }
      if (S.connectFrom) { cancelConnect(); return; }
      if (typing && E.insp.contains(t)) {
        if (S.sel && S.sel.kind === 'node' && nodeEl(S.sel.id)) focusEl(nodeEl(S.sel.id));
        else focusEl(E.viewport);
        return;
      }
      close();
      return;
    }
    if (typing || !m || mod) return;

    var nodeE = t && t.classList && t.classList.contains('bc-node') ? t : null;
    var n = nodeE ? findNode(m, nodeE.getAttribute('data-id')) : null;
    var edgeId = t && t.getAttribute ? t.getAttribute('data-edge-id') : null;
    var key = ev.key;
    var handled = true;

    if (key === '+' || key === '=') zoomBy(1.2);
    else if (key === '-' || key === '_') zoomBy(1 / 1.2);
    else if (key === '0') fit();
    else if ((key === 'Delete' || key === 'Backspace') && (n || edgeId)) deleteSelection();
    else if (/^Arrow/.test(key) && n) {
      var step = ev.shiftKey ? 50 : 10;
      var dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
      var dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
      if (ev.altKey) {
        n.width = Math.max(MIN_W, n.width + dx);
        n.height = Math.max(MIN_H, n.height + dy);
      } else {
        var items = [n].concat(n.type === 'group' ? nodesInside(m, n) : []);
        items.forEach(function (c) {
          c.x += dx; c.y += dy;
          var ce = nodeEl(c.id);
          if (ce) positionNode(ce, c);
        });
      }
      positionNode(nodeE, n);
      renderEdges(); markSelection(); renderInspector(); markChanged();
      ensureVisible(n);
    } else if (/^Arrow/.test(key) && t === E.viewport) {
      var ps = ev.shiftKey ? 200 : 40;
      if (key === 'ArrowLeft') S.view.x += ps;
      if (key === 'ArrowRight') S.view.x -= ps;
      if (key === 'ArrowUp') S.view.y += ps;
      if (key === 'ArrowDown') S.view.y -= ps;
      applyView();
    } else if ((key === 'Enter' || key === ' ') && n) {
      if (S.connectFrom) {
        if (S.connectFrom !== n.id) completeConnect(n.id); else cancelConnect();
      } else startInlineEdit(n.id);
    } else if ((key === 'Enter' || key === ' ') && edgeId) {
      var f = E.insp.querySelector('input');
      if (f) focusEl(f);
    } else if ((key === 'c' || key === 'C') && !ev.altKey) {
      if (S.connectFrom) cancelConnect(); else startConnect();
    } else handled = false;
    if (handled) ev.preventDefault();
  }

  /* ---------- modals ---------- */
  var modalSeq = 0;
  function modal(title, buildFn, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var prev = doc.activeElement;
      var id = 'bc-modal-' + (++modalSeq);
      var box = h('div', { class: 'bc-modal' + (opts.wide ? ' bc-wide' : ''), role: opts.alert ? 'alertdialog' : 'dialog', 'aria-modal': 'true', 'aria-labelledby': id });
      box.appendChild(h('h3', { id: id, text: title }));
      var back = h('div', { class: 'bc-modal-back' }, [box]);
      var done = false;
      var finish = function (value) {
        if (done) return;
        done = true;
        if (back.parentNode) back.parentNode.removeChild(back);
        S.modalDepth = Math.max(0, S.modalDepth - 1);
        if (!S.modalDepth) E.main.removeAttribute('inert');
        if (S.open) {
          if (prev && prev.isConnected && E.root.contains(prev)) focusEl(prev); else focusEl(E.viewport);
        }
        resolve(value);
      };
      buildFn(box, finish);
      back.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(opts.escapeValue === undefined ? null : opts.escapeValue); }
        else if (ev.key === 'Tab') return; // handled by the root trap
        else ev.stopPropagation();
      });
      back.addEventListener('pointerdown', function (ev) { if (ev.target === back) ev.preventDefault(); });
      E.modalLayer.appendChild(back);
      S.modalDepth++;
      E.main.setAttribute('inert', '');
      focusEl(box.querySelector('[data-autofocus]') || box.querySelector(FOCUSABLE));
    });
  }

  function confirmUnsaved() {
    var name = S.session.path || 'this canvas';
    return modal('Unsaved changes', function (box, done) {
      box.appendChild(h('p', { text: 'Save changes to ' + name + ' before continuing? Unsaved changes will be lost if you discard them.' }));
      box.appendChild(h('div', { class: 'bc-row bc-end' }, [
        button('Save', { class: 'bc-btn bc-primary', 'data-autofocus': 'true' }, function () { done('save'); }),
        button('Discard changes', { class: 'bc-btn bc-danger' }, function () { done('discard'); }),
        button('Cancel', {}, function () { done('cancel'); })
      ]));
    }, { alert: true, escapeValue: 'cancel' });
  }

  function refreshListing() {
    return unwrap(hostCall('list', {})).then(function (res) {
      var notes = isObj(res) && Array.isArray(res.notes) ? res.notes.filter(function (n) { return isObj(n) && typeof n.path === 'string'; }) : [];
      var files = isObj(res) && Array.isArray(res.files) ? res.files.filter(function (f) { return isObj(f) && typeof f.path === 'string'; }) : [];
      S.listing = { notes: notes, files: files, loaded: true };
      S.titles = Object.create(null);
      notes.forEach(function (n) { S.titles[n.path] = typeof n.title === 'string' && n.title ? n.title : baseName(n.path).replace(/\.md$/i, ''); });
      if (E.datalist) {
        clear(E.datalist);
        notes.concat(files).forEach(function (f) { E.datalist.appendChild(h('option', { value: f.path })); });
      }
      return S.listing;
    }, function (e) {
      alertMsg('Could not list vault files: ' + errText(e));
      return S.listing;
    });
  }

  function canvasFiles() {
    var seen = Object.create(null);
    var out = [];
    S.listing.files.concat(S.listing.notes).forEach(function (f) {
      var p = toCanvasPath(f.path);
      if (p && !seen[p]) { seen[p] = true; out.push(p); }
    });
    return out.sort(function (a, b) { return a.localeCompare(b); });
  }

  function filterableList(box, items, onPick, emptyText) {
    // items: [{ value, label, detail }]
    var search = h('input', { type: 'search', placeholder: 'Filter…', 'aria-label': 'Filter list', autocomplete: 'off', 'data-autofocus': 'true' });
    var list = h('div', { class: 'bc-pick-list', role: 'list' });
    var draw = function () {
      clear(list);
      var q = search.value.trim().toLowerCase();
      var shown = items.filter(function (it) { return !q || (it.label + ' ' + it.value).toLowerCase().indexOf(q) >= 0; });
      if (!shown.length) list.appendChild(h('p', { class: 'bc-muted', text: items.length ? 'No matches.' : emptyText }));
      shown.slice(0, 300).forEach(function (it) {
        var b = h('button', { type: 'button', class: 'bc-pick' }, [
          h('span', { class: 'bc-pick-label', text: it.label }),
          it.detail ? h('span', { class: 'bc-pick-detail', text: it.detail }) : null
        ]);
        b.addEventListener('click', function () { onPick(it.value); });
        list.appendChild(h('div', { role: 'listitem' }, [b]));
      });
    };
    search.addEventListener('input', draw);
    search.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); focusEl(list.querySelector('button')); }
    });
    list.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      var bs = Array.prototype.slice.call(list.querySelectorAll('button'));
      var i = bs.indexOf(doc.activeElement);
      if (i < 0) return;
      ev.preventDefault();
      if (ev.key === 'ArrowUp' && i === 0) focusEl(search);
      else focusEl(bs[Math.max(0, Math.min(bs.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))]);
    });
    box.appendChild(search);
    box.appendChild(list);
    draw();
    return search;
  }

  function pickPath(kind) {
    return refreshListing().then(function () {
      var items = kind === 'note'
        ? S.listing.notes.map(function (n) { return { value: n.path, label: S.titles[n.path], detail: n.path }; })
        : S.listing.files.filter(function (f) { return !toCanvasPath(f.path); }).map(function (f) {
          return { value: f.path, label: f.path, detail: typeof f.size === 'number' ? formatSize(f.size) : '' };
        });
      items.sort(function (a, b) { return a.label.localeCompare(b.label); });
      return modal(kind === 'note' ? 'Add note card' : 'Add file card', function (box, done) {
        filterableList(box, items, function (v) { done(v); }, kind === 'note' ? 'No notes in this vault.' : 'No files in this vault.');
        var manual = h('input', { type: 'text', list: 'bc-paths', placeholder: kind === 'note' ? 'Folder/Note.md' : 'Folder/file.pdf', spellcheck: 'false' });
        var err = h('p', { class: 'bc-error', role: 'alert' });
        var add = function () {
          var p = normalizePath(manual.value);
          if (!p) { err.textContent = 'Enter a vault-relative path without ".." or drive letters.'; return; }
          done(p);
        };
        manual.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); add(); } });
        box.appendChild(field('Or type a path', manual));
        box.appendChild(err);
        box.appendChild(h('div', { class: 'bc-row bc-end' }, [
          button('Add path', { class: 'bc-btn bc-primary' }, add),
          button('Cancel', {}, function () { done(null); })
        ]));
      }, { wide: true });
    });
  }

  function formatSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function uniqueCanvasName() {
    var taken = Object.create(null);
    canvasFiles().forEach(function (p) { taken[p.toLowerCase()] = true; });
    var name = 'Untitled.canvas';
    for (var i = 1; taken[name.toLowerCase()]; i++) name = 'Untitled ' + i + '.canvas';
    return name;
  }

  function askNewPath() {
    return refreshListing().then(function () {
      return modal('New canvas', function (box, done) {
        var inp = h('input', { type: 'text', spellcheck: 'false', 'data-autofocus': 'true' });
        inp.value = uniqueCanvasName();
        var err = h('p', { class: 'bc-error', role: 'alert' });
        var go = function () {
          var p = toCanvasPath(inp.value, true);
          if (!p) { err.textContent = 'Enter a vault-relative name, e.g. Boards/Ideas.canvas.'; return; }
          if (canvasFiles().some(function (c) { return c.toLowerCase() === p.toLowerCase(); })) {
            err.textContent = p + ' already exists. Open it instead or choose another name.';
            return;
          }
          done(p);
        };
        inp.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
        box.appendChild(field('File name', inp, 'Saved inside the vault; ".canvas" is added if missing.'));
        box.appendChild(err);
        box.appendChild(h('div', { class: 'bc-row bc-end' }, [
          button('Create', { class: 'bc-btn bc-primary' }, go),
          button('Cancel', {}, function () { done(null); })
        ]));
        setTimeout(function () { inp.select(); }, 0);
      });
    });
  }

  /* ---------- document actions ---------- */
  function guard() {
    if (S.guardPromise) return S.guardPromise;
    if (!S.session.isDirty()) return Promise.resolve(true);
    S.guardPromise = confirmUnsaved().then(function (choice) {
      if (choice === 'save') return doSave();
      return choice === 'discard';
    }).then(function (ok) { S.guardPromise = null; return ok; }, function () { S.guardPromise = null; return false; });
    return S.guardPromise;
  }

  function waitForSave() {
    return S.session.saving ? S.session.saving.then(function () {}, function () {}) : Promise.resolve();
  }

  function doSave() {
    if (!model()) return Promise.resolve(true);
    var pending = !!S.session.saving;
    var p = S.session.save();
    if (pending) return p.then(function () { return !S.session.isDirty(); }, function () { return false; });
    updateChrome();
    status('Saving ' + S.session.path + '…');
    return p.then(function () {
      updateChrome();
      if (S.session.isDirty()) { status('Saved. Newer edits are not saved yet.'); return false; }
      status('Saved ' + S.session.path + '.');
      return true;
    }, function (e) {
      updateChrome();
      alertMsg('Save failed: ' + errText(e) + ' Your changes are still here.');
      return false;
    });
  }

  function resetBoard() {
    S.sel = null;
    S.connectFrom = null;
    S.drag = null;
    S.addCount = 0;
  }

  function loadPath(path) {
    return waitForSave().then(function () { return guard(); }).then(function (ok) {
      if (!ok) return false;
      status('Opening ' + path + '…');
      return S.session.open(path).then(function (m) {
        resetBoard();
        renderAll();
        fit();
        focusEl(E.viewport);
        var hidden = m.nodes.filter(function (n) { return !isRenderable(n); }).length;
        status('Opened ' + S.session.path + ' — ' + plural(m.nodes.length, 'card') + ', ' + plural(m.edges.length, 'connection') +
          (hidden ? ' (' + hidden + ' kept but not drawn)' : '') + '.');
        return true;
      }, function (e) {
        alertMsg('Could not open ' + path + ': ' + errText(e));
        renderAll();
        return false;
      });
    });
  }

  function doNew() {
    return waitForSave().then(function () { return guard(); }).then(function (ok) {
      if (!ok) return false;
      return askNewPath().then(function (p) {
        if (!p) return false;
        S.session.create(p);
        resetBoard();
        var v = viewportSize();
        S.view = { x: Math.round(v.w / 2), y: Math.round(v.h / 2), scale: 1 };
        renderAll();
        focusEl(E.viewport);
        status('New canvas ' + p + '. Add cards, then Save to create the file.');
        return true;
      });
    });
  }

  function doChoose() {
    return refreshListing().then(function () {
      var files = canvasFiles();
      return modal('Open canvas', function (box, done) {
        filterableList(box, files.map(function (p) { return { value: p, label: baseName(p), detail: p }; }),
          function (v) { done({ action: 'open', path: v }); }, 'No .canvas files yet in this vault.');
        box.appendChild(h('div', { class: 'bc-row bc-end' }, [
          button('New canvas…', { class: 'bc-btn bc-primary' }, function () { done({ action: 'new' }); }),
          button('Cancel', {}, function () { done(null); })
        ]));
      }, { wide: true });
    }).then(function (choice) {
      if (!choice) return false;
      if (choice.action === 'new') return doNew();
      return loadPath(choice.path);
    });
  }

  function hide() {
    S.open = false;
    E.root.hidden = true;
    clear(E.modalLayer);
    S.modalDepth = 0;
    E.main.removeAttribute('inert');
    S.session.reset();
    resetBoard();
    renderAll();
    var lf = S.lastFocus;
    S.lastFocus = null;
    if (lf && lf.isConnected && typeof lf.focus === 'function') focusEl(lf);
  }

  function close() {
    if (!S.open) return Promise.resolve(true);
    if (S.drag) endDrag(null, true);
    return waitForSave().then(function () { return guard(); }).then(function (ok) {
      if (ok && S.open) hide();
      return !!ok;
    });
  }

  function openNote(path) {
    var p = normalizePath(path);
    if (!p) { alertMsg('Invalid note path.'); return Promise.resolve(false); }
    return waitForSave().then(function () { return guard(); }).then(function (ok) {
      if (!ok) return false;
      hide();
      if (typeof global.brainOpenNote === 'function') {
        try { global.brainOpenNote(p); } catch (e) { /* host handles its own errors */ }
      }
      return true;
    });
  }

  function open(path) {
    build();
    if (!S.open) {
      S.lastFocus = doc.activeElement;
      S.open = true;
      E.root.hidden = false;
      renderAll();
      focusEl(E.viewport);
    }
    if (typeof path === 'string' && path) {
      var p = toCanvasPath(path);
      if (!p) { alertMsg('Not a vault-relative .canvas path: ' + path); return Promise.resolve(false); }
      if (model() && S.session.path === p) return Promise.resolve(true);
      return refreshListing().then(function () { return loadPath(p); });
    }
    if (!model()) {
      return doChoose().then(function () { return true; });
    }
    refreshListing().then(function () { if (model()) renderAll(); });
    return Promise.resolve(true);
  }

  function beforeClose() {
    if (!S.open) return Promise.resolve(true);
    return close().then(null, function () { return !S.session.isDirty(); });
  }

  global.BrainCanvas = {
    open: open,
    close: close,
    beforeClose: beforeClose,
    save: function () { return doSave(); },
    isOpen: function () { return S.open; },
    isDirty: function () { return S.session.isDirty(); },
    core: Core
  };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
