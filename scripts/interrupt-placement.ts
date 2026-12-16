// Test-only child. Exit after the final successful PLACE journal reaches disk.
import { Session } from '../src/agent/session.ts';
import { runTypecReference } from '../src/agents/typec-reference.ts';
import { AUTO_ID } from '../src/design/recipes/typec-selection.ts';
import { existsSync } from 'node:fs';

const dir = process.argv[2];
if (!dir || existsSync(dir)) throw Error('Fresh directory required');
const session = Session.create(dir);
const save = session.save.bind(session);
session.save = () => {
  save();
  const design = session.state.design as {receipt?:unknown;workflow?:{stage:string;nextSeq:number}} | null;
  if (design?.receipt && design.workflow?.stage==='PLACE' && design.workflow.nextSeq===7) process.exit(75);
};
const result = await runTypecReference({dir,session,modelId:AUTO_ID,provider:null});
throw Error(result.summary);
