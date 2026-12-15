#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { approve, createSession, deny, planSession, recover, redirectSession, runTest, undo, viewSession } from '../src/core.mjs'
import { createDemo } from '../src/demo.mjs'
import { directoryIdentity, gitRoot, present } from '../src/files.mjs'
import { inspect } from '../src/inspect.mjs'
import { reviseSession } from '../src/revision.mjs'
import { checkLocation, Store } from '../src/store.mjs'

const help = `Fenix_Win11 — review, apply and test a local repository change

  issuework walkthrough [--ollama <installed-local-model>]
  issuework tour [--ollama <installed-local-model> --checks <review.json>]
  issuework revision-demo [--ollama <installed-local-model>]
  issuework demo <new-directory>
  issuework inspect <repo> --issue "description"
  issuework inspect <repo> --file <path> [--file <path> ...]
  issuework evidence <repo> --query <text> [--file <path> ...]
  issuework semver-diff <from> <to> [--semver-root <package-directory>]
  issuework new <repo> --issue "description"|--issue-stdin --file <path> [--file <path> ...]
                [--provider fixture|ollama|llamacpp|deepseek|grok] [--model <model>] [--defer-plan] [--json]
  issuework list [--repo <root>] [--phase <phase>] [--query <text>] [--limit <count>] [--json]
  issuework resume <session> [--json]
  issuework resume --last [--repo <root>] [--json]
  issuework redirect <session> --issue-stdin [--json]
  issuework trace <session> [--json]
  issuework plan <session>
  issuework approve <session> <receipt>
  issuework check <session> <test-file> [--allow-test] [--revise-lesson --share-failure] [--json]
  issuework revise <session> <test-file> [--allow-test] [--share-failure] [--max-rounds 1..3]
                  [--max-model-calls <positive-integer>] [--protect <selected-path> ...] [--use-selected-tests]
  issuework deny <session>
  issuework test <session> <test-file> [--allow-test]
  issuework undo <session> <receipt>
  issuework recover <session>
  issuework fenix                                     (interactive terminal + AI Brain)
  issuework desktop                                   (FenixCLI for Windows)
  issuework app                                       (terminal conversation workspace)
  issuework chat --help                               (conversations and history)
  issuework skills --help                             (install, inspect and configure skills)
  issuework plugins --help                            (manage MCP plugins)
  issuework vault search <text> [--vault <folder>]     (FenixCLI, read-only)
  issuework cite <session> --query <text> | --path <note> --line <n>
  issuework citations <session> [--verify] · history <session> · open <session>
  issuework permissions [list|allow|ask|deny|revoke <action>] [--repo <root>]
  issuework projects · issuework doctor                  (run 'issuework doctor --help')
  issuework lessons --help
  issuework automation --help
  issuework review --help
  issuework sources --help · issuework github --help · issuework mcp --help
  issuework --help
  issuework --version

The fixture provider handles the shipping demo offline. Ollama uses a local model.
DeepSeek sends the selected task context to api.deepseek.com and defaults to deepseek-v4-pro.
llamacpp uses a local llama.cpp server at 127.0.0.1:8080.
Grok uses the official xAI API only after ISSUEWORK_GROK=1 and XAI_API_KEY are set for that run.
File paths are relative to the repository root. For test, include the test file in your selection.
For check, you can also name an independent test kept out of model input.
Running test code requires --allow-test. Omit it to preview the test command.
The first authorized revise sets a default of 6 model calls for the entire lineage. Set --max-model-calls on that command to choose another ceiling.
Later revisions inherit the ceiling. You can lower it to the amount already used or higher. Each chat reserves a call before HTTP, including retries after a lost response.
For older histories, Issuework counts previously recorded inference. If it already exceeds 6, the default leaves zero calls available.`

const commands = {
  walkthrough: 0, tour: 0, 'revision-demo': 0, demo: 1, inspect: 1, new: 1, list: 0, resume: 1, plan: 1, approve: 2, deny: 1, test: 2,
  check: 2, revise: 2, undo: 2, recover: 1, trace: 1, redirect: 1, fenix: 0, '--help': 0, '--version': 0
}

