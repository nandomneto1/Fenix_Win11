import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function brainExecutable() {
  const bundled = fileURLToPath(new URL('../desktop/ia-brain/IA Brain V1.exe', import.meta.url))
  const executable = process.env.IA_BRAIN_BIN || bundled
  if (!existsSync(executable)) throw Error('IA Brain executable is missing. Download the Windows bundle or set IA_BRAIN_BIN.')
  return executable
}
