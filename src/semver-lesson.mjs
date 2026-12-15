import {createRequire} from 'node:module'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export const semverLesson = Object.freeze({
  version: 11,
  guidance: 'Fix only the faulty source condition. Use the existing semver compare result for equality, including huge numeric IDs. Check prerelease.length for presence ([0] is present, [] is empty). To classify, return null on equality, then order by precedence. From prerelease to stable, return major if lower minor and patch are zero, including 0.0.0. Otherwise, if cores match in that transition, return minor for patch zero or patch for nonzero. For other cases use the first differing major/minor/patch, prefixed with pre if higher is a prerelease. Unequal prereleases of the same core give prerelease.',
})

// Use the npm installation belonging to this Node binary. A caller comparing
// a particular project can provide its semver package directory explicitly.
export function semverParser(packageRoot) {
  const require = createRequire(import.meta.url)
  if (packageRoot) return require(path.resolve(packageRoot, 'functions', 'parse.js'))
  const bin = path.dirname(process.execPath)
  const search = [bin, path.resolve(bin, '../lib'), fileURLToPath(new URL('../', import.meta.url))]
  for (const dir of search) {
    let npm
    try { npm = require.resolve('npm/package.json', {paths: [dir]}) }
    catch (error) { if (error.code === 'MODULE_NOT_FOUND') continue; throw error }
    return createRequire(npm)('semver/functions/parse')
  }
  // The live USB ships the parser alongside Issuework so offline tests also run without npm.
  return require('../vendor/semver/functions/parse.js')
}

export function classifySemverChange(first, second, parse) {
  const left = parse(first, null, true)
  const right = parse(second, null, true)
  const comparison = left.compare(right)
  if (comparison === 0) return null
  const [lower, higher] = comparison < 0 ? [left, right] : [right, left]
  const higherIsPrerelease = higher.prerelease.length > 0
  if (lower.prerelease.length > 0 && !higherIsPrerelease) {
    if (lower.minor === 0 && lower.patch === 0) return 'major'
    if (lower.compareMain(higher) === 0) return lower.patch === 0 ? 'minor' : 'patch'
  }
  for (const field of ['major', 'minor', 'patch']) {
    if (lower[field] !== higher[field]) return higherIsPrerelease ? 'pre' + field : field
  }
  return 'prerelease'
}
