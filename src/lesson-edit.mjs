// A model selects one local edit. Only the client constructs the replacement
// lesson. Original whitespace, punctuation and Unicode outside the span survive.
const sentences=new Intl.Segmenter('en',{granularity:'sentence'})

export function describeLessonEdit(edit) {
  const change='Edit '+edit.mode+' | '+JSON.stringify(edit.before)+' → '+JSON.stringify(edit.after)+
    ' | '+edit.evidenceId+' '+edit.failedCase
  const fix=edit.correction
  if (edit.contrasts) return change+' | supporting failures '+edit.sources.map(c=>c.id).join(', ')+
    ' | passing contrasts '+edit.contrasts.map(c=>c.id+' '+c.case).join(', ')
  return fix ? change+' | adjusted '+JSON.stringify(fix.before)+' → '+JSON.stringify(fix.after)+' | '+fix.evidenceId+' '+fix.case : change
}

function clauses(text) {
  return [...sentences.segment(text)].flatMap(({segment})=>segment.split(/(?<=;)/u)).map(s=>s.trim()).filter(Boolean)
}

export function lessonEditInput(context) {
  const {failedAssertions,...rest}=context
  // These blocks were produced by sharedEvidence, after TAP validation and
  // redaction. Numbering separate blocks also distinguishes duplicate case names.
  const failures=failedAssertions.split(/(?=^Failed case: )/m).filter(Boolean).map((summary,i)=>({
    id:'F'+(i+1),summary
  }))
  return {...rest,priorClauses:clauses(context.previousGuidance),failures}
}

export function applyLessonEdit(input,wire) {
  if (!wire || typeof wire!=='object' || Object.keys(wire).sort().join(',')!=='after,before,evidenceId') throw Error('Invalid lesson edit fields')
  const {before,after,evidenceId}=wire
  if (typeof before!=='string' || before.length>240 || !before.isWellFormed() || typeof after!=='string' || !after.trim() ||
      after!==after.trim() || after.length>260 || !after.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u.test(after))
    throw Error('Use a short literal search and a single plain-text rule for its replacement')
  const failure=input.failures.find(f=>f.id===evidenceId)
  if (!failure) throw Error('The lesson edit must cite a shared failed assertion')
  if (clauses(after).length!==1) throw Error('The replacement must describe one localized rule')
  const previous=input.previousGuidance
  let guidance
  if (before) {
    const offset=previous.indexOf(before)
    if (before!==before.trim() || offset<0 || previous.indexOf(before,offset+1)>=0 ||
        !input.priorClauses.some(part=>part.includes(before)))
      throw Error('Select one unique literal span within a single clause of the previous lesson')
    guidance=previous.slice(0,offset)+after+previous.slice(offset+before.length)
  } else {
    if (previous.includes(after)) throw Error('The extra rule already appears in the previous lesson')
    guidance=previous+' '+after
  }
  const failedCase=failure.summary.split('\n',1)[0].slice('Failed case: '.length)
  return {guidance,edit:{mode:before?'replace':'append',before,after,evidenceId,failedCase}}
}

// A later version already has an accepted rule. Add what the new failures
// establish. A qualifier can be corrected against the same named check.
export function followupLessonInput(context) {
  const input=lessonEditInput(context)
  const failures=input.failures.map(({id,summary})=>{
    const [label,...fields]=summary.split('\n')
    const observation={id,case:label.slice('Failed case: '.length)}
    // Only annotate quoted text already released in this case name. Do not
    // decode escapes or look up the named test, candidate or input files.
    const literals=[]
    for (const match of observation.case.matchAll(/"(?:[^"\\\r\n]|\\.)*"/gu)) {
      const value=match[0].slice(1,-1)
      if (value.includes('\\')) continue
      const shown=value.replace(/[\p{White_Space}\p{Cf}]/gu,char=>'\\u{'+char.codePointAt(0).toString(16).toUpperCase()+'}')
      literals.push({shown,codePointCount:[...value].length})
    }
    if (literals.length) observation.quotedLiterals=literals
    for (const line of fields) {
      const match=/^(expected|actual|operator): (.+)$/.exec(line)
      if (match) observation[match[1]]=match[2]
    }
    return observation
  })
  const passing=(input.passedCases??[]).map((name,i)=>({id:'P'+(i+1),case:name}))
  // Keep surrounding punctuation and the rest of the accepted rule local.
  // A lone undivided sentence offers no independent fragment for replacement.
  const old=input.previousGuidance
  const parts=[...sentences.segment(old)].flatMap(({segment})=>{
    const pieces=segment.trim().replace(/[.!?;]$/u,'').split(/[,;:](?=\s)/u)
    // Protect the main decision. A trailing modifier or an inline restriction
    // has its own anchor without opening the whole accepted sentence to edits.
    const inline=/\s+(only (?:if|when)|unless|except (?:for|when))\s+.+$/iu.exec(pieces[0])
    return [...(inline ? [inline[0].trim()] : []),...pieces.slice(1).map(v=>v.trim())]
  })
  const qualifiers=parts.filter(c=>c && c.length<=180 && old.indexOf(c)===old.lastIndexOf(c))
  const relaxations=[]
  if (passing.length) {
    for (const before of qualifiers) {
      const markers=[...before.matchAll(/\bonly\s+(?=if\b|when\b)/giu)]
      if (markers.length!==1) continue
      const [marker]=markers
      const after=before.slice(0,marker.index)+before.slice(marker.index+marker[0].length)
      relaxations.push({before,after})
    }
  }
  const result={issue:input.issue,path:input.path,previousGuidance:old,failures,passing,qualifiers,relaxations}
  // A broad edit needs contrasting evidence. If the whole lesson is one
  // compound decision, keep its existing main clause protected and use the
  // established qualifier workflow. A standalone rule can be replaced whole.
  const partsOfLesson=input.priorClauses
  if (passing.length && new Set(failures.map(observationKey)).size>=2 &&
      (partsOfLesson.length>1 || !qualifiers.length)) {
    const rules=partsOfLesson.filter(rule=>rule.length<=360 && old.indexOf(rule)===old.lastIndexOf(rule))
    if (rules.length) {
      result.rules=rules
      for (const row of [...failures,...passing]) {
        // Literal spellings from the released label only. Preserve order,
        // including dotted components, trailing zeros and repeated values.
        const values=row.case.match(/[+-]?\d+(?:\.\d+)*(?:[eE][+-]?\d+)?/g)
        if (values?.length) row.numericSpellings=values.slice(0,16)
      }
    }
  }
  return result
}

