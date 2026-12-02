import { describe, it, expect } from 'vitest'
import { resolveDefinition, unsupported } from './gen-datapack.js'
import { engineInputs, fitsState, handProblems, hasHand, inputMismatch, localOnly, outOfSim, type DefinitionInput, type InputRecord } from './hand.js'
import { handDef, handInputs, handRecords } from './hand-sample.js'

type Loose = Record<string, any>
const [RB, LAMP, REFUSED, LEVER, USE, BREAK, BREAK_AIR] = handDef.inputs.keys()
/** 見本の定義の 1 件を変える */
const defWith = (k: number, f: (i: Loose) => void): DefinitionInput[] => {
  const inputs = structuredClone(handDef.inputs)
  f(inputs[k])
  return inputs
}
/** 見本の記録の 1 件を変える */
const recordsWith = (k: number, f: (r: Loose) => void): InputRecord[] => {
  const records = structuredClone(handRecords(100))
  f(records[k])
  return records
}

describe('engine へ写す形', () => {
  const keysOf = (inputs: readonly object[]) => inputs.map(i => Object.keys(i))
  it('place は 4 つ、break は 3 つのキーだけで、断られた place は消える。記録からも、定義だけからも同じ物になる', () => {
    expect(engineInputs(handDef.inputs, handRecords(100))).toEqual(handInputs)
    expect(engineInputs(handDef.inputs)).toEqual(handInputs)
    const place = ['tick', 'pos', 'action', 'block']
    const other = ['tick', 'pos', 'action']
    expect(keysOf(engineInputs(handDef.inputs))).toEqual([place, place, place, other, other, other])
    expect(keysOf(engineInputs(handDef.inputs, handRecords(100)))).toEqual([place, place, place, other, other, other])
  })
  it('hand の欄の名前が、JSON のキーとして 1 つも残らない', () => {
    const names = new Set(handDef.inputs.flatMap(i => ['hand', ...Object.keys(i.hand ?? {})]))
    // 見本の hand に、欄が全部出てくる (足りない欄は、落としたかを見ていない)
    expect([...names].sort()).toEqual(['before', 'face', 'hand', 'hit', 'item', 'mode', 'on', 'pitch', 'result', 'sneak', 'yaw'])
    const left = new Set<string>()
    const walk = (v: unknown): void => {
      if (typeof v !== 'object' || v === null) return
      for (const [k, x] of Object.entries(v)) { if (!Array.isArray(v)) left.add(k); walk(x) }
    }
    walk(engineInputs(handDef.inputs, handRecords(100)))
    walk(engineInputs(handDef.inputs))
    expect([...left].sort()).toEqual(['action', 'block', 'pos', 'tick'])
  })
  it('ほかの入力は、渡した物のまま写す', () => {
    const inputs: DefinitionInput[] = [
      { tick: 1, pos: [0, 1, 0], action: 'setblock', block: 'redstone_block' },
      { tick: 1, pos: [0, 1, 0], action: 'item', item: 'stone', count: 3, slot: 1 },
      { tick: 1, pos: [0, 1, 0], action: 'use' },
    ]
    expect(engineInputs(inputs, [])).toEqual(inputs)
    engineInputs(inputs).forEach((i, k) => expect(i).toBe(inputs[k]))
    for (const name of ['lamp-off-delay', 'wire-cut-conductor-power']) {
      const { def } = resolveDefinition(name)
      expect(JSON.stringify(engineInputs(def.inputs, []))).toBe(JSON.stringify(def.inputs))
    }
  })
  it('一部だけ書いた block は、記録の状態 (全部のプロパティ・書く形) になる', () => {
    const inputs = defWith(LEVER, i => { i.block = 'lever[facing=north]' })
    const records = recordsWith(LEVER, r => { r.block = 'minecraft:lever[powered=false,facing=north,face=floor]' })
    expect(engineInputs(inputs, records)[2].block).toBe('lever[face=floor,facing=north,powered=false]')
    // 定義だけからは、書いたままになる (見張りが、置き場の定義に全部書かせる)
    expect(engineInputs(inputs)[2].block).toBe('lever[facing=north]')
  })
  it.each(['Fail', 'Pass'])('any で断られた place (%s) も消える', result => {
    const inputs = defWith(LAMP, i => { i.hand.result = 'any' })
    const records = recordsWith(LAMP, r => { r.result = result })
    expect(engineInputs(inputs, records).map(i => i.pos)).toEqual([[1, 1, 1], [4, 1, 1], [4, 1, 1], [1, 1, 1], [0, 1, 1]])
  })
})

