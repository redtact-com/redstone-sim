// ============================================================
// プレイヤーの置く (place)・壊す (break) の定義と、engine へ写す形 (#458・docs/vanilla の 04 §4.13・§4.14・§8)。
//
// 定義の inputs は、置く・壊すに、撮る側だけの欄 hand を持つ:
//   {tick, pos, action: "place", block, hand: {on, face, item, …}}
//     … pos と block は期待。置いた先のマスと、置いた直後に読み直した状態 (書いたプロパティだけを照らす)
//   {tick, pos, action: "break", hand?: {before, mode}}
//     … before は期待。壊す前の状態 (省けば、空気でないこと)
// fixture の inputs には、hand を外した残りだけを書く:
//   {tick, pos, action: "place", block}・{tick, pos, action: "break"}
// 断られた place (期待が Fail か Pass。block を持たない) は書かない。break は、クリエイティブの偽プレイヤーで壊した記録である。
//
// 写す規則はここだけに置く。撮った記録と期待が違えば、写さずに失敗にする (inputMismatch)。
// 実機の答えは必ず記録が決め、定義の期待は、書き誤りを正解にしないための照らしである。
// ============================================================

import { parseMcState } from '@redstone/sim'
import { normalizeState } from '../mc-harness/runner/generate.js'
import type { Fixture, FixtureInput } from '../../packages/sim/test/fixture-runner.js'

const FACES: Readonly<Record<string, readonly [number, number, number]>> = {
  down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
}
const RESULTS = ['Success', 'Fail', 'Pass', 'any']
const MODES = ['creative', 'survival']
const AIR = ['air', 'cave_air', 'void_air']

export interface PlaceHand {
  /** 押すマス */
  on: [number, number, number]
  /** 押す面 */
  face: string
  /** 当たりの点 (押すマスの中の位置。0〜1)。既定は押す面の中心 */
  hit?: [number, number, number]
  /** 利き手のアイテム (名前空間なし)。1 個持たせる */
  item: string
  /** 体と頭の向き。0 = 南・90 = 西・180 = 北・-90 = 東。既定は 0 */
  yaw?: number
  pitch?: number
  sneak?: boolean
  /** 期待する戻りの種類。既定は Success。any は手元の乱数だけ */
  result?: 'Success' | 'Fail' | 'Pass' | 'any'
}

export interface BreakHand {
  /** 壊す前の状態 (期待)。既定は「空気でないこと」。空気を壊すなら air と書く。any は手元の乱数だけ */
  before?: string
  /** 壊す人のモード。既定は creative。survival は手元の調べだけ */
  mode?: 'creative' | 'survival'
}

/** 定義の入力。fixture の入力に、撮る側の欄を足した物 */
export type DefinitionInput = FixtureInput & { hand?: PlaceHand | BreakHand }

/** 記録 (Inputs.java が書く 1 件) */
export type InputRecord = Record<string, unknown>

const isPlace = (i: DefinitionInput): boolean => i.action === 'place'
const isBreak = (i: DefinitionInput): boolean => i.action === 'break'
const placeHand = (i: DefinitionInput): PlaceHand => i.hand as PlaceHand
const breakHand = (i: DefinitionInput): BreakHand => (i.hand ?? {}) as BreakHand
export const hasHand = (inputs: readonly DefinitionInput[]): boolean => inputs.some(i => isPlace(i) || isBreak(i))

const isAir = (state: string): boolean => AIR.includes(parseMcState(state).name)
/** 空気を壊す期待の break か (before に空気と書いてある) */
const breaksAir = (i: DefinitionInput): boolean => {
  const before = breakHand(i).before
  return before !== undefined && before !== 'any' && isAir(before)
}
const readable = (s: unknown): s is string => {
  if (typeof s !== 'string') return false
  try { parseMcState(s); return true } catch { return false }
}

/** 書いた名前とプロパティが、状態に合うか。書いていないプロパティは照らさない */
export function fitsState(pattern: string, state: string): boolean {
  const want = parseMcState(pattern)
  const got = parseMcState(state)
  return want.name === got.name && Object.entries(want.props).every(([k, v]) => got.props[k] === v)
}