const inspectOptions = { issue: { type: 'string' }, file: { type: 'string', multiple: true } }
const jsonOption = { json: { type: 'boolean' } }
const issueInput = { 'issue-stdin': { type: 'boolean' }, ...jsonOption }
const newOptions = {
  ...inspectOptions, ...issueInput,
  provider: { type: 'string' }, model: { type: 'string' }, 'defer-plan': { type: 'boolean' }
}
const testOptions = { 'allow-test': { type: 'boolean' } }
const checkOptions = {...testOptions, 'revise-lesson':{type:'boolean'}, 'share-failure':{type:'boolean'}, json:{type:'boolean'}}
const revisionOptions = { ...testOptions, 'share-failure': {type:'boolean'}, 'use-selected-tests': {type:'boolean'},
  'max-rounds': {type:'string'}, 'max-model-calls':{type:'string'}, protect:{type:'string',multiple:true} }
const demoOptions = { ollama: { type: 'string' } }
const repoOption = { repo: { type: 'string' } }
const listOptions = { ...repoOption, phase: { type: 'string' }, query: { type: 'string' },
  limit: { type: 'string' }, json: { type: 'boolean' } }
const resumeOptions = { ...repoOption, ...jsonOption, last: { type: 'boolean' } }
const commandOptions = { walkthrough: demoOptions, 'revision-demo': demoOptions, tour: {...demoOptions,checks:{type:'string'}}, inspect: inspectOptions, new: newOptions, redirect: issueInput, check:checkOptions, test:testOptions, revise:revisionOptions, trace:{json:{type:'boolean'}}, list:listOptions, resume:resumeOptions }

function parse(command, args) {
  if (!Object.hasOwn(commands, command)) throw Error('Unknown command. Run issuework --help.')
  const options = commandOptions[command] ?? {}
  const parsed = parseArgs({ args, options, allowPositionals: true, strict: true, tokens: true })
  const seen = new Set()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || options[token.name].multiple) continue
    if (seen.has(token.name)) throw Error('Duplicate option --' + token.name)
    seen.add(token.name)
  }
  const count = command === 'resume' && parsed.values.last ? 0 : commands[command]
  if (parsed.positionals.length !== count || parsed.positionals.some(arg => !arg.trim())) {
    throw Error('Wrong arguments for ' + command + '. Run issuework --help.')
  }
  if (parsed.values.repo !== undefined && !parsed.values.repo.trim()) throw Error('Supply a repository path for --repo')
  if (command === 'resume' && parsed.values.repo !== undefined && !parsed.values.last) {
    throw Error('--repo requires resume --last')
  }
  return parsed
}

function historyRepo(repo) {
  const absolute = path.resolve(repo)
  try { return fs.realpathSync.native(absolute) }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return absolute
  }
}

function listFilters({repo, phase, query, limit}) {
  if (phase !== undefined && !['planning', 'proposed', 'applying', 'applied', 'denied', 'reverting', 'reverted'].includes(phase)) {
    throw Error('Unknown session phase ' + phase)
  }
  if (query !== undefined && !query.trim()) throw Error('Supply nonempty text for --query')
  const count = limit === undefined ? undefined : Number(limit)
  if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(count))) {
    throw Error('Use a positive integer for --limit')
  }
  return {repo: repo === undefined ? undefined : historyRepo(repo), phase, query, limit: count}
}

function sessionInput(repo, values) {
  if (!values.issue?.trim() || !values.file?.length || values.file.some(name => !name.trim())) {
    throw Error('Provide --issue and at least one --file')
  }
  const provider = values.provider ?? 'fixture'
  if (!['fixture', 'ollama','deepseek','llamacpp','grok'].includes(provider)) throw Error('Choose --provider fixture, ollama, llamacpp, deepseek or grok')
  if (provider === 'ollama' && !values.model?.trim()) throw Error('Select an installed local model with --model')
  if (provider === 'fixture' && values.model !== undefined) throw Error('--model applies to the Ollama or DeepSeek provider')
  const root = gitRoot(repo)
  checkLocation(root)
  return { repo: root, issue: values.issue, paths: values.file, provider, model: values.model }
}

async function readIssue() {
  if (process.stdin.isTTY) throw Error('Pipe an issue to --issue-stdin.')
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 32000) throw Error('Issue input exceeds 32,000 UTF-8 bytes.')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