describe('撮った記録と期待を照らす', () => {
  it('見本は合う。置く・壊すの無い定義は、記録を見ない', () => {
    expect(inputMismatch(handDef.inputs, handRecords(100))).toEqual([])
    expect(inputMismatch(resolveDefinition('lamp-off-delay').def.inputs, [])).toEqual([])
    expect([hasHand(handDef.inputs), hasHand(resolveDefinition('lamp-off-delay').def.inputs)]).toEqual([true, false])
  })
  // 番号は PR #460 の本文 §3 の表
  const cases: [what: string, k: number, f: (r: Loose) => void, message: RegExp][] = [
    ['1 断られた', RB, r => { r.result = 'Fail'; r.handEmpty = false; r.block = r.before }, /^tick 0 の place \[1,1,1\]: 戻りが Fail \(Success のはず\)$/],
    ['1 断られるはずが置けた', REFUSED, r => { r.result = 'Success'; r.handEmpty = true; r.before = 'minecraft:air' }, /戻りが Success \(Fail のはず\)$/],
    ['2 手が空でない (使うが先に効いた)', LAMP, r => { r.handEmpty = false }, /手の物が減っていない/],
    ['3 置いた先の前と後が同じ (手の物を取り込んだ)', LAMP, r => { r.before = r.block }, /置いた先が minecraft:redstone_lamp\[lit=true\] のまま/],
    ['4 置いた先が違う', LEVER, r => { r.target = [4, 0, 1] }, /置いた先のマスが \[4,0,1\]$/],
    ['4 断られた place の置いた先が違う', REFUSED, r => { r.target = [2, 0, 1] }, /置いた先のマスが \[2,0,1\]$/],
    ['5 向きが違う', LEVER, r => { r.block = 'minecraft:lever[face=floor,facing=south,powered=false]' }, /読み直した状態が lever\[face=floor,facing=south,powered=false\] \(lever\[face=floor,facing=north,powered=false\] のはず\)$/],
    ['5 別のブロックになった', LAMP, r => { r.block = 'minecraft:stone' }, /読み直した状態が stone/],
    ['6 断られたのに変わった', REFUSED, r => { r.block = 'minecraft:stone' }, /断られたのに、置いた先が minecraft:redstone_lamp\[lit=true\] から minecraft:stone に/],
    ['7 押したマスの輪郭が空', RB, r => { r.pressed = 'minecraft:water[level=0]'; r.pressedEmpty = true }, /押したマス minecraft:water\[level=0\] の輪郭の形が空/],
    ['7 断られた place の輪郭が空', REFUSED, r => { r.pressedEmpty = true }, /輪郭の形が空/],
    ['7 輪郭の記録が無い', RB, r => { delete r.pressedEmpty }, /輪郭の形が空/],
    ['8 壊すの戻りが偽', BREAK, r => { r.result = false }, /^tick 2 の break \[1,1,1\]: 壊すの戻りが false$/],
    ['9 空気を壊した (before なし)', BREAK, r => { r.before = 'minecraft:air' }, /壊す前が air \(空気を壊すなら before/],
    ['9 cave_air を壊した (before なし)', BREAK, r => { r.before = 'minecraft:cave_air' }, /壊す前が cave_air/],
    ['9 void_air を壊した (before なし)', BREAK, r => { r.before = 'minecraft:void_air' }, /壊す前が void_air/],
    ['9 before と違う', BREAK_AIR, r => { r.before = 'minecraft:stone' }, /壊す前が stone \(air のはず\)$/],
    ['1 Fail のはずが Pass', REFUSED, r => { r.result = 'Pass' }, /戻りが Pass \(Fail のはず\)$/],
    ['2 手が空かの記録が無い', LAMP, r => { delete r.handEmpty }, /手の物が減っていない/],
    ['10 place の前の記録が無い', LAMP, r => { delete r.before }, /前か後の状態の記録が無い$/],
    ['10 place の後の記録が無い', LAMP, r => { delete r.block }, /前か後の状態の記録が無い$/],
    ['10 断られた place の前と後の記録が無い', REFUSED, r => { delete r.before; delete r.block }, /前か後の状態の記録が無い$/],
    ['8 壊すの戻りの記録が無い', BREAK, r => { delete r.result }, /壊すの戻りが undefined$/],
    ['10 break の前の記録が無い', BREAK, r => { delete r.before }, /前か後の状態の記録が無い$/],
    ['10 break の後の記録が無い', BREAK, r => { delete r.block }, /前か後の状態の記録が無い$/],
    ['11 壊した人のモードが違う', BREAK, r => { r.mode = 'survival' }, /壊した人のモードが survival \(creative のはず\)$/],
    ['11 壊した人のモードの記録が無い', BREAK_AIR, r => { delete r.mode }, /壊した人のモードが undefined \(creative のはず\)$/],
    ['12 壊しても変わらない物 (水)', BREAK, r => { r.before = r.block = 'minecraft:water[level=0]' }, /^tick 2 の break \[1,1,1\]: 壊した後も water\[level=0\] のまま/],
  ]
  // 見本の手は tick 0〜2 に偏っているので、tick をずらした形と、全部を同じ tick に入れた形でも当てる
  const MOVES: [name: string, f: (tick: number) => number][] = [['そのまま', t => t], ['7 tick 後ろ', t => t + 7], ['全部 tick 3', () => 3]]
  const moved = <T extends { tick?: unknown }>(list: readonly T[], f: (tick: number) => number): T[] => list.map(x => ({ ...x, tick: f(x.tick as number) }))
  it.each(cases)('%s', (_what, k, f, message) => {
    for (const [name, move] of MOVES) {
      const got = inputMismatch(moved(handDef.inputs, move), moved(recordsWith(k, f), move))
      const want = new RegExp(message.source.replace(/^\^tick \d+/, '^tick \\d+'))
      expect(got.filter(m => want.test(m)), `${name}: ${got.join(' / ') || '(何も出ない)'}`).toHaveLength(1)
    }
  })
  // 1 手だけの定義。place だけ・break だけでも、照らす (hasHand)
  it.each([RB, REFUSED, BREAK, BREAK_AIR])('入力が %i 番の 1 手だけの定義も照らす', k => {
    const inputs = [handDef.inputs[k]]
    const record = (f: (r: Loose) => void) => [recordsWith(k, f)[k]]
    expect(hasHand(inputs)).toBe(true)
    expect(inputMismatch(inputs, record(() => {}))).toEqual([])
    expect(inputMismatch(inputs, record(r => { r.result = 'x' })).join()).toMatch(/戻りが x/)
    expect(inputMismatch(inputs, [])).toEqual(['入力の記録の数か並びが、定義と違う'])
  })
  it('記録が足りない・余る・並びが違う', () => {
    const r = handRecords(100)
    for (const bad of [r.slice(1), [...r, r[0]], [r[1], r[0], ...r.slice(2)], recordsWith(USE, x => { x.action = 'break' }), recordsWith(RB, x => { x.tick = 1 })]) {
      expect(inputMismatch(handDef.inputs, bad)).toEqual(['入力の記録の数か並びが、定義と違う'])
    }
  })
  it('書いたプロパティだけを照らす', () => {
    const inputs = defWith(LEVER, i => { i.block = 'lever[facing=north]' })
    expect(inputMismatch(inputs, handRecords(100))).toEqual([])
    expect(inputMismatch(inputs, recordsWith(LEVER, r => { r.block = 'minecraft:lever[face=wall,facing=north,powered=false]' }))).toEqual([])
    expect(inputMismatch(inputs, recordsWith(LEVER, r => { r.block = 'minecraft:lever[face=floor,facing=east,powered=false]' }))).toHaveLength(1)
    expect([fitsState('stone', 'minecraft:stone'), fitsState('stone', 'minecraft:stone_bricks'), fitsState('lever[x=1]', 'lever')]).toEqual([true, false, false])
  })
  it('any は、戻りの種類だけを問わない。置けた時の状態・断られた時の前後・輪郭・置いた先は照らす', () => {
    const inputs = defWith(LAMP, i => { i.hand.result = 'any' })
    for (const result of [undefined, null, 'Consume', 'TryEmptyHandInteraction']) {
      const got = inputMismatch(inputs, recordsWith(LAMP, r => { r.result = result; r.block = r.before }))
      expect(got, String(result)).toEqual([`tick 0 の place [2,1,1]: 戻りが ${String(result)} (any のはず)`])
    }
    const with_ = (f: (r: Loose) => void) => inputMismatch(inputs, recordsWith(LAMP, f))
    const refused = (r: Loose) => { r.result = 'Fail'; r.handEmpty = false; r.block = r.before }
    expect(with_(() => {})).toEqual([])
    expect(with_(refused)).toEqual([])
    expect(with_(r => { refused(r); r.result = 'Pass' })).toEqual([])
    expect(with_(r => { r.block = 'minecraft:redstone_lamp[lit=false]' })).toHaveLength(1)
    expect(with_(r => { r.handEmpty = false })).toHaveLength(1)
    expect(with_(r => { refused(r); r.block = 'minecraft:stone' })).toHaveLength(1)
    expect(with_(r => { refused(r); r.pressedEmpty = true })).toHaveLength(1)
    expect(with_(r => { refused(r); r.target = [0, 0, 0] })).toHaveLength(1)
  })
  it('before: any は、壊す前を問わない (戻りの偽は止める)', () => {
    const inputs = defWith(BREAK, i => { i.hand = { before: 'any' } })
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.before = 'minecraft:air' }))).toEqual([])
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.result = false }))).toHaveLength(1)
  })
  it.each(['any', 'water', 'water[level=0]'])('before に %s と書いても、壊して変わらない物は止める', before => {
    const inputs = defWith(BREAK, i => { i.hand = { before } })
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.before = r.block = 'minecraft:water[level=0]' }))).toHaveLength(1)
  })
  it('戻りが偽の物 (コマンドブロックほか) は、戻りの 1 件だけを出す', () => {
    const inputs = defWith(BREAK, i => { i.hand = { before: 'any' } })
    const refused = (r: Loose) => { r.result = false; r.before = r.block = 'minecraft:command_block[conditional=false,facing=north]' }
    expect(inputMismatch(inputs, recordsWith(BREAK, refused))).toEqual(['tick 2 の break [1,1,1]: 壊すの戻りが false'])
  })
  it('期待が Pass なら、Fail で止める', () => {
    const inputs = defWith(REFUSED, i => { i.hand.result = 'Pass' })
    expect(inputMismatch(inputs, recordsWith(REFUSED, r => { r.result = 'Pass' }))).toEqual([])
    expect(inputMismatch(inputs, handRecords(100))).toEqual(['tick 0 の place [2,1,1]: 戻りが Fail (Pass のはず)'])
  })
  it('mode が survival の定義は、survival の記録だけが合う', () => {
    const inputs = defWith(BREAK, i => { i.hand = { mode: 'survival' } })
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.mode = 'survival' }))).toEqual([])
    expect(inputMismatch(inputs, handRecords(100))).toEqual(['tick 2 の break [1,1,1]: 壊した人のモードが creative (survival のはず)'])
  })
  it('before に書いたプロパティを照らす', () => {
    const inputs = defWith(BREAK, i => { i.hand = { before: 'redstone_lamp[lit=true]' } })
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.before = 'minecraft:redstone_lamp[lit=true]' }))).toEqual([])
    expect(inputMismatch(inputs, recordsWith(BREAK, r => { r.before = 'minecraft:redstone_lamp[lit=false]' }))).toHaveLength(1)
  })
})

