# Vendored: `yaml` 2.9.0

- Upstream: https://github.com/eemeli/yaml (npm package `yaml`, author Eemeli Aro)
- License: ISC — full text in `LICENSE` (copied unchanged from the package).
- Source used: the locally installed, unmodified npm tarball
  `https://registry.npmjs.org/yaml/-/yaml-2.9.0.tgz`
  (integrity `sha512-2AvhNX3mb8zd6Zy7INTtSpl1F15HW6Wnqj0srWlkKLcpYl/gMIMJiyuGq2KeI2YFxUPjdlB+3Lc10seMLtL4cA==`
  as recorded in the installing package's npm-shrinkwrap.json).
- `yaml.js` wraps each file of the package's `dist/` CommonJS build verbatim in a
  function (see `bundle.cjs`). Only two Node built-ins are shimmed: `process`
  (`{ env: {} }`, disables the LOG_TOKENS/LOG_STREAM debug hooks) and `buffer`
  (`Buffer` undefined, so `!!binary` falls back to `atob`/`btoa`, which upstream supports).
- No eval / `new Function`; works under the app's `script-src 'self'` CSP.
- In the page it defines `window.BrainYAML`; under Node it is a CommonJS module.
- Loaded lazily by `ui/collections.js` the first time Collections opens.

Rebuild after upgrading: `node ui/vendor/yaml/bundle.cjs <path>/node_modules/yaml`
