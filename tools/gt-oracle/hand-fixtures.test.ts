import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'
import { diffRawBoards, rawBoards, type RawBoard } from './compare.js'
import { resolveDefinition } from './gen-datapack.js'
import type { PlaceHand } from './hand.js'
import { repoRoot } from './provenance.js'

// 手で組む 11 本 (#458 の PR 2) の、26.3 で撮れた値。
// 見張り (committed.ts) は形と定義との対応を見るが、撮れた値そのものは見ない。
// エンジンを写す側が、どの tick の何を合わせればよいかを、ここに名指しで書く (PR #460 の方針 §7)

const dir = join(repoRoot, 'conformance', '26.3')
const HAND = readdirSync(dir).filter(f => f.startsWith('hand-') && f.endsWith('.json')).map(f => f.replace(/\.json$/, '')).sort()

const load = (name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf-8')) as Fixture

/** tick 0 から ticks までの盤面 (rawBoards の先頭の tick -1 を落とす) */
const boards = (name: string): RawBoard[] => rawBoards(load(name)).slice(1)

/** あるマスの、tick 0 からの状態の列 (空気は air) */
const cell = (name: string, pos: string): string[] => boards(name).map(b => b.get(pos) ?? 'air')

/** 状態の列が変わった tick と、変わった先 */
const changes = (states: readonly string[]): [number, string][] =>
  states.flatMap((s, t) => (t > 0 && s !== states[t - 1] ? [[t, s] as [number, string]] : []))

const lit = (s: string) => s.includes('lit=true')
const powered = (s: string) => s.includes('powered=true')

describe('手で組む 11 本 (conformance/26.3 の hand-*)', () => {
  it('置けた place と壊した break は、その tick の盤面に出る (同じ tick の後の手が同じマスを触る時を除く。形は後の手で変わりうるので、名前だけを見る)', () => {
    expect(HAND.length).toBe(11)
    for (const name of HAND) {
      const fx = load(name)
      const bs = boards(name)
      fx.inputs.forEach((input, n) => {
        if (input.action !== 'place' && input.action !== 'break') return
        const at = input.pos.join(',')
        const later = fx.inputs.slice(n + 1).some(j => j.tick === input.tick && j.pos.join(',') === at && (j.action === 'place' || j.action === 'break'))
        if (later) return
        const got = (bs[input.tick].get(at) ?? 'air').split('[')[0]
        expect(got, `${name} の ${n} 番目 (tick ${input.tick} の ${input.action})`).toBe(input.action === 'break' ? 'air' : String(input.block).split('[')[0])
      })
    }
  })

  it('置く順の 2 本: ランプを先に置くと点いたまま、リピーターを先に置くと消えたまま。違いは毎 tick ランプ 1 マスだけ', () => {
    expect(cell('hand-order-lamp-first', '3,1,4').every(lit)).toBe(true)
    expect(cell('hand-order-repeater-first', '3,1,4').some(lit)).toBe(false)
    const a = boards('hand-order-lamp-first')
    const b = boards('hand-order-repeater-first')
    expect(a.length).toBe(9)
    expect(a.map((x, t) => diffRawBoards([x], [b[t]]).map(r => r.pos))).toEqual(a.map(() => ['3,1,4']))
    for (const name of ['hand-order-lamp-first', 'hand-order-repeater-first']) {
      expect(changes(cell(name, '4,1,3').map(s => String(powered(s)))), name).toEqual([[1, 'true']])
    }
  })

  it('RB とリピーター: リピーターを後に置くと t1 (置いた時の予約)、RB を後に置くと t2 (近隣更新の予約) に点く', () => {
    for (const [name, on] of [['hand-block-then-repeater', 1], ['hand-repeater-then-block', 2]] as const) {
      expect(changes(cell(name, '3,1,3').map(s => String(powered(s)))), name).toEqual([[on, 'true']])
      expect(changes(cell(name, '4,1,3').map(s => String(lit(s)))), name).toEqual([[on, 'true']])
    }
  })

  it('電源を壊す: 同じ tick に置いて壊した RB の隣のランプは、t0 に点いていて t4 に消える', () => {
    const lamp = cell('hand-break-lamp-source', '3,1,3')
    expect(lit(lamp[0])).toBe(true)
    expect(changes(lamp.map(s => String(lit(s))))).toEqual([[4, 'false']])
    expect(cell('hand-break-lamp-source', '2,1,3').every(s => s === 'air')).toBe(true)
  })

  it('輪: 押さずに動き出し、t4 から 8 gt の周期で t40 まで回る (2 つのリピーターは 4 gt ずれる)', () => {
    const wave = (start: number) => (t: number) => t >= start && Math.floor((t - start) / 4) % 2 === 0
    const ticks = [...Array(41).keys()]
    expect(cell('hand-repeater-ring', '3,1,2').map(powered)).toEqual(ticks.map(wave(4)))
    expect(cell('hand-repeater-ring', '3,1,3').map(powered)).toEqual(ticks.map(wave(8)))
    expect(cell('hand-repeater-ring', '3,1,2').every(s => s.includes('delay=2'))).toBe(true)
  })

  it('消灯の先勝ち: t6 に消え、t8 に点き、t14 には消えず、t20 に消える', () => {
    const lamp = cell('hand-lamp-off-first-wins', '3,1,3')
    expect(changes(lamp.map(s => String(lit(s))))).toEqual([[6, 'false'], [8, 'true'], [20, 'false']])
    expect(lit(lamp[14])).toBe(true)
  })

  it('置く順に依らない (P10): a と b は t5 から全マス同じで、t4 までは違う', () => {
    const a = boards('hand-place-order-a')
    const b = boards('hand-place-order-b')
    expect(a.map((x, t) => diffRawBoards([x], [b[t]]).length > 0)).toEqual(a.map((_, t) => t < 5))
    expect(cell('hand-place-order-b', '3,1,2')[1]).toBe('redstone_wire[east=side,north=side,power=0,south=side,west=side]')
  })

  it('壊して置き直す (P11): 撤去フックの近隣更新だけでランプが消え、置き直すと戻る。予約の残るランプを壊しても、残った予約で消える', () => {
    const name = 'hand-break-restore'
    const litAt = (pos: string) => changes(cell(name, pos).map(s => (s === 'air' ? 'air' : String(lit(s)))))
    expect(litAt('3,1,1')).toEqual([[1, 'true'], [7, 'false'], [15, 'air'], [16, 'false']])
    expect(litAt('4,1,3')).toEqual([[1, 'true'], [7, 'false'], [9, 'true'], [12, 'air'], [13, 'true'], [19, 'air'], [20, 'true'], [22, 'false']])
    expect(litAt('4,1,5')).toEqual([[1, 'true'], [7, 'false'], [10, 'true']])
    expect(changes(cell(name, '1,1,3').map(s => String(powered(s))))).toEqual([[1, 'true'], [18, 'false'], [20, 'true'], [21, 'false']])
    expect(cell(name, '1,1,1')[9]).toBe('lever[face=wall,facing=west,powered=false]')
    expect(cell(name, '6,1,6').every(s => s === 'air')).toBe(true)
  })

  it('しゃがみ・断り・向き: 断られた 2 手は fixture に無く、壁付きと天井付きのレバーが置け、天井付きを使うと下のダストが 15', () => {
    const name = 'hand-look-sneak'
    const def = resolveDefinition(name).def
    const refused = def.inputs.filter(i => i.action === 'place' && (i.hand as PlaceHand).result === 'Fail')
    expect(refused.length).toBe(2)
    expect(load(name).inputs.length).toBe(def.inputs.length - refused.length)
    expect(cell(name, '3,2,3')[0]).toBe('air')
    expect(cell(name, '3,2,3')[1]).toBe('lever[face=wall,facing=south,powered=false]')
    expect(cell(name, '1,2,3')[2]).toBe('lever[face=ceiling,facing=north,powered=false]')
    expect(changes(cell(name, '1,1,3'))).toEqual([
      [2, 'redstone_wire[east=side,north=side,power=0,south=side,west=side]'],
      [4, 'redstone_wire[east=side,north=side,power=15,south=side,west=side]'],
    ])
  })
})
