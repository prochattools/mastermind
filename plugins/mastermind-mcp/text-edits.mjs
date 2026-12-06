import {cleanText} from './trust.mjs'

const int=(x,min,max)=>Number.isInteger(x)&&x>=min&&x<=max
const optionKeys=['startLine','startColumn','expectedMatchCount']
function offsets(text){
 const starts=[0]
 for(let i=text.indexOf('\n');i!==-1;i=text.indexOf('\n',i+1))starts.push(i+1)
 return starts
}
function coordinate(starts,offset){
 let low=0,high=starts.length
 while(low+1<high){const mid=(low+high)>>>1;if(starts[mid]<=offset)low=mid;else high=mid}
 return {line:low+1,column:offset-starts[low]+1}
}
export const editLimits=Object.freeze({literalBytes:16384,createBytes:16384,requestTextBytes:32768})
export class EditTextError extends Error{
 constructor(details,message){super(message);this.name='EditTextError';this.details=details}
}
function literal(s,field,maxBytes,{allowEmpty=false,patchIndex}={}){
 const location={field,...(patchIndex!==undefined?{patchIndex}:{})}
 if(typeof s!=='string'||(!allowEmpty&&s.length===0)||s.includes('\uFFFD')||Buffer.from(s).toString('utf8')!==s)
  throw new EditTextError({reasonCode:'invalid_edit_text',...location},field+' must be valid UTF-8 text.')
 const actualBytes=Buffer.byteLength(s)
 if(actualBytes>maxBytes)throw new EditTextError({reasonCode:'edit_text_too_large',...location,actualBytes,maxBytes},field+' exceeds '+maxBytes+' UTF-8 bytes.')
 if(s.length){
  try{cleanText(s.replace(/\r\n/g,'\n'),maxBytes)}
  catch{throw new EditTextError({reasonCode:'invalid_edit_text',...location},field+' contains unsupported control characters.')}
 }
 return s
}
export function normalizeEditCreation(content){return literal(content,'content',editLimits.createBytes)}
export function normalizeExactPatches(patches){
 if(!Array.isArray(patches)||patches.length<1||patches.length>5)throw Error('Use one to five exact replacements in the same file.')
 let bytes=0
 return patches.map((p,index)=>{
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['find','replace',...optionKeys].includes(k)))throw Error('Invalid exact replacement fields.')
  const {startLine,startColumn,expectedMatchCount}=p
  if(startLine!==undefined&&!int(startLine,1,262145))throw Error('Use a positive start line.')
  if(startColumn!==undefined&&(startLine===undefined||!int(startColumn,1,262145)))throw Error('A positive start column requires a start line.')
  if(expectedMatchCount!==undefined&&(startLine!==undefined||!int(expectedMatchCount,2,20)))throw Error('A replace-all count must be between 2 and 20 and cannot be combined with a position.')
  const patchIndex=index+1
  const find=literal(p.find,'find',editLimits.literalBytes,{patchIndex})
  const replace=literal(p.replace,'replace',editLimits.literalBytes,{allowEmpty:true,patchIndex})
  bytes+=Buffer.byteLength(find)+Buffer.byteLength(replace)
  if(bytes>editLimits.requestTextBytes)throw new EditTextError({reasonCode:'edit_request_too_large',field:'patches',patchIndex,actualBytes:bytes,maxBytes:editLimits.requestTextBytes},'Patch text exceeds the combined request limit. Use a smaller batch.')
  return {find,replace,
   ...(startLine!==undefined?{startLine}:{}),...(startColumn!==undefined?{startColumn}:{}),
   ...(expectedMatchCount!==undefined?{expectedMatchCount}:{})}
 })
}

