import path from 'node:path'
import { existsSync, statSync, readFileSync, mkdirSync, mkdtempSync, cpSync, renameSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function brainExecutable() {
  const bundled = fileURLToPath(new URL('../desktop/ia-brain/IA Brain V1.exe', import.meta.url))
  const executable = process.env.IA_BRAIN_BIN || bundled
  if (!existsSync(executable)) throw Error('IA Brain executable is missing. Download the Windows bundle or set IA_BRAIN_BIN.')
  return executable
}

// Resolve the same portable notebook as IA Brain. Never edit the distribution seed.
export function desktopVault() {
  if (process.env.FENIX_VAULT) return process.env.FENIX_VAULT
  const base = fileURLToPath(new URL('../desktop/ia-brain/', import.meta.url))
  const settings = path.join(base,'userdata','settings.json')
  try {
    if (statSync(settings).size < 65536) {
      const {vault} = JSON.parse(readFileSync(settings,'utf8'))
      if (typeof vault === 'string' && path.isAbsolute(vault) && statSync(vault).isDirectory()) return vault
    }
  } catch { /* First launch or a notebook that is no longer available. */ }
  const library = path.join(base,'notebooks')
  const target = path.join(library,'First vault')
  if (!existsSync(target)) {
    mkdirSync(library,{recursive:true})
    const staging = mkdtempSync(path.join(library,'.starter-'))
    try {
      cpSync(path.join(base,'example-vault'), staging, {recursive:true})
      renameSync(staging,target)
    } catch (error) {
      rmSync(staging,{recursive:true,force:true})
      if (!existsSync(target)) throw error
    }
  }
  return target
}
