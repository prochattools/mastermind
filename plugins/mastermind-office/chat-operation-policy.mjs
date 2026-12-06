/** Office diagnostics describe only enforcement that this origin actually observed.
 *  MCP annotations remain a separate, unchanged client risk contract. */
export class OperationPolicyError extends Error {
 constructor(reasonCode,message,remediation){
  super(message)
  this.details={reasonCode}
  this.remediation=remediation
 }
}

const groups={
 activation:['requestWorkbenchSourceActivation','revokeWorkbenchSources'],
 source_edit:['requestWorkbenchEdit','applyWorkbenchPatchBatch','moveWorkbenchFile','deleteWorkbenchFile'],
 local_execution:['runWorkbenchBuild','cancelWorkbenchBuild','installWorkbenchCandidateDependencies','generateWorkbenchCandidatePrisma','selectWorkbenchCandidateRuntime','startWorkbenchCandidateApp','stopWorkbenchCandidateApp','checkWorkbenchCandidateHttp'],
 git_commit:['commitWorkbenchChanges'],
 git_push:['pushWorkbenchCommit'],
 git_sync:['fetchWorkbenchGitUpstream','fastForwardWorkbenchGitUpstream'],
 deployment:['planWorkbenchDeployment','deployWorkbenchRelease']
}
const routes=new Map(Object.entries(groups).flatMap(([component,names])=>names.map(name=>[name,component])))
const phases=new Set(['dispatch','arguments','resolve_name','source_eligibility','approval_admission','grant_apply','build_admission','build_status','source_policy','edit_admission','git_admission','provider_preflight','provider_dispatch','github_transport','git_apply','git_readback'])
export const componentOf=tool=>routes.get(tool)
export const safePhase=phase=>phases.has(phase)?phase:'dispatch'

const action={
 activation:'Resolve the source and verify its exact eligible path. For a ChatGPT refusal with no Office reference, check the selected app and workspace policy.',
 source_edit:'Read the exact file and its current version. Check the source and path policy before requesting the edit again.',
 local_execution:'Check the activated source, the current script list and manifest version, and any active job receipt.',
 git_commit:'Inspect Git status and select exact permitted paths. If the scanner blocked the commit, use the redacted finding and owner-review procedure.',
 git_push:'Verify the registered GitHub destination and branch, exact HEAD and verified commit chain. Check GitHub before retrying uncertain delivery.',
 git_sync:'Inspect current Git status and the configured upstream; use the exact expected local and remote commits.',
 deployment:'Inspect the immutable release and configured workflow and environment. Check the exact deployment receipt before any retry.'
}
const known=new Map([
 ['Arguments exceed the Mastermind tool contract.',['invalid_arguments','Check the input schema for the selected tool.']],
 ['An Office build is already running. Check or cancel it first.',['build_already_running','Read or cancel the existing exact job receipt, then retry.']],
 ['Build from an activated Git repository.',['ineligible_build_source','Use an active ordinary Git checkout, not a protected or top-level-only source.']],
 ['This package does not define the requested script.',['script_not_found','Call listWorkbenchBuildScripts for the intended package directory.']],
 ['Read the current package script list first; no job started.',['manifest_version_required','Call listWorkbenchBuildScripts and use its current manifestVersion.']],
 ['Use an exact repository script name without arguments.',['invalid_script_name','Choose a script name from listWorkbenchBuildScripts without shell arguments.']],
 ['Repository is not in the owner-approved list.',['source_not_active','Resolve or activate the exact eligible source before retrying.']],
 ['GitHub origin changed since activation, or no origin was approved. Reactivate the source before pushing.',['origin_not_approved','Have the owner verify the changed GitHub origin and re-approve the exact source.']]
])
export function originDiagnostic({component,phase,requestId,error,typed}){
 const row=known.get(error?.message)
 const typedCode=typeof typed?.reasonCode==='string'&&/^[a-z][a-z0-9_]{0,80}$/.test(typed.reasonCode)?typed.reasonCode:null
 const code=row?.[0]??typedCode??(component==='activation'?'activation_rejected':'operation_rejected')
 const observedPhase=component==='git_sync'&&['git_sync_remote_head_changed','git_sync_remote_unavailable','git_sync_fetch_budget'].includes(code)?'github_transport':
  component==='git_sync'&&code==='git_sync_sync_apply_failed'?'git_apply':
  component==='git_sync'&&code==='git_sync_sync_result_uncertain'?'git_readback':phase
 return {code,layer:'mastermind_origin',component,phase:safePhase(observedPhase),requestId,remediation:(error instanceof OperationPolicyError?error.remediation:null)??row?.[1]??typed?.remediation??action[component]}
}
