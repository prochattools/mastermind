import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
process.chdir(here);
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc','-p','packages/shared/tsconfig.json'],
  {stdio:'inherit'});
const options = { bundle:true, platform:'node', target:'node22', format:'cjs', legalComments:'linked',
  absWorkingDir:here };
await build({ ...options, alias:{'@mastermind/shared':'./packages/shared/dist/index.js'},
  entryPoints:['packages/cli/src/agent/command-runner.ts','packages/cli/src/agent/command-runner-mastermind-chat-v159.ts'],
  outdir:'output/runners', outExtension:{'.js':'.cjs'} });
await build({ ...options, entryPoints:['transport-entry.mjs'], outfile:'output/deps/transport.cjs' });