function observationKey(row) {
  return JSON.stringify([row.case,row.expected,row.actual,row.operator])
}

function singleRule(value,limit,compound=false) {
  return typeof value==='string' && value.length>0 && value.length<=limit && value===value.trim() &&
    value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u.test(value) &&
    (compound ? [...sentences.segment(value)] : clauses(value)).length===1
}

// Put the observed description first so selecting a grammar option requires
// selecting the counterexample itself. The suffix distinguishes repeated names.
export function witnessLabel(observation) {
  return observation.case+' ['+observation.id+']'
}

export function applyFollowupEdit(input,wire) {
  if (wire && Object.hasOwn(wire,'edit')) {
    if (Object.keys(wire).sort().join(',')!=='edit,evidenceIds' || !wire.edit || typeof wire.edit!=='object') throw Error('Invalid follow-up lesson edit fields')
    const {edit,evidenceIds}=wire
    if (Object.keys(edit).sort().join(',')==='addition,correction') return applyFollowupEdit(input,{...edit,evidenceIds})
    if (Object.keys(edit).sort().join(',')!=='after,before,contrasts' || !input.rules?.includes(edit.before) ||
        !singleRule(edit.after,360,true) || edit.before===edit.after) throw Error('Select one offered rule and supply its corrected wording')
    const sources=failedSources(input,evidenceIds,2)
    if (!Array.isArray(edit.contrasts) || !edit.contrasts.length || edit.contrasts.length>4) throw Error('Select the passing controls that distinguish the rule')
    const contrasts=[...new Set(edit.contrasts)].map(label=>{
      const hit=input.passing.find(p=>witnessLabel(p)===label)
      if (!hit) throw Error('The contrast must be an observed passing case')
      return {id:hit.id,case:hit.case}
    })
    const previous=input.previousGuidance, start=previous.indexOf(edit.before)
    return {guidance:previous.slice(0,start)+edit.after+previous.slice(start+edit.before.length),
      edit:{mode:'replace',before:edit.before,after:edit.after,evidenceId:sources[0].id,failedCase:sources[0].case,sources,contrasts}}
  }
  if (!wire || typeof wire!=='object' || Object.keys(wire).sort().join(',')!=='addition,correction,evidenceIds')
    throw Error('Invalid follow-up lesson edit fields')
  const {addition,evidenceIds,correction}=wire
  if (!singleRule(addition,260)) throw Error('Supply one short additional decision rule')
  const sources=failedSources(input,evidenceIds)
  let prior=input.previousGuidance
  const edit={mode:'append',before:'',after:addition,evidenceId:sources[0].id,failedCase:sources[0].case,sources}
  if (correction!==null) {
    const keys=Object.keys(correction??{}).sort().join(',')
    const relax=keys==='relax,witness'
    if (!relax && keys!=='after,before,evidenceId') throw Error('Invalid qualifier edit')
    const option=input.relaxations.find(r=>r.before===(relax ? correction.relax : correction.before))
    if (relax!==Boolean(option)) throw Error('An exclusive qualifier can be relaxed only by selecting its exact offered edit')
    const {before,after}=relax ? option : correction
    const hit=relax ? input.passing.find(p=>witnessLabel(p)===correction.witness)
      : [...input.failures,...input.passing].find(v=>v.id===correction.evidenceId)
    if (!hit || !input.qualifiers.includes(before) || !singleRule(after,180)) throw Error('Select an exact qualifier and a shared case that justifies its correction')
    // Qualifiers exclude the original separator. Avoid adding a duplicate
    // period if the model writes its replacement as a complete sentence.
    const offset=prior.indexOf(before), end=offset+before.length
    const replacement=/^[.,;:!?]/u.test(prior.slice(end)) ? after.replace(/[.]$/u,'') : after
    if (!replacement) throw Error('Empty qualifier replacement')
    if (replacement!==before) {
      prior=prior.slice(0,offset)+replacement+prior.slice(end)
      edit.correction={before,after:replacement,evidenceId:hit.id,case:hit.case,...(relax ? {operation:'relax'} : {})}
    }
  }
  if (prior.includes(addition)) throw Error('The extra rule already appears in the previous lesson')
  return {guidance:prior+' '+addition,edit}
}

function failedSources(input,evidenceIds,minimum=1) {
  if (!Array.isArray(evidenceIds) || !evidenceIds.length || evidenceIds.length>8) throw Error('Cite the failed assertions supporting the new rule')
  const observations=[...new Set(evidenceIds)].map(id=>{
    const hit=input.failures.find(f=>f.id===id)
    if (!hit) throw Error('The new rule must cite a shared failed assertion')
    return hit
  })
  if (new Set(observations.map(observationKey)).size<minimum) throw Error('Replacing a rule requires two distinct shared failed observations')
  return observations.map(({id,case:name})=>({id,case:name}))
}
