// Historical spellings are accepted as inputs only. Keep arguments verbatim.
const aliases = new Map(Object.entries({
  novo:'new', 'novo-chat':'new', retomar:'resume', historico:'history',
  modelo:'model', provider:'model', modelos:'models', conectar:'connect',
  buscar:'search', tarefas:'tasks', sessoes:'tasks', 'nova-tarefa':'new-task',
  nova:'new-task', ajuda:'help', sair:'exit', voltar:'back'
}))
export function canonical(name) {
  const key = name.replace(/^\//,'').normalize('NFD').replace(/\p{M}/gu,'')
  return '/' + (aliases.get(key) ?? key)
}

export function commandWords(text) {
  const words = []
  let word = ''
  let quote = null
  let started = false

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (character === '\\' && quote !== "'") {
      const next = text[index + 1]
      if (next === undefined) throw Error('Complete the escape sequence after the backslash.')
      if (!quote || ['"', '\\', '$', '`'].includes(next)) {
        word += next
        index += 1
      } else {
        word += character
      }
      started = true
    } else if (quote) {
      if (character === quote) quote = null
      else word += character
    } else if (character === "'" || character === '"') {
      quote = character
      started = true
    } else if (/\s/u.test(character)) {
      if (started) words.push(word)
      word = ''
      started = false
    } else {
      word += character
      started = true
    }
  }

  if (quote) throw Error('Close the quotation marks before submitting the command.')
  if (started) words.push(word)
  return words
}