describe('形の検査 (起動の前)', () => {
  it('見本と、今ある定義は通る', () => {
    expect(handProblems(handDef)).toEqual([])
    expect(unsupported(handDef)).toEqual([])
    expect(handProblems(resolveDefinition('lamp-off-delay').def)).toEqual([])
  })
  const cases: [what: string, k: number, f: (i: Loose) => void, message: RegExp][] = [
    ['place に知らない欄', RB, i => { i.slot = 1 }, /^tick 0 の place \[1,1,1\]: 入力 に知らない欄がある: slot$/],
    ['break に知らない欄', BREAK, i => { i.block = 'air' }, /入力 に知らない欄がある: block$/],
    ['use に hand', USE, i => { i.hand = {} }, /hand を持てるのは place と break だけ/],
    ['place の pos が範囲の外', RB, i => { i.pos = [1, 3, 1]; i.hand.on = [1, 2, 1] }, /pos が範囲の外/],
    ['place の pos が下限より小さい', RB, i => { i.pos = [-1, 1, 1] }, /pos が範囲の外/],
    ['break の pos が範囲の外', BREAK, i => { i.pos = [5, 1, 1] }, /^tick 2 の break \[5,1,1\]: pos が範囲の外/],
    ['pos が整数でない', BREAK, i => { i.pos = [0.5, 1, 1] }, /pos が整数 3 つでない/],
    ['pos が 2 つ', RB, i => { i.pos = [1, 1] }, /pos が整数 3 つでない/],
    ['place に hand が無い', RB, i => { delete i.hand }, /hand が無い/],
    ['hand が配列', RB, i => { i.hand = [] }, /hand が無い/],
    ['hand に知らない欄', RB, i => { i.hand.before = 'air' }, /hand に知らない欄がある: before/],
    ['face が無い', RB, i => { delete i.hand.face }, /hand\.face が 6 方向/],
    ['face が 6 方向でない', RB, i => { i.hand.face = 'top' }, /hand\.face が 6 方向/],
    ['face が継承した名前', RB, i => { i.hand.face = 'constructor' }, /hand\.face が 6 方向/],
    ['on が無い', RB, i => { delete i.hand.on }, /hand\.on が整数 3 つでない/],
    ['on が範囲の外', RB, i => { i.pos = [1, 0, 1]; i.hand.on = [1, -1, 1] }, /hand\.on が範囲の外/],
    ['pos が押すマスでも面の先でもない', RB, i => { i.hand.face = 'north' }, /pos が、押すマスでも、押す面の先でもない/],
    ['item が無い', RB, i => { delete i.hand.item }, /hand\.item が名前空間なし/],
    ['item に名前空間', RB, i => { i.hand.item = 'minecraft:redstone_block' }, /hand\.item が名前空間なし/],
    ['hit が 1 を超える', LEVER, i => { i.hand.hit = [0.5, 1.5, 0.5] }, /hand\.hit が 0〜1/],
    ['hit が負', LEVER, i => { i.hand.hit = [-0.1, 1, 0.5] }, /hand\.hit が 0〜1/],
    ['hit が 2 つ', LEVER, i => { i.hand.hit = [0.5, 1] }, /hand\.hit が 0〜1/],
    ['yaw が文字列', LEVER, i => { i.hand.yaw = '180' }, /hand\.yaw が数でない/],
    ['pitch が NaN', LEVER, i => { i.hand.pitch = NaN }, /hand\.pitch が数でない/],
    ['sneak が数', REFUSED, i => { i.hand.sneak = 1 }, /hand\.sneak が真偽でない/],
    ['知らない result', RB, i => { i.hand.result = 'Consume' }, /hand\.result が Success・Fail・Pass・any でない/],
    ['result が数', RB, i => { i.hand.result = 1 }, /hand\.result が Success・Fail・Pass・any でない/],
    ['block が無いのに Success', RB, i => { delete i.block }, /block が無いか、読めない/],
    ['block が無いのに any', RB, i => { delete i.block; i.hand.result = 'any' }, /block が無いか、読めない/],
    ['block が読めない', RB, i => { i.block = 'Redstone!' }, /block が無いか、読めない/],
    ['block が空気', RB, i => { i.block = 'air' }, /block が空気/],
    ['block が cave_air', RB, i => { i.block = 'cave_air' }, /block が空気/],
    ['断られるのに block (Fail)', REFUSED, i => { i.block = 'repeater' }, /断られる \(Fail\) のに block がある/],
    ['断られるのに block (Pass)', RB, i => { i.hand.result = 'Pass' }, /断られる \(Pass\) のに block がある/],
    ['break の hand が配列', BREAK, i => { i.hand = [] }, /hand がオブジェクトでない/],
    ['break の hand に知らない欄', BREAK, i => { i.hand = { on: [1, 0, 1] } }, /hand に知らない欄がある: on/],
    ['before が読めない', BREAK_AIR, i => { i.hand.before = 'Air!' }, /hand\.before が読めない/],
    ['before が数', BREAK_AIR, i => { i.hand.before = 1 }, /hand\.before が読めない/],
    ['知らない mode', BREAK_AIR, i => { i.hand.mode = 'adventure' }, /hand\.mode が creative・survival でない/],
    ['mode が数', BREAK_AIR, i => { i.hand.mode = 0 }, /hand\.mode が creative・survival でない/],
  ]
  it.each(cases)('%s', (_what, k, f, message) => {
    const got = unsupported({ ...handDef, inputs: defWith(k, f) })
    expect(got.filter(m => message.test(m)), got.join(' / ') || '(何も出ない)').toHaveLength(1)
  })
  it('後ろの手・遅い tick の手も見る', () => {
    const inputs = [...handDef.inputs, ...defWith(RB, i => { i.hand.face = 'top' }).slice(0, 1).map(i => ({ ...i, tick: 8 }))]
    expect(handProblems({ ...handDef, inputs })).toEqual(['tick 8 の place [1,1,1]: hand.face が 6 方向の名前でない'])
  })
  it.each([
    ['down', [2, 0, 1]], ['up', [2, 2, 1]], ['north', [2, 1, 0]], ['south', [2, 1, 2]], ['west', [1, 1, 1]], ['east', [3, 1, 1]],
  ])('押す面 %s の先は、その 1 マスだけ', (face, next) => {
    const at = (pos: readonly number[]) => handProblems({ ...handDef, inputs: defWith(RB, i => { i.pos = pos; i.hand.on = [2, 1, 1]; i.hand.face = face }) })
    expect(at(next as number[])).toEqual([])
    for (const other of [[2, 0, 1], [2, 2, 1], [2, 1, 0], [2, 1, 2], [1, 1, 1], [3, 1, 1]]) {
      if (other.join() !== String(next)) expect(at(other), other.join()).toHaveLength(1)
    }
  })
  it('置き換え可能なマスを押す形 (pos = on) は通る', () => {
    expect(handProblems({ ...handDef, inputs: defWith(RB, i => { i.hand.on = [1, 1, 1] }) })).toEqual([])
  })
  it('inputs が tick の昇順でない (place か break を持つ時だけ止める)', () => {
    const reversed = { ...handDef, inputs: [...handDef.inputs].reverse() }
    expect(handProblems(reversed)).toEqual(['place か break を持つ定義の inputs が、tick の昇順でない'])
    const uses: DefinitionInput[] = [{ tick: 5, pos: [0, 1, 0], action: 'use' }, { tick: 2, pos: [0, 1, 0], action: 'use' }]
    expect(handProblems({ ...handDef, inputs: uses })).toEqual([])
    // place だけ・break だけでも止める。隣どうしを比べるので、途中の 1 か所でも止まる
    const use = (tick: number): DefinitionInput => ({ tick, pos: [4, 1, 1], action: 'use' })
    for (const k of [RB, BREAK]) {
      const hand = (tick: number) => ({ ...handDef.inputs[k], tick })
      for (const bad of [[hand(5), use(2)], [use(5), hand(2)], [use(0), use(5), hand(3)], [hand(0), use(5), hand(3)], [hand(0), hand(5), hand(3)]]) {
        expect(handProblems({ ...handDef, inputs: bad }), JSON.stringify(bad.map(i => [i.tick, i.action]))).toEqual(['place か break を持つ定義の inputs が、tick の昇順でない'])
      }
      expect(handProblems({ ...handDef, inputs: [use(0), hand(5), use(5)] })).toEqual([])
    }
  })
})