function showSession(store, id, json) {
  if (!json) return console.log(viewSession(store, id))
  const s = store.get(id)
  const { phase, repo, issue, provider, model, plan, patches, receipt, redirectedFrom } = s
  const files = s.files.map(({ path }) => ({ path }))
  console.log(JSON.stringify({ id: s.id, phase, repo, issue, provider, model, files,
    plan: plan ?? [], patches: patches ?? [], receipt: receipt ?? null, redirectedFrom: redirectedFrom ?? null }))
}

function demoWalkthrough(root) {
  const dir = process.platform === 'win32' ? "'" + root.replaceAll("'", "''") + "'" : "'" + root.replaceAll("'", "'\\''") + "'"
  return `Created a disposable repository at ${root}

1. Find files for the issue and inspect the relevant lines.
   issuework inspect ${dir} --issue "Free shipping threshold and policy"
   issuework inspect ${dir} --file shipping.mjs --file policy.txt
2. Create a session and review its plan and diff. Copy the session ID and receipt.
   issuework new ${dir} --issue "Free shipping should include the 50 threshold" --file shipping.mjs --file policy.txt --file shipping.test.mjs
   issuework resume <session>
3. Apply the reviewed change, or decline it with issuework deny <session>.
   issuework approve <session> <receipt>
4. Preview the test command. Add --allow-test to execute it.
   issuework test <session> shipping.test.mjs
   issuework test <session> shipping.test.mjs --allow-test
5. Review the result. To revert, use the receipt shown by resume.
   issuework resume <session>
   issuework undo <session> <receipt>`
}