// ─── 形の検査 (起動の前) ────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isPos = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n))
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** 置く・壊すの定義の誤りを並べる。gen-datapack の unsupported が呼ぶ。持ち物とブロックの名前の組は見ない (撮る時に照らす) */
export function handProblems(def: Pick<Fixture, 'region'> & { inputs: readonly DefinitionInput[] }): string[] {
  const out: string[] = []
  const { from, to } = def.region
  const inside = (p: readonly number[]): boolean => p.every((v, i) => v >= from[i] && v <= to[i])
  for (const i of def.inputs) {
    const where = `tick ${i.tick} の ${i.action} ${JSON.stringify(i.pos)}`
    const bad = (m: string): void => { out.push(`${where}: ${m}`) }
    const unknown = (v: object, known: readonly string[], what: string): void => {
      const extra = Object.keys(v).filter(k => !known.includes(k))
      if (extra.length > 0) bad(`${what} に知らない欄がある: ${extra.join('・')}`)
    }
    if (!isPlace(i) && !isBreak(i)) {
      if ('hand' in i) bad('hand を持てるのは place と break だけ')
      continue
    }
    unknown(i, isPlace(i) ? ['tick', 'pos', 'action', 'block', 'hand'] : ['tick', 'pos', 'action', 'hand'], '入力')
    if (!isPos(i.pos)) bad('pos が整数 3 つでない')
    else if (!inside(i.pos)) bad('pos が範囲の外')
    if (isPlace(i)) {
      if (!isObject(i.hand)) { bad('hand が無い'); continue }
      const h: Record<string, unknown> = i.hand
      unknown(h, ['on', 'face', 'hit', 'item', 'yaw', 'pitch', 'sneak', 'result'], 'hand')
      const step = typeof h.face === 'string' && Object.hasOwn(FACES, h.face) ? FACES[h.face] : null
      if (!step) bad('hand.face が 6 方向の名前でない')
      if (!isPos(h.on)) bad('hand.on が整数 3 つでない')
      else if (!inside(h.on)) bad('hand.on が範囲の外')
      else if (step && !same(i.pos, h.on) && !same(i.pos, h.on.map((v, k) => v + step[k]))) bad('pos が、押すマスでも、押す面の先でもない')
      if (typeof h.item !== 'string' || !/^[a-z0-9_]+$/.test(h.item)) bad('hand.item が名前空間なしの名前でない')
      if (h.hit !== undefined && !(Array.isArray(h.hit) && h.hit.length === 3 && h.hit.every(v => isNumber(v) && v >= 0 && v <= 1))) bad('hand.hit が 0〜1 の数 3 つでない')
      for (const k of ['yaw', 'pitch']) if (h[k] !== undefined && !isNumber(h[k])) bad(`hand.${k} が数でない`)
      if (h.sneak !== undefined && typeof h.sneak !== 'boolean') bad('hand.sneak が真偽でない')
      const result = h.result === undefined ? 'Success' : h.result
      if (typeof result !== 'string' || !RESULTS.includes(result)) bad(`hand.result が ${RESULTS.join('・')} でない`)
      else if (result === 'Fail' || result === 'Pass') {
        if (i.block !== undefined) bad(`断られる (${result}) のに block がある`)
      } else if (!readable(i.block)) bad('block が無いか、読めない')
      else if (isAir(i.block)) bad('block が空気')
    } else {
      if (i.hand !== undefined && !isObject(i.hand)) { bad('hand がオブジェクトでない'); continue }
      const h: Record<string, unknown> = { ...i.hand }
      unknown(h, ['before', 'mode'], 'hand')
      if (h.before !== undefined && !readable(h.before)) bad('hand.before が読めない')
      if (h.mode !== undefined && (typeof h.mode !== 'string' || !MODES.includes(h.mode))) bad(`hand.mode が ${MODES.join('・')} でない`)
    }
  }
  // 記録は tick の順に並ぶので、書いた順が違うと、入力と記録の対応が決まらない
  if (hasHand(def.inputs) && def.inputs.some((i, k) => k > 0 && i.tick < def.inputs[k - 1].tick)) {
    out.push('place か break を持つ定義の inputs が、tick の昇順でない')
  }
  return out
}

/** 断られても予約か乱数が残る物のアイテム (docs/vanilla の 04 §4.15)。断られた place を書かない形では写せない */
const LEAVES_TRACES: ReadonlySet<string> = new Set([
  'tube_coral_block', 'brain_coral_block', 'bubble_coral_block', 'fire_coral_block', 'horn_coral_block',
  'kelp', 'twisting_vines', 'weeping_vines', 'glow_berries', 'dirt_path',
])

/** 手元で撮るのはよいが、置き場 (conformance) には入れられない所を並べる。見張りが使う */
export function localOnly(inputs: readonly DefinitionInput[]): string[] {
  const out: string[] = []
  for (const i of inputs) {
    const bad = (m: string): void => { out.push(`tick ${i.tick} の ${i.action} ${JSON.stringify(i.pos)}: ${m}`) }
    if (isPlace(i) && i.hand) {
      const { result = 'Success', item } = placeHand(i)
      if (result === 'any') bad('result が any の定義は置けない')
      if (result !== 'Success' && LEAVES_TRACES.has(item)) bad(`断られても予約か乱数が残る物 (${item}) は、断られた手を書かない形では写せない`)
    }
    if (isBreak(i)) {
      if (breakHand(i).before === 'any') bad('before が any の定義は置けない')
      if (breakHand(i).mode === 'survival') bad('mode が survival の定義は置けない')
    }
  }
  if (hasHand(inputs) && !outOfSim(inputs)) {
    out.push('place か break があるのに、置けた place も、空気でない物を壊す break も無い (fixture では、置く・壊すを何も見ていない)')
  }
  return out
}

