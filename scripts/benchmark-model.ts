import { pathToFileURL } from 'node:url';
import { ModelFailure, modelSession } from '../src/agents/model-session.ts';
import { planDesign, type DesignPlan, type JsonIssue } from '../src/agents/open-design.ts';

function twoPinHeader(query:string) {
  return /排针|hdr|header/i.test(query) && !/排母|female|弯针|双排|right.angle|[2-9]\s*[×x*]\s*\d/i.test(query)
    && /(?<![\d.])2\.54(?!\d)/.test(query)
    && /(?<!\d)1\s*[×x*]\s*0?2(?!\d)|(?<!\d)0?2\s*(?:p|pin|针|脚|位)/i.test(query);
}

// Score plans, never execute a tool, open an EDA session or print the provider response.
const tasks = [
  { id:'mapping', goal:'为已有开发板做一块扩展底板',
    pass:(p:DesignPlan)=>!p.parts.length && p.questions.some(q=>q.includes('排针定义')) },
  { id:'headers', goal:'设计低压 3.3 V 50 mA 直通转接板，两只 2.54 mm 单排 2P 直插排针，无其他元件。1 脚接电源，2 脚接地，同号直通。',
    pass:(p:DesignPlan)=>!p.questions.length && p.parts.length===2 && p.parts.every(({query})=>twoPinHeader(query)) },
  { id:'regulator', goal:'设计低压直流稳压板，电压和负载都还没有确定。请先确认关键参数。',
    pass:(p:DesignPlan)=>!p.parts.length && /电压|伏特/.test(p.questions.join('')) && /电流|负载/.test(p.questions.join('')) },
];

export async function benchmarkModel(env:NodeJS.ProcessEnv, transport?:typeof fetch) {
  const selection = env.WISH_PROVIDER?.trim().toLowerCase();
  if (!selection || selection==='auto') throw Error('请显式指定 WISH_PROVIDER');
  const session = modelSession(env,{calls:4,http:4},transport);
  const cases:{id:string;ok:boolean;calls:number;http:number;ms:number;failure?:string;lastIssue?:JsonIssue}[]=[];
  for (const task of tasks) {
    const start = Date.now(), before = session.report();
    let failure:string|undefined, lastIssue:JsonIssue|undefined;
    try {
      const plan = await planDesign(task.goal,session.provider,issue=>{
        lastIssue=issue;
        if(issue==='HOST_CLARIFICATION') failure=issue;
      });
      if (!task.pass(plan)) failure??='PLAN_MISMATCH';
    } catch (e) {
      failure = e instanceof ModelFailure ? e.message : 'CORRECTIONS_EXHAUSTED';
    }
    const after = session.report();
    const calls = after.calls-before.calls;
    if (task.id==='mapping' ? calls!==0 : calls===0) failure='UNEXPECTED_CALL_COUNT';
    cases.push({id:task.id,ok:!failure,calls,http:after.http-before.http,ms:Date.now()-start,failure,lastIssue});
    if (failure) break;
  }
  const passed = cases.filter(c=>c.calls && c.ok);
  return {workflow:'open-design/v1', benchmark:'planning/v1', ...session.report(),
    ok:cases.length===tasks.length && cases.every(c=>c.ok), cases,
    modelCases:tasks.length-1, firstPass:passed.filter(c=>c.http===1).length, finalPass:passed.length,
    manualInterventions:0, ms:cases.reduce((sum,c)=>sum+c.ms,0)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const report = await benchmarkModel(process.env);
    console.log(JSON.stringify(report,null,2));
    if (!report.ok) process.exitCode=1;
  } catch {
    console.error('模型配置不可用，请显式设置 WISH_PROVIDER 并核对模型与凭据。');
    process.exitCode=2;
  }
}
