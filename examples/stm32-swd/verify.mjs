import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { compileCircuit } from '../../src/agents/circuit.ts'
import { f103Knowledge } from '../../src/agents/f103.ts'
import { comparePinNets } from '../../src/lceda/schematic-netlist.ts'

const { parts, saved, reopened } = JSON.parse(readFileSync(new URL('./design.json', import.meta.url), 'utf8'))
const { wiring } = compileCircuit({ parts }, f103Knowledge)
const connected = wiring.nets.flatMap(net => net.pins).length
assert.deepEqual([parts.length, wiring.nets.length, connected, wiring.unused.length], [12, 6, 37, 35])
for (const actual of [saved, reopened]) {
  assert.equal(actual.length, wiring.nets.length)
  assert.deepEqual(comparePinNets(wiring.nets, actual), [])
  assert.deepEqual(comparePinNets(actual, wiring.nets), [])
}
console.log('PASS  12 components | 6 nets | 37 connected | 35 unused | saved and reopened match')
const swapped = structuredClone(parts)
const header = swapped.find(p => p.ref === 'J3')
assert.deepEqual([header.pins[3], header.pins[4]], ['SWDIO', 'SWCLK'])
;[header.pins[3], header.pins[4]] = [header.pins[4], header.pins[3]]
assert.throws(() => compileCircuit({ parts: swapped }, f103Knowledge))
console.log('PASS  J3 SWDIO / SWCLK swap rejected')
