import assert from 'node:assert/strict'

type Candidate={mpn:string,reading:{minV:number,maxV:number},sha256?:string}
// Derive comparisons from verified operating ranges. Never infer noise margins from supply limits.
export function selectionReasons(candidates:Candidate[],model:string,supplyV:number,text:string){
  assert(Number.isFinite(supplyV)&&supplyV>0)
  assert.equal(new Set(candidates.map(c=>c.mpn)).size,candidates.length)
  const selected=candidates.find(c=>c.mpn===model)
  assert(selected)
  const {minV,maxV}=selected.reading
  assert(minV<=supplyV&&supplyV<=maxV)
  const verified=candidates.map(({mpn,reading,sha256})=>{
    assert(Number.isFinite(reading.minV)&&Number.isFinite(reading.maxV)&&reading.minV>0&&reading.maxV>reading.minV)
    return {mpn,sha256,lowerHeadroomV:Number((supplyV-reading.minV).toFixed(6)),
      upperHeadroomV:Number((reading.maxV-supplyV).toFixed(6))}
  })
  const comparisons=candidates.filter(c=>c.mpn!==model).map(c=>({
    metric:'lower supply headroom',against:c.mpn,differenceMv:Math.round((c.reading.minV-minV)*1000)
  }))
  return {model,supplyV,verified,comparisons,unverified:text}
}