export function planExactPatches(text,patches){
 const starts=offsets(text), spans=[], changes=[]
 for(const [index,p] of patches.entries()){
  let matchCount=0, selectedCount=0
  const candidates=[], selected=[]
  for(let offset=text.indexOf(p.find);offset!==-1;offset=text.indexOf(p.find,offset+1)){
   matchCount++
   const where=coordinate(starts,offset)
   if(candidates.length<12)candidates.push(where)
   if(p.startLine!==undefined&&(where.line!==p.startLine||(p.startColumn!==undefined&&where.column!==p.startColumn)))continue
   selectedCount++
   if(selected.length<21)selected.push({start:offset,end:offset+p.find.length,where})
  }
  const rejected=(reasonCode)=>({reasonCode,patchIndex:index+1,matchCount,
   candidateLines:candidates.map(x=>x.line),candidates,candidatesTruncated:matchCount>candidates.length,
   ...(p.startLine!==undefined?{selectedMatchCount:selectedCount}:{}),
   ...(p.expectedMatchCount!==undefined?{expectedMatchCount:p.expectedMatchCount}:{})})
  if(p.find===p.replace)return {error:rejected('no_change')}
  if(p.expectedMatchCount!==undefined){
   if(matchCount!==p.expectedMatchCount)return {error:rejected('match_count_mismatch')}
  }else if(selectedCount!==1){
   return {error:rejected(selectedCount>1?'ambiguous_match':p.startLine!==undefined?'position_mismatch':'no_exact_match')}
  }
  changes.push({patchIndex:index+1,positions:selected.map(s=>s.where)})
  for(const s of selected)spans.push({...s,replace:p.replace,patchIndex:index+1})
 }
 spans.sort((a,b)=>a.start-b.start)
 for(let i=1;i<spans.length;i++){
  if(spans[i].start<spans[i-1].end)return {error:{reasonCode:'overlapping_patches',patchIndex:spans[i].patchIndex,conflictingPatchIndex:spans[i-1].patchIndex}}
 }
 let cursor=0, after=''
 for(const s of spans){after+=text.slice(cursor,s.start)+s.replace;cursor=s.end}
 after+=text.slice(cursor)
 if(after===text)return {error:{reasonCode:'no_change'}}
 if(Buffer.byteLength(after)>262144)return {error:{reasonCode:'file_size_limit'}}
 return {after,changes}
}

function safeSlice(line,start,max){
 let end=Math.min(line.length,start+max)
 if(end<line.length&&/[\uD800-\uDBFF]/.test(line[end-1]))end--
 return line.slice(start,end)
}

export function fileRanges(text,ranges){
 if(!Array.isArray(ranges)||ranges.length<1||ranges.length>4)throw Error('Use one to four ranges in one file.')
 const lines=text.replace(/\r\n/g,'\n').split('\n')
 if(text.endsWith('\n'))lines.pop()
 if(lines.length===0)lines.push('')
 const totalLines=lines.length
 return {totalLines,ranges:ranges.map(r=>{
  if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['startLine','endLine','startColumn'].includes(k))||
    !int(r.startLine,1,totalLines)||!int(r.endLine,r.startLine,262145)||!int(r.startColumn??1,1,262145))throw Error('Use valid one-based inclusive file ranges.')
  const end=Math.min(r.endLine,r.startLine+59,totalLines)
  const rows=[]
  let budget=8000,next=null
  for(let line=r.startLine;line<=end;line++){
   const column=line===r.startLine?(r.startColumn??1):1
   const value=lines[line-1],start=column-1
   if(start>value.length)throw Error('The start column is beyond the displayed line.')
   if(start>0&&/[\uD800-\uDBFF]/.test(value[start-1])&&/[\uDC00-\uDFFF]/.test(value[start]))throw Error('The start column splits a character.')
   if(budget===0){next={line,column};break}
   const part=safeSlice(value,start,budget)
   rows.push({line,column,text:part})
   budget-=part.length
   if(start+part.length<value.length){next={line,column:column+part.length};break}
  }
  if(!next&&end<totalLines)next={line:end+1,column:1}
  return {startLine:r.startLine,endLine:rows.at(-1)?.line??r.startLine,lines:rows,next}
 })}
}
