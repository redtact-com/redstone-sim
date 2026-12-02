// 置く・壊すを持つ見本 (試験だけが使う)。実機を使わず、定義・盤面・入力の記録を手で書く。
//
// 石の床の上に、RB → ランプ (点く) → リピーター (ランプのマスへ置こうとして断られる) → レバーを tick 0 に置き、
// tick 1 にレバーを使い、tick 2 に RB と空気を壊す。ランプは 4 gt 後に消える

import type { Definition } from './gen-datapack.js'
import type { InputRecord } from './hand.js'
import type { OracleResult } from './to-fixture.js'

const RB = 'redstone_block'
const lamp = (lit: boolean) => `redstone_lamp[lit=${lit}]`
const lever = (powered: boolean) => `lever[face=floor,facing=north,powered=${powered}]`

export const handDef: Definition = {
  name: 'hand-sample',
  description: '置く・壊すの見本',
  mcVersion: '26.3',
  ticks: 8,
  region: { from: [0, 0, 0], to: [4, 2, 2] },
  blocks: [0, 1, 2, 3, 4].map(x => ({ pos: [x, 0, 1] as [number, number, number], block: 'stone' })),
  inputs: [
    { tick: 0, pos: [1, 1, 1], action: 'place', block: RB, hand: { on: [1, 0, 1], face: 'up', item: 'redstone_block' } },
    { tick: 0, pos: [2, 1, 1], action: 'place', block: lamp(true), hand: { on: [2, 0, 1], face: 'up', item: 'redstone_lamp' } },
    { tick: 0, pos: [2, 1, 1], action: 'place', hand: { on: [2, 0, 1], face: 'up', item: 'repeater', yaw: 90, sneak: true, result: 'Fail' } },
    { tick: 0, pos: [4, 1, 1], action: 'place', block: lever(false), hand: { on: [4, 0, 1], face: 'up', hit: [0.5, 1, 0.25], item: 'lever', yaw: 180, pitch: 30 } },
    { tick: 1, pos: [4, 1, 1], action: 'use' },
    { tick: 2, pos: [1, 1, 1], action: 'break' },
    { tick: 2, pos: [0, 1, 1], action: 'break', hand: { before: 'air', mode: 'creative' } },
  ],
}

/** 実機の記録の代わり (Inputs.java が書く形。状態は名前空間つき) */
export function handRecords(start: number): InputRecord[] {
  const mc = (s: string) => `minecraft:${s}`
  const placed = (target: number[], before: string, block: string, result = 'Success'): InputRecord => ({
    target, pressed: mc('stone'), pressedEmpty: false, before: mc(before), result, handEmpty: result === 'Success', block: mc(block),
  })
  const own: InputRecord[] = [
    placed([1, 1, 1], 'air', RB),
    placed([2, 1, 1], 'air', lamp(true)),
    placed([2, 1, 1], lamp(true), lamp(true), 'Fail'),
    placed([4, 1, 1], 'air', lever(false)),
    { result: 'Success', consumesAction: true },
    { mode: 'creative', before: mc(RB), result: true, block: mc('air') },
    { mode: 'creative', before: mc('air'), result: true, block: mc('air') },
  ]
  return handDef.inputs.map((i, k) => ({ tick: i.tick, action: i.action, pos: i.pos, ...own[k], gameTime: start + i.tick }))
}

/** 盤面の列。先頭が tick -1 */
export const handBoards: Map<string, string>[] = Array.from({ length: handDef.ticks + 2 }, (_, k) => {
  const t = k - 1
  const b = new Map(handDef.blocks.map(x => [x.pos.join(','), x.block]))
  if (t >= 0) {
    if (t < 2) b.set('1,1,1', RB)
    b.set('2,1,1', lamp(t < 6))
    b.set('4,1,1', lever(t >= 1))
  }
  return b
})

/** 予約の列。RB を壊した tick 2 に消灯を予約し、tick 6 に走る (残り遅延は 6 - tick) */
export const handQueue: { ticks: readonly number[]; pos: [number, number, number]; block: string } = { ticks: [2, 3, 4, 5], pos: [2, 1, 1], block: 'redstone_lamp' }

export function handResult(start: number): OracleResult {
  return {
    name: handDef.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: start - 8, startGameTime: start,
    counterStart: 10, counterEnd: 12,
    chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1,
    inputs: handRecords(start),
    ticks: handBoards.map((b, k) => {
      const queue = handQueue.ticks.includes(k - 1) ? [{ pos: handQueue.pos, block: `minecraft:${handQueue.block}`, delay: 6 - (k - 1), priority: 0, order: 11 }] : []
      return {
        tick: k - 1, gameTime: start + Math.max(k - 1, 0),
        blocks: Object.fromEntries([...b].map(([pos, s]) => [pos, `minecraft:${s}`])),
        queue, levelTicks: queue.length, packedTicks: 0,
      }
    }),
  }
}

/** 写した fixture の inputs。断られた place が消え、hand が残らない */
export const handInputs = [
  { tick: 0, pos: [1, 1, 1], action: 'place', block: RB },
  { tick: 0, pos: [2, 1, 1], action: 'place', block: lamp(true) },
  { tick: 0, pos: [4, 1, 1], action: 'place', block: lever(false) },
  { tick: 1, pos: [4, 1, 1], action: 'use' },
  { tick: 2, pos: [1, 1, 1], action: 'break' },
  { tick: 2, pos: [0, 1, 1], action: 'break' },
]
