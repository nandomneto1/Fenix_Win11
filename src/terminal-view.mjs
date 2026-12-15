import { present } from './files.mjs'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wide = /[\u1100-\u115f\u2329-\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u
const emoji = /\p{Emoji_Presentation}|\uFE0F/u
const combining = /^\p{M}+$/u
const palette = {
  amber: '38;5;215',
  teal: '38;5;79',
  emphasis: '1',
  quiet: '2'
}

function columns(value) {
  if (combining.test(value)) return 0
  return wide.test(value) || emoji.test(value) ? 2 : 1
}

function lineWrap(line, width) {
  const wrapped = []
  let remainder = line
  while (remainder) {
    let used = 0
    let cut = remainder.length
    let nextWord = 0
    for (const { segment, index } of graphemes.segment(remainder)) {
      used += columns(segment)
      if (used > width && index) {
        cut = nextWord || index
        break
      }
      if (segment === ' ' && index > 0) nextWord = index + 1
    }
    wrapped.push(remainder.slice(0, cut).trimEnd())
    remainder = remainder.slice(cut).trimStart()
  }
  return wrapped.length ? wrapped : ['']
}

const clean = value => present(value).replaceAll('\t', '    ')
const singleLine = value => clean(value).replace(/\s+/gu, ' ').trim()

export function terminalView(output = process.stdout, env = process.env) {
  const color = Boolean(output.isTTY) && !Object.hasOwn(env, 'NO_COLOR') && env.TERM !== 'dumb'
  const theme = (style, value) => color ? `\x1b[${palette[style]}m${value}\x1b[0m` : value
  const width = () => Math.max(8, Math.min(92, output.columns || 80))
  const write = value => { output.write(`${value}\n`) }

  function block(text, { indent = '', style } = {}) {
    for (const line of clean(text).split('\n')) {
      for (const part of lineWrap(line, width() - indent.length)) {
        write(part ? indent + (style ? theme(style, part) : part) : '')
      }
    }
  }

  return {
    header() {
      write('')
      write(theme('amber', '━━') + ' ' + theme('emphasis', 'FenixCLI'))
      block('Issuework', { indent: '   ', style: 'teal' })
      write('')
    },
    section(title) {
      write('')
      block(singleLine(title), { style: 'amber' })
    },
    note(text) {
      block(text, { indent: '  ' })
    },
    turn(role, text) {
      write('')
      block(singleLine(role), { style: role === 'You' ? 'amber' : 'teal' })
      block(text, { indent: '  ' })
    },
    prompt(label) {
      return theme('teal', `${singleLine(label)} › `)
    },
    status(parts) {
      block(parts.map(singleLine).filter(Boolean).join('  ·  '), { style: 'quiet' })
    }
  }
}