describe('手元だけの定義と、sim に当てない定義', () => {
  it('見本は置ける', () => {
    expect(localOnly(handDef.inputs)).toEqual([])
    expect(localOnly(resolveDefinition('lamp-off-delay').def.inputs)).toEqual([])
  })
  it('any と survival は置けない', () => {
    expect(localOnly(defWith(RB, i => { i.hand.result = 'any' }))).toEqual(['tick 0 の place [1,1,1]: result が any の定義は置けない'])
    expect(localOnly(defWith(BREAK, i => { i.hand = { before: 'any' } }))).toEqual(['tick 2 の break [1,1,1]: before が any の定義は置けない'])
    expect(localOnly(defWith(BREAK, i => { i.hand = { mode: 'survival' } }))).toEqual(['tick 2 の break [1,1,1]: mode が survival の定義は置けない'])
    // 最初の手でなくても落とす
    expect(localOnly(defWith(LEVER, i => { i.hand.result = 'any' }))).toEqual(['tick 0 の place [4,1,1]: result が any の定義は置けない'])
    expect(localOnly(defWith(BREAK_AIR, i => { i.hand.before = 'any' }))).toEqual(['tick 2 の break [0,1,1]: before が any の定義は置けない'])
    expect(localOnly(defWith(BREAK_AIR, i => { i.hand.mode = 'survival' }))).toEqual(['tick 2 の break [0,1,1]: mode が survival の定義は置けない'])
  })
  it.each([
    'tube_coral_block', 'brain_coral_block', 'bubble_coral_block', 'fire_coral_block', 'horn_coral_block',
    'kelp', 'twisting_vines', 'weeping_vines', 'glow_berries', 'dirt_path',
  ])('断られる %s は、予約か乱数が残るので置けない (置けるなら置ける)', item => {
    for (const result of ['Fail', 'Pass', 'any']) {
      expect(localOnly(defWith(REFUSED, i => { i.hand.item = item; i.hand.result = result })).filter(m => m.includes(`(${item})`)), result).toHaveLength(1)
    }
    expect(localOnly(defWith(RB, i => { i.hand.item = item }))).toEqual([])
  })
  it('sim に当てないのは、place か、空気でない物を壊す break を持つ物だけ', () => {
    const only = (...inputs: DefinitionInput[]) => inputs
    const [rb, , refused, , use, brk, air] = handDef.inputs
    expect(outOfSim(only(use))).toBe(false)
    expect(outOfSim(only(use, rb))).toBe(true)
    expect(outOfSim(only(use, { ...rb, tick: 7 }))).toBe(true)
    expect(outOfSim(only(use, brk))).toBe(true)
    // 後ろの方の手でも数える
    for (const i of [rb, brk]) expect(outOfSim(only(...Array<DefinitionInput>(9).fill(use), refused, air, i))).toBe(true)
    expect(outOfSim(only(use, air))).toBe(false)
    expect(outOfSim(only(use, refused))).toBe(false)
    expect(outOfSim(only(use, { ...brk, hand: { before: 'cave_air' } }))).toBe(false)
    expect(outOfSim(only(use, { ...brk, hand: { before: 'any' } }))).toBe(false)
    expect(outOfSim(only(use, { ...brk, hand: { before: 'stone' } }))).toBe(true)
    // 空気を壊すだけ・断られるだけの定義は、fixture では何も見ていないので、置けない
    const alone = 'place か break があるのに、置けた place も、空気でない物を壊す break も無い (fixture では、置く・壊すを何も見ていない)'
    expect(localOnly(only(use))).toEqual([])
    expect(localOnly(only(use, refused))).toEqual([alone])
    expect(localOnly(only(use, air))).toEqual([alone])
    expect(localOnly(only(use, refused, air))).toEqual([alone])
    expect(localOnly(only(use, { ...brk, hand: { before: 'any' } }))).toContain(alone)
    expect(localOnly(only(use, brk, air))).toEqual([])
  })
})
