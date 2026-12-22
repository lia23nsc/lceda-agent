import type { LlmProvider } from '../agent/types.ts';
import { acceptanceModelId, resolveProvider } from './key-source.ts';
import { validModelName } from './model-profiles.ts';

export class ModelFailure extends Error {}

/** Freeze one configuration per task. Count physical requests below the text adapter. */
export function modelSession(env:NodeJS.ProcessEnv, limits:{calls:number;http:number;tokens?:number}, transport?:typeof fetch) {
  const {calls:maxCalls,http:maxHttp,tokens} = limits;
  if (![maxCalls,maxHttp,tokens===undefined?0:tokens].every(n=>Number.isSafeInteger(n) && n>=0)) throw Error('Invalid model budget');
  let calls=0, http=0, usageReports=0, promptTokens=0, completionTokens=0;
  // A supplier reports the billable amount after the request. Never use an over-budget reply.
  function checkTokens(before:boolean) {
    if(tokens===undefined)return;
    if(usageReports!==http)throw new ModelFailure('USAGE_MISSING');
    const used=promptTokens+completionTokens;
    if(used>tokens||before&&used===tokens)throw new ModelFailure('TOKEN_BUDGET');
  }
  const selected = resolveProvider(env, undefined, async (url,init) => {
    checkTokens(true);
    if (http>=maxHttp) throw new ModelFailure('HTTP_BUDGET');
    http++;
    let response:Response;
    try {
      response = await (transport ?? fetch)(url,init);
    } catch (e) {
      const timeout = e instanceof Error && ['TimeoutError','AbortError'].includes(e.name);
      throw new ModelFailure(timeout ? 'TIMEOUT' : 'TRANSPORT');
    }
    if (!response.ok) throw new ModelFailure('HTTP_'+response.status);
    const data = await response.clone().json().catch(()=>null);
    const usage = data?.usage;
    if ([usage?.prompt_tokens,usage?.completion_tokens].every(n=>Number.isSafeInteger(n) && n>=0)) {
      usageReports++;
      promptTokens += usage.prompt_tokens;
      completionTokens += usage.completion_tokens;
    }
    checkTokens(false);
    const choice = data?.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason==='content_filter') throw new ModelFailure('REFUSED');
    if (!choice?.message) throw new ModelFailure('INVALID_RESPONSE');
    return response;
  });
  if (!validModelName(selected.model)) throw new ModelFailure('INVALID_MODEL');
  const provider:LlmProvider = {
    id:selected.provider.id,
    async complete(messages,tools) {
      checkTokens(true);
      if (calls>=maxCalls) throw new ModelFailure('CALL_BUDGET');
      calls++;
      try { return await selected.provider.complete(messages,tools); }
      catch (e) { throw e instanceof ModelFailure ? e : new ModelFailure('INVALID_RESPONSE'); }
    },
  };
  const report = () => ({
    model:acceptanceModelId(selected), mode:selected.toolMode, thinking:'provider-default',
    source:transport ? 'injected' : 'live', calls, http, usageReports,
    promptTokens:usageReports===http ? promptTokens : null,
    completionTokens:usageReports===http ? completionTokens : null,
  });
  return {provider,report};
}
