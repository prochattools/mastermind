import fs from 'node:fs'
export const uri='ui://mastermind/git-summary-v2.html'
export const mimeType='text/html;profile=mcp-app'
export const summaryResource={uri,mimeType,name:'Mastermind Git summary'}
export const goalResource={uri:'ui://mastermind/goal-v1.html',mimeType,name:'Mastermind goal progress'}
export const gitSummaryMeta=name=>{
 const target=['getWorkbenchGitStatus','commitWorkbenchChanges'].includes(name)?uri:
  ['getWorkbenchGoal','saveWorkbenchGoal'].includes(name)?goalResource.uri:null
 return target?{ui:{resourceUri:target},'openai/outputTemplate':target}:{}
}
export function readSummary(target=uri){
 const goal=target===goalResource.uri
 return {contents:[{uri:target,mimeType,text:fs.readFileSync(new URL(goal?'./chat-goal.html':'./chat-summary.html',import.meta.url),'utf8'),_meta:{ui:{csp:{connectDomains:[],resourceDomains:[]}},'openai/widgetDescription':goal?'A read-only goal progress bar with verified checklist, project context, blockers and next action.':'A compact read-only Git summary with exact file changes and a copy-commit-ID button. It never writes to the repository.'}}]}
}
