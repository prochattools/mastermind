import {discoverSources,ordinaryFiles,identifySource} from './chat-sources.mjs'
const [operation,value,kind]=process.argv.slice(2)
if(operation==='resolve'&&['repo','folder','any'].includes(kind)){
 process.stdout.write(JSON.stringify(discoverSources(value,kind)))
}else if(operation==='list'){
 identifySource(value,'folder')
 process.stdout.write(JSON.stringify(ordinaryFiles(value)))
}else process.exitCode=2
