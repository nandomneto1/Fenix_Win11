import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'

export const defaultDeepseekModel='deepseek-v4-pro'
export const deepseekModelName=name=>['deepseek-v4-pro','deepseek-flash'].includes(name)
export const isDeepseekLessonModel=name=>typeof name==='string' && name.startsWith('deepseek://')
let windowsKey

function credential(){
  if(process.env.DEEPSEEK_API_KEY?.trim())return process.env.DEEPSEEK_API_KEY.trim()
  if(windowsKey)return windowsKey
  if(process.platform==='win32' && process.env.LOCALAPPDATA &&
     fs.existsSync(path.join(process.env.LOCALAPPDATA,'Issuework','deepseek-currentuser.dpapi'))){
    const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const cmd="$ErrorActionPreference='Stop'; $env:PSModulePath=$PSHOME+'/Modules'; $file=Join-Path $env:LOCALAPPDATA 'Issuework/deepseek-currentuser.dpapi'; $s=ConvertTo-SecureString -String ([IO.File]::ReadAllText($file)); [Console]::Write([Net.NetworkCredential]::new('',$s).Password)"
    try{
      windowsKey=execFileSync(shell,['-NoProfile','-NonInteractive','-Command',cmd],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:15000}).trim()
    }catch{throw Error('Cannot open the DeepSeek credential for this Windows user')}
    if(windowsKey)return windowsKey
  }
  if(process.platform==='linux'){
    // Linux: the login keyring (libsecret), stored with
    //   secret-tool store --label='Issuework DeepSeek' service issuework account deepseek
    try{
      windowsKey=execFileSync('secret-tool',['lookup','service','issuework','account','deepseek'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:15000}).trim()
    }catch{windowsKey=undefined}
    if(windowsKey)return windowsKey
  }
  throw Error('Set DEEPSEEK_API_KEY for this process, store it in the login keyring (secret-tool store --label="Issuework DeepSeek" service issuework account deepseek) or configure the Windows account credential')
}

// The historical seed labels identify trials locally. The public API does not
// document a sampler seed. Never add a seed or trial label to the model prompt.
export function deepseekRequest({model=defaultDeepseekModel,messages,maxTokens=4096,temperature=0,thinking=false}){
  if(!deepseekModelName(model))throw Error('Unsupported DeepSeek model')
  if(!Array.isArray(messages)||!messages.length||messages.some(m=>!['system','user','assistant'].includes(m.role)||typeof m.content!=='string'))
    throw Error('Expected DeepSeek text messages')
  if(!Number.isSafeInteger(maxTokens)||maxTokens<1||maxTokens>16384)throw Error('Invalid DeepSeek output limit')
  if(!Number.isFinite(temperature)||temperature<0||temperature>2)throw Error('Invalid DeepSeek temperature')
  if(![false,true,'high','low','max'].includes(thinking))throw Error('Invalid DeepSeek thinking mode')
  const sampling=thinking?{thinking:{type:'enabled'},reasoning_effort:thinking===true?'high':thinking}:
    {thinking:{type:'disabled'},temperature}
  return {model,messages:messages.map(({role,content})=>({role,content})),...sampling,max_tokens:maxTokens,
    response_format:{type:'json_object'},stream:false}
}

export async function deepseekChat(options){
  const body=deepseekRequest(options),wire=JSON.stringify(body)
  const requestSha256=createHash('sha256').update(wire).digest('hex')
  const key=credential()
  const start=performance.now()
  const response=await fetch('https://api.deepseek.com/chat/completions',{
    method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+key},
    body:wire,signal:AbortSignal.timeout(240000)
  })
  if(!response.ok){
    await response.body?.cancel()
    throw Object.assign(Error('DeepSeek returned HTTP '+response.status),{code:'deepseek-http',status:response.status,requestSha256})
  }
  const chunks=[]
  let size=0
  for await(const chunk of response.body){
    size+=chunk.length
    if(size>4*1024*1024)throw Error('DeepSeek response exceeded the size limit')
    chunks.push(chunk)
  }
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8')),choice=result.choices?.[0]
  const tokens=result.usage
  if(!tokens||![tokens.prompt_tokens,tokens.completion_tokens].every(v=>Number.isSafeInteger(v)&&v>=0)||typeof result.model!=='string'||!result.model)
    throw Error('DeepSeek response lacked model or token usage')
  const usage={model:result.model,inputTokens:tokens.prompt_tokens,outputTokens:tokens.completion_tokens,
    serverMs:Math.round(performance.now()-start),cachedInputTokens:tokens.prompt_cache_hit_tokens??0}
  if(choice?.finish_reason!=='stop'||typeof choice.message?.content!=='string'||!choice.message.content.trim()){
    throw Object.assign(Error('DeepSeek returned an incomplete JSON answer'),{code:'incomplete',requestSha256,usage,
      finishReason:choice?.finish_reason??null,responseId:result.id??null})
  }
  return {content:choice.message.content,model:result.model,usage,requestSha256,seedSupported:false,responseId:result.id??null}
}
