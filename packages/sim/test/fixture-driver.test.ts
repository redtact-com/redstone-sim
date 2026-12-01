import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runFixtureOnSim, type Fixture, type FixtureInput } from './fixture-runner.js'

const fixturesDir = join(import.meta.dirname, 'fixtures')
/** レバー 1 つの回路に、入力を 1 つ入れて回す */
const leverAfter = (action: string): string | undefined => {
  const input = { tick: 1, pos: [0, 1, 0], action, block: 'redstone_block' } as unknown as FixtureInput
  const fx: Fixture = {
    name: 'x', mcVersion: '26.3', ticks: 2, region: { from: [0, 0, 0], to: [0, 1, 0] },
    blocks: [{ pos: [0, 0, 0], block: 'stone' }, { pos: [0, 1, 0], block: 'lever[face=floor,facing=north,powered=false]' }],
    inputs: [input], expect: [],
  }
  return runFixtureOnSim(fx)[2].get('0,1,0')
}

describe('fixture の入力', () => {
  it('use と step は「使う」', () => {
    for (const action of ['use', 'step']) expect(leverAfter(action), action).toBe('lever[face=floor,facing=north,powered=true]')
  })
  // 「使う」として流すと、違う操作のまま一致してしまう (#458)
  it.each(['place', 'break', 'Use', 'interact'])('sim が持たない %s は、例外で止まる', action => {
    expect(() => leverAfter(action)).toThrow(`対応していない入力: ${action} (tick 1 の 0,1,0)`)
  })
  it('何もしない入力と差し替えは、止まらない', () => {
    for (const action of ['kill', 'summon', 'tp']) expect(leverAfter(action), action).toBeDefined()
    expect(leverAfter('setblock')).toBe('redstone_block')
  })
  it('今ある fixture に、止まる入力は無い', () => {
    const known = ['use', 'step', 'setblock', 'summon', 'kill', 'item', 'container', 'tp', 'lectern']
    for (const f of readdirSync(fixturesDir).filter(f => f.endsWith('.json'))) {
      const fx = JSON.parse(readFileSync(join(fixturesDir, f), 'utf-8')) as Fixture
      expect(fx.inputs.filter(i => !known.includes(i.action)), f).toEqual([])
    }
  })
})