async function main(argv, context = {}) {
  const [command = '--help', ...args] = argv
  if (command === 'app') {
    if (args.length) throw Error('Use issuework app to open FenixCLI.')
    const { terminalApp } = await import('../src/terminal-app.mjs')
    return await terminalApp(main)
  }
  if (command === 'desktop') {
    if (args.length) throw Error('Use issuework desktop to open FenixCLI for Windows.')
    return (await import('../src/desktop-chat.mjs')).desktopChat()
  }
  if (command === 'chat') {
    const { chatCommand } = await import('../src/chat-cli.mjs')
    return await chatCommand(args, context)
  }
  if (command === 'skills') {
    const { skillsCommand } = await import('../src/skills-cli.mjs')
    return await skillsCommand(args)
  }
  if (command === 'plugins') {
    const { pluginsCommand } = await import('../src/plugin-config.mjs')
    return pluginsCommand(args)
  }
  if (['sources', 'github', 'mcp'].includes(command)) {
    const { integrationCommand } = await import('../src/integrations-cli.mjs')
    return await integrationCommand(command, args)
  }
  if (command === 'review') {
    const { reviewCommand } = await import('../src/review-cli.mjs')
    return await reviewCommand(args)
  }
  if (command === 'semver-diff') {
    const {values,positionals} = parseArgs({args,allowPositionals:true,options:{'semver-root':{type:'string'}}})
    if (positionals.length !== 2) throw Error('Use semver-diff <from> <to> [--semver-root <package-directory>]')
    const {classifySemverChange,semverParser} = await import('../src/semver-lesson.mjs')
    return console.log(String(classifySemverChange(...positionals,semverParser(values['semver-root']))))
  }
  if (['vault','cite','citations','history','permissions','open','doctor','projects'].includes(command)) {
    const { fenixCommand } = await import('../src/fenix-cli.mjs')
    return await fenixCommand(command, args)
  }
  if (command === 'evidence') {
    const { evidenceCommand } = await import('../src/evidence.mjs')
    return console.log(evidenceCommand(args))
  }
  if (command === 'lessons' || command === 'automation') {
    // Resolve any user-supplied repository before opening local storage.
    if (command === 'lessons' && args[1] && !args[1].startsWith('--')) checkLocation(gitRoot(args[1]))
    const handler = command === 'lessons' ? (await import('../src/learning.mjs')).lessonCommand : (await import('../src/automation.mjs')).automationCommand
    const store = new Store()
    try {
      const output = await handler(store,args)
      if (output) console.log(output)
    } finally { store.close() }
    return
  }
  const { values, positionals: [first, second] } = parse(command, args)
  if (command === 'fenix') {
    const { interactiveFenix } = await import('../src/fenix-interactive.mjs')
    return await interactiveFenix(main)
  }
  if (command === '--help') return console.log(help)
  if (command === '--version') {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return console.log(manifest.version)
  }
  if (command === 'demo') return console.log(present(demoWalkthrough(createDemo(first))))
  if (['walkthrough','tour','revision-demo'].includes(command)) {
    const script = fileURLToPath(new URL('../scripts/' + command + '.mjs', import.meta.url))
    const args = values.ollama === undefined ? [] : ['--ollama', values.ollama]
    if (values.checks) args.push('--checks',values.checks)
    const run = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', windowsHide: true })
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
    return
  }
  if (command === 'inspect') return console.log(inspect(first, values))

  if (values['issue-stdin'] && values.issue !== undefined) throw Error('Use either --issue or --issue-stdin.')
  if (command === 'redirect' && !values['issue-stdin']) throw Error('Use redirect <session> --issue-stdin.')
  if (values['issue-stdin']) values.issue = await readIssue()
  const input = command === 'new' ? sessionInput(first, values) : undefined
  const filters = command === 'list' ? listFilters(values) : undefined
  const latestRepo = command === 'resume' && values.last ? gitRoot(values.repo ?? '.') : undefined
  const sessionView = command === 'list' || command === 'resume'
  const store = new Store({
    readOnly: sessionView || command === 'trace',
    allowEmpty: sessionView,
    recoverJournal: sessionView
  })
  try {
    if (command === 'trace') {
      const {traceRevision, formatTrace} = await import('../src/trace.mjs')
      const trace = traceRevision(store,first)
      return console.log(values.json ? JSON.stringify(trace,null,2) : present(formatTrace(trace)))
    }
    if (command === 'list') {
      const list = store.list(filters)
      if (values.json) return console.log(JSON.stringify(list, null, 2))
      if (!list.length) console.log('No sessions')
      for (const entry of list) {
        console.log(present([entry.id, entry.phase, JSON.stringify(entry.repo), JSON.stringify(entry.issue)].join('  ')))
      }
      return
    }
    if (latestRepo !== undefined) {
      const [latest] = store.list({repo: latestRepo, directoryId: directoryIdentity(latestRepo), limit: 1})
      if (!latest) throw Error('No sessions for repository ' + latestRepo)
      return showSession(store, latest.id, values.json)
    }
    let id = first
    switch (command) {
      case 'new':
        id = createSession(store, input).id
        if (values['defer-plan']) return showSession(store, id, values.json)
        if (!values.json) showSession(store, id, false)
        await planSession(store, id)
        break
      case 'redirect':
        id = redirectSession(store, id, values.issue).id
        break
      case 'revise': {
        const result = await reviseSession(store, id, second, {allowTest:values['allow-test'], shareFailure:values['share-failure'],
          useSelectedTests:values['use-selected-tests'],maxRounds:values['max-rounds'],maxModelCalls:values['max-model-calls'],protect:values.protect})
        console.log('Revision status ' + result.status + '\nRevision rounds ' + result.rounds)
        if (result.modelCalls) {
          const {used,limit,remaining,legacyRecordedCalls} = result.modelCalls
          const prefix = result.status === 'preview' ? 'Model-call preview ' : 'Lineage model calls '
          console.log(prefix+used+(limit === null ? ' (unlimited)' : ' / '+limit+' | remaining '+remaining)+
            (legacyRecordedCalls ? ' | includes '+legacyRecordedCalls+' recorded by earlier versions' : '')+' | reservations before HTTP')
        }
        if (result.output) console.log(present(result.output))
        console.log(viewSession(store,result.id))
        if (['exhausted','budget-exhausted','inconclusive'].includes(result.status)) process.exitCode = 1
        return
      }
      case 'plan': await planSession(store, id); break
      case 'approve': approve(store, id, second); break
      case 'deny': deny(store, id); break
      case 'undo': undo(store, id, second); break
      case 'recover': recover(store, id); break
      case 'check': {
        const {checkWithLesson,formatCheck}=await import('../src/check-lesson.mjs')
        const result=await checkWithLesson(store,id,second,values)
        console.log(values.json ? JSON.stringify(result,null,2) : present(formatCheck(result)))
        process.exitCode=result.status
        return
      }
      case 'test': {
        const result = await runTest(store, id, second, values['allow-test'] === true)
        console.log(present(result.output))
        process.exitCode = result.status
        return
      }
    }
    showSession(store, id, values.json)
  } finally {
    store.close()
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error('issuework: ' + present(error.message ?? error))
  process.exitCode = 1
}
