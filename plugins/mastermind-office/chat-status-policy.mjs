import fs from 'node:fs'
import path from 'node:path'

const installerRoot=/^(\.mastermind-npm-stage-[A-Za-z0-9]{6})(?:\/|$)/u
const ordinaryDir=p=>{try{const s=fs.lstatSync(p);return s.isDirectory()&&!s.isSymbolicLink()&&fs.realpathSync(p)===p}catch{return false}}

// Classification/display only. This never changes Git's ignore decisions or
// allows dirty trees to be sealed, integrated, or treated as clean.
export function candidateInstallResidue(r,relative){
 const name=r.candidate?installerRoot.exec(relative)?.[1]:null
 if(!name)return null
 const dir=path.join(r.root,name)
 return ordinaryDir(dir)&&ordinaryDir(path.join(dir,'cache'))&&
  ordinaryDir(path.join(dir,'tmp'))&&ordinaryDir(path.join(dir,'retired-node-modules'))?name:null
}
export const gitStatusGroups=['--untracked-files=normal','--ignored=matching','--ignore-submodules=none']
export function ignoredGitKind(relative){
 const parts=relative.replace(/\/$/u,'').split('/')
 if(parts.includes('node_modules'))return 'ignoredDependencies'
 if(parts.some(p=>['.next','.turbo','coverage','dist','build','out'].includes(p)))return 'ignoredGenerated'
 return null
}