/**
 * TS の sim に当てない物か。置けた place か、空気でない物を壊す break を持つ物だけである。
 * 断られた place (fixture に出ない) と、空気を壊す break は数えない。数えると、ふつうの物に 1 行足すだけで、sim の照らしが外れる
 */
export function outOfSim(inputs: readonly DefinitionInput[]): boolean {
  return inputs.some(i => (isPlace(i) && i.block !== undefined) || (isBreak(i) && breakHand(i).before !== 'any' && !breaksAir(i)))
}

// ─── 写す ─────────────────────────────────────────────────────────

/**
 * 定義の inputs を、fixture の inputs に写す。
 * 記録を渡せば、block は記録の状態 (全部のプロパティ) になり、断られた place は消える。渡さなければ定義の期待だけで写す
 * (見張りが使う。置き場の定義は block を全部のプロパティまで書くので、記録から写した物と 1 字まで同じになる)
 */
export function engineInputs(inputs: readonly DefinitionInput[], records?: readonly InputRecord[]): FixtureInput[] {
  return inputs.flatMap((i, k): FixtureInput[] => {
    if (isPlace(i)) {
      const r = records?.[k]
      const block = !records ? i.block : r?.result === 'Success' ? normalizeState(String(r.block)) : undefined
      return block === undefined ? [] : [{ tick: i.tick, pos: i.pos, action: 'place', block }]
    }
    if (isBreak(i)) return [{ tick: i.tick, pos: i.pos, action: 'break' }]
    return [i]
  })
}

/** 撮った記録が、定義の期待と違う所を並べる。空でなければ写さない */
export function inputMismatch(inputs: readonly DefinitionInput[], records: readonly InputRecord[]): string[] {
  if (!hasHand(inputs)) return []
  if (!same(inputs.map(i => [i.tick, i.action, i.pos]), records.map(r => [r.tick, r.action, r.pos]))) {
    return ['入力の記録の数か並びが、定義と違う']
  }
  return inputs.flatMap((i, k) => {
    const found = isPlace(i) ? placeMismatch(i, records[k]) : isBreak(i) ? breakMismatch(i, records[k]) : []
    return found.map(m => `tick ${i.tick} の ${i.action} ${JSON.stringify(i.pos)}: ${m}`)
  })
}

function placeMismatch(i: DefinitionInput, r: InputRecord): string[] {
  const out: string[] = []
  const want = placeHand(i).result ?? 'Success'
  // 無い記録は「変わった」「空気でない」と読めてしまうので、照らす前に止める
  if (typeof r.before !== 'string' || typeof r.block !== 'string') return ['前か後の状態の記録が無い']
  const block = r.block
  if (want === 'any' ? !['Success', 'Fail', 'Pass'].includes(String(r.result)) : r.result !== want) out.push(`戻りが ${String(r.result)} (${want} のはず)`)
  if (r.pressedEmpty !== false) out.push(`押したマス ${String(r.pressed)} の輪郭の形が空 (実機の操作では押せない)`)
  if (!same(r.target, i.pos)) out.push(`置いた先のマスが ${JSON.stringify(r.target)}`)
  if (r.result !== 'Success') {
    if (r.before !== r.block) out.push(`断られたのに、置いた先が ${String(r.before)} から ${block} に変わった`)
    return out
  }
  if (r.handEmpty !== true) out.push('戻りは Success だが、手の物が減っていない (押したブロックの「使う」が先に効いた。しゃがむか、use で書く)')
  if (r.before === r.block) out.push(`戻りは Success だが、置いた先が ${block} のまま (押したブロックが手の物を取り込んだか、置いた物がその場で消えた)`)
  if (i.block !== undefined && !fitsState(i.block, block)) out.push(`読み直した状態が ${normalizeState(block)} (${i.block} のはず)`)
  return out
}

function breakMismatch(i: DefinitionInput, r: InputRecord): string[] {
  const out: string[] = []
  const { before, mode = 'creative' } = breakHand(i)
  if (typeof r.before !== 'string' || typeof r.block !== 'string') return ['前か後の状態の記録が無い']
  const got = r.before
  if (r.mode !== mode) out.push(`壊した人のモードが ${String(r.mode)} (${mode} のはず)`)
  if (r.result !== true) out.push(`壊すの戻りが ${String(r.result)}`)
  else if (!isAir(got) && r.block === got) out.push(`壊した後も ${normalizeState(got)} のまま (水と溶岩は、壊しても何も起きない)`)
  if (before === undefined) {
    if (isAir(got)) out.push(`壊す前が ${normalizeState(got)} (空気を壊すなら before: "air" と書く)`)
  } else if (before !== 'any' && !fitsState(before, got)) {
    out.push(`壊す前が ${normalizeState(got)} (${before} のはず)`)
  }
  return out
}
