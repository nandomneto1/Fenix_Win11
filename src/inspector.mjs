import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { statSync } from 'node:fs'
import path from 'node:path'

const run = promisify(execFile)

export async function inspectRepository(folder, file) {
  if (!path.isAbsolute(folder) || !statSync(folder).isDirectory()) throw Error('Choose a local Git folder.')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' })
  async function git(cwd, ...args) {
    const task = run('git', ['-c','core.fsmonitor=false','-c','core.hooksPath=NUL',...args],
      { cwd, env, windowsHide:true, timeout:6000, maxBuffer:4*1024*1024 })
    task.child.stdin.end()
    return (await task).stdout
  }
  const root = (await git(folder,'rev-parse','--show-toplevel')).trimEnd()
  const flags = ['--no-renames','--no-ext-diff','--no-textconv']
  const changes = (await git(root,'status','--porcelain=v1','-z','--no-renames','--ignore-submodules=dirty'))
    .split('\0').filter(Boolean).map(row => ({ status:row.slice(0,2), name:row.slice(3) }))
  if (file !== undefined) {
    if (!changes.some(item => item.name === file)) throw Error('Refresh the changes list.')
    const parts = []
    for (const [label, args] of [['Staged',['--cached']],['Working tree',[]]]) {
      const diff = await git(root,'diff',...flags,...args,'--',file)
      if (diff) parts.push(label + '\n' + diff)
    }
    return parts.join('\n') || 'No tracked patch. Untracked files are not included.'
  }
  const branch = (await git(root,'symbolic-ref','--short','HEAD').catch(() => git(root,'rev-parse','--short','HEAD'))).trim()
  if (changes.some(c => c.status !== '??')) {
    const stats = await git(root,'diff',...flags,'--numstat','-z','HEAD','--')
      .catch(() => git(root,'diff',...flags,'--numstat','-z','--cached','--'))
    const paths = new Map(changes.map(row => [row.name,row]))
    for (const line of stats.split('\0')) {
      const [added,removed,...rest] = line.split('\t')
      const row = paths.get(rest.join('\t'))
      if (row) row.stat = added === '-' ? 'Binary' : '+' + added + ' −' + removed
    }
  }
  return { root, branch, changes }
}
