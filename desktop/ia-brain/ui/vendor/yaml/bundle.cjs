// Rebuilds ui/vendor/yaml/yaml.js from the unmodified CommonJS build of the
// upstream `yaml` npm package (https://github.com/eemeli/yaml, ISC license).
// Usage: node ui/vendor/yaml/bundle.cjs <path-to>/node_modules/yaml
// Each upstream file is wrapped verbatim in a function; nothing is evaluated
// from strings at runtime (CSP-safe, no eval / new Function).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const pkgDir = path.resolve(process.argv[2] || '');
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
if (pkg.name !== 'yaml') throw new Error('Not the yaml package: ' + pkgDir);
const dist = path.join(pkgDir, 'dist');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js') && e.name !== 'cli.js') files.push(p);
  }
})(dist);
let out = '/*! yaml ' + pkg.version + ' | (c) Eemeli Aro | ISC License (see LICENSE in this folder)\n' +
  ' * Bundled for IA Brain V1 by ui/vendor/yaml/bundle.cjs from the unmodified dist/ build. */\n' +
  '(function (root) {\n"use strict";\n' +
  'var shims = { process: { env: {} }, buffer: { Buffer: undefined } };\n' +
  'var defs = Object.create(null), cache = Object.create(null);\n';
for (const f of files) {
  const id = path.relative(dist, f).split(path.sep).join('/');
  out += 'defs[' + JSON.stringify(id) + '] = function (module, exports, require) {\n' +
    fs.readFileSync(f, 'utf8').replace(/\/\/# sourceMappingURL=.*$/m, '') + '\n};\n';
}
out += [
  'function resolve(from, name) {',
  '  if (name[0] !== ".") return name;',
  '  var parts = from.split("/"); parts.pop();',
  '  name.split("/").forEach(function (s) { if (s === "..") parts.pop(); else if (s !== ".") parts.push(s); });',
  '  return parts.join("/");',
  '}',
  'function load(id) {',
  '  if (shims[id]) return shims[id];',
  '  if (cache[id]) return cache[id].exports;',
  '  if (!defs[id]) throw new Error("yaml bundle: missing module " + id);',
  '  var m = cache[id] = { exports: {} };',
  '  defs[id](m, m.exports, function (n) { return load(resolve(id, n)); });',
  '  return m.exports;',
  '}',
  'var api = load("index.js");',
  'api.version = ' + JSON.stringify(pkg.version) + ';',
  'if (typeof module === "object" && module && module.exports) module.exports = api;',
  'else root.BrainYAML = api;',
  '})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);',
  ''
].join('\n');
fs.writeFileSync(path.join(__dirname, 'yaml.js'), out);
console.log('Wrote yaml.js from yaml ' + pkg.version + ' (' + files.length + ' modules, ' + out.length + ' bytes)');
