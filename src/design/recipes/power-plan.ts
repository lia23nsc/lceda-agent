import type {SpecV1} from '../../agent/workflow-state.ts';

export const baseRoles=['usb','cc1','cc2','output'] as const;
const modules={
  sink:baseRoles,indicator:['limit','led'],filter:['filterCap'],regulator:['ldo','outCap'],auxiliary:['aux'],
} as const;
export type PowerRole=typeof modules[keyof typeof modules][number];
export function selectionFlags(spec:SpecV1) {
  return [!!spec.indicator,!!spec.filterCap,!!spec.regulatedMv,!!spec.auxMa] as const;
}
export function powerPlan(spec:Pick<SpecV1,'indicator'|'filterCap'|'regulatedMv'|'currentMa'|'auxMa'>) {
  const active:Array<keyof typeof modules>=['sink'];
  if(spec.indicator) active.push('indicator');
  if(spec.filterCap || spec.regulatedMv) active.push('filter');
  if(spec.regulatedMv) active.push('regulator');
  if(spec.auxMa) active.push('auxiliary');
  const roles=active.flatMap(name=>[...modules[name]]);
  // Independent design limit for this reference, not USB source negotiation.
  const totalMa=(spec.currentMa.value??0)+(spec.auxMa?.value??0)+(spec.indicator?4:0);
  return {active,roles,totalMa,uniqueParts:roles.length-1-Number(!!spec.regulatedMv)-Number(!!spec.auxMa)};
}
