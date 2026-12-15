import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const files = {
  'shipping.mjs': `export function freeShipping(subtotal) {
  return subtotal > 50
}

export function shippingLabel(eligible) {
  if (eligible) return 'Free shipping'
  return 'Standard shipping'
}
`,
  'policy.txt': 'Orders over $50 ship free.\n',
  'shipping.test.mjs': `import assert from 'node:assert/strict'
import test from 'node:test'
import { freeShipping } from './shipping.mjs'

test('free shipping starts at the threshold', () => {
  assert.equal(freeShipping(49.99), false)
  assert.equal(freeShipping(50), true)
  assert.equal(freeShipping(50.01), true)
})
`
}

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  const config = ['-c', 'user.name=Issuework Demo', '-c', 'user.email=demo@localhost.invalid',
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=NUL']
  const run = spawnSync('git', [...config, ...args], { cwd, env, encoding: 'utf8', windowsHide: true })
  if (run.error) throw run.error
  if (run.status !== 0) throw Error(run.stderr.trim() || 'Git could not initialize the demo')
}

export function createDemo(directory) {
  const root = path.resolve(directory)
  try {
    fs.mkdirSync(root, { mode: 0o700 })
  } catch (error) {
    if (error.code === 'EEXIST') throw Error('Demo needs a new directory. This path already exists: ' + root)
    throw error
  }
  git(root, ['init', '--quiet', '--template='])
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), text, { flag: 'wx' })
  }
  git(root, ['add', '--', ...Object.keys(files)])
  git(root, ['commit', '--quiet', '-m', 'Seed the shipping threshold demo'])
  return root
}
