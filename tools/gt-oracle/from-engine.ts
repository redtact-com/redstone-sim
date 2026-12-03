// ============================================================
// redstone-engine の rse gen が出す手順を、26.3 のオラクルの定義へ写す (#458・PR #460 の方針 §6)。
//
//   npx tsx tools/gt-oracle/from-engine.ts <手順のフォルダ> <定義のフォルダ>
//   npx tsx tools/gt-oracle/from-engine.ts --fill <run のフォルダ> <定義のフォルダ> [名前 ...]
//
// 写す形の約束は redstone-engine の docs/random-circuits.md §1 が正 (手順の 6 つの欄・呼ぶ形・終了コード)。
// 1 つ目の形は、手順を 1 本ずつ写す。place に hand (押すマス・押す面・持ち物・yaw・しゃがむ・result: any) を足し、
// break に hand.before: any を足し、use はそのまま、mcVersion を足す。写した定義は run.sh --dir で撮る (置き場には置けない)。
// 2 つ目の形 (埋める出し方) は、撮った run から、result を Success に、block と before を記録の全部の値に埋めた定義を書く。
// 置き場に入れる時と、手で書いた定義を埋める時に使う。
//
// 手順を読むのは名前と欄だけで、name の形と ticks の値は見ない (縮める台本が -cut・-full・-rN-M の名前と短い ticks を渡す)。
// ============================================================

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseMcState } from '@redstone/sim'
import { normalizeState } from '../mc-harness/runner/generate.js'
import { unsupported, type Definition, type PlanFixture } from './gen-datapack.js'
import type { BreakHand, DefinitionInput, PlaceHand } from './hand.js'
import { resultProblems } from './place-fixture.js'
import { readRun } from './to-fixture.js'

export const USAGE = [
  '使い方: npx tsx tools/gt-oracle/from-engine.ts <手順のフォルダ> <定義のフォルダ>',
  '        npx tsx tools/gt-oracle/from-engine.ts --fill <run のフォルダ> <定義のフォルダ> [名前 ...]',
].join('\n')

/** 写す版。手順は版を持たない (26.3 の記録でないため) ので、写す側が足す */
export const MC_VERSION = '26.3'

/** 手順の欄。この 6 つだけで、ほかの欄があれば写さない */
const PROCEDURE_KEYS = ['name', 'description', 'ticks', 'region', 'blocks', 'inputs']

type Pos = [number, number, number]
const STEP: Readonly<Record<string, Pos>> = {
  north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
}
const OPPOSITE: Readonly<Record<string, string>> = { north: 'south', south: 'north', west: 'east', east: 'west' }
/** 体の向き。0 = 南・90 = 西・180 = 北・-90 = 東 (hand.ts の yaw) */
const YAW: Readonly<Record<string, number>> = { south: 0, west: 90, north: 180, east: -90 }

/** 床に置くだけで、向きを持たない物。持ち物の名前 */
const PLAIN: Readonly<Record<string, string>> = {
  redstone_wire: 'redstone', redstone_lamp: 'redstone_lamp', redstone_block: 'redstone_block', stone: 'stone', copper_bulb: 'copper_bulb',
}
const DIODES = new Set(['repeater', 'comparator'])
const ATTACHED = new Set(['lever', 'stone_button', 'oak_button'])

const add = (a: readonly number[], b: readonly number[]): Pos => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: readonly number[], b: readonly number[]): Pos => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * 置く手 1 つを、定義の block と hand に写す (方針 §6 の表)。写せなければ理由の字を返す。
 * 読み直しで決まる値 (lit・locked・ダストの形と power・銅の電球の powered) は読まずに落とす
 */
export function placeOf(pos: Pos, block: string): { block: string; hand: PlaceHand } | string {
  let parsed: ReturnType<typeof parseMcState>
  try { parsed = parseMcState(block) } catch { return `読めない状態 ${block}` }
  const { name, props } = parsed
  const below = add(pos, [0, -1, 0])
  const tail = { sneak: true, result: 'any' } as const
  if (Object.hasOwn(PLAIN, name)) {
    return { block: name, hand: { on: below, face: 'up', item: PLAIN[name], yaw: 0, ...tail } }
  }
  const facing = props.facing
  if (!Object.hasOwn(STEP, facing ?? '')) return `${name} の facing が東西南北でない (${block})`
  if (props.powered === 'true') return `${name} の powered が true (アイテムで置いた直後にはならない)`
  if (DIODES.has(name)) {
    if (name === 'repeater' && props.delay !== undefined && props.delay !== '1') return `repeater の delay が 1 でない (${props.delay})`
    if (name === 'comparator' && props.mode !== undefined && props.mode !== 'compare') return `comparator の mode が compare でない (${props.mode})`
    // ダイオードの facing は、置く人の向きの逆
    return { block: `${name}[facing=${facing}]`, hand: { on: below, face: 'up', item: name, yaw: YAW[OPPOSITE[facing]], ...tail } }
  }
  if (ATTACHED.has(name)) {
    const written = `${name}[face=${props.face},facing=${facing}]`
    switch (props.face) {
      case 'floor': return { block: written, hand: { on: below, face: 'up', item: name, yaw: YAW[facing], ...tail } }
      case 'ceiling': return { block: written, hand: { on: add(pos, [0, 1, 0]), face: 'down', item: name, yaw: YAW[facing], ...tail } }
      // 壁付きは、facing の逆の隣の、facing の面を押す。向きは押す面で決まるので、yaw (0) は効かない
      case 'wall': return { block: written, hand: { on: sub(pos, STEP[facing]), face: facing, item: name, yaw: 0, ...tail } }
      default: return `${name} の face が floor・wall・ceiling でない (${block})`
    }
  }
  return `表に無いブロック ${name}`
}

/** 手順 1 本を定義に写す。写せなければ理由を並べる */
export function fromProcedure(proc: unknown, fileName: string): { def: Definition } | { reasons: string[] } {
  if (!isObject(proc)) return { reasons: ['JSON のオブジェクトでない'] }
  const keys = Object.keys(proc)
  const extra = keys.filter(k => !PROCEDURE_KEYS.includes(k))
  const missing = PROCEDURE_KEYS.filter(k => !keys.includes(k))
  if (extra.length > 0 || missing.length > 0) {
    return { reasons: [[extra.length > 0 ? `手順に無いはずの欄 ${extra.join('・')}` : '', missing.length > 0 ? `欄が無い ${missing.join('・')}` : ''].filter(Boolean).join('・')] }
  }
  if (proc.name !== fileName) return { reasons: [`name が ${JSON.stringify(proc.name)} で、ファイルの名前と違う`] }
  if (!Array.isArray(proc.inputs)) return { reasons: ['inputs が配列でない'] }
  const reasons: string[] = []
  const inputs: DefinitionInput[] = []
  for (const raw of proc.inputs as unknown[]) {
    if (!isObject(raw)) { reasons.push('入力がオブジェクトでない'); continue }
    const where = `tick ${String(raw.tick)} の ${String(raw.action)} ${JSON.stringify(raw.pos)}`
    const want = raw.action === 'place' ? ['tick', 'pos', 'action', 'block'] : ['tick', 'pos', 'action']
    if (!['place', 'break', 'use'].includes(String(raw.action))) { reasons.push(`${where}: 写さない action`); continue }
    if (Object.keys(raw).join() !== want.join()) { reasons.push(`${where}: 欄が ${Object.keys(raw).join('・')} (${want.join('・')} のはず)`); continue }
    const { tick, pos } = raw as { tick: number; pos: Pos }
    if (raw.action === 'use') inputs.push({ tick, pos, action: 'use' })
    else if (raw.action === 'break') inputs.push({ tick, pos, action: 'break', hand: { before: 'any' } })
    else {
      const placed = typeof raw.block === 'string' ? placeOf(pos, raw.block) : 'block が字でない'
      if (typeof placed === 'string') reasons.push(`${where}: ${placed}`)
      else inputs.push({ tick, pos, action: 'place', block: placed.block, hand: placed.hand })
    }
  }
  if (reasons.length > 0) return { reasons }
  const def = {
    name: proc.name, description: proc.description, mcVersion: MC_VERSION, ticks: proc.ticks, region: proc.region, blocks: proc.blocks, inputs,
  } as Definition
  // 押すマスが範囲の外・tick の昇順でない、など。撮る前に止まる物は、ここで写さない
  const shape = unsupported(def)
  if (shape.length > 0) return { reasons: shape }
  return { def }
}

export interface FromEngineResult {
  /** 0 = 全部写した・1 = 写さなかった本がある・2 = 引数の誤り */
  code: 0 | 1 | 2
  /** 標準出力の行 (本数) */
  out: string[]
  /** 標準エラーの行 (写さなかった本は `名前: 理由` の 1 行ずつ) */
  err: string[]
  /** 書いた定義の名前 */
  written: string[]
}

const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory()
/** 定義の字。1 本 1 ファイル */
export const definitionText = (def: Definition): string => JSON.stringify(def, null, 2) + '\n'

/**
 * 手順のフォルダを定義のフォルダへ写す。同じ名前の定義は書き直す (流し直しで止まらないため。replay.ts は定義のフォルダを先に作ってから呼ぶ)。
 * 写さなかった本と手順の無い名前の前の定義は消さない。手順か道具を変えて流し直す時は、空の定義のフォルダへ写す
 * (replay.ts なら束を作り直す。<束>/F も残るため)
 */
export function copyProcedures(procDir: string, defDir: string): FromEngineResult {
  if (!isDir(procDir)) return { code: 2, out: [], err: [USAGE, `手順のフォルダが無い: ${procDir}`], written: [] }
  if (existsSync(defDir) && !isDir(defDir)) return { code: 2, out: [], err: [USAGE, `定義のフォルダがフォルダでない: ${defDir}`], written: [] }
  const files = readdirSync(procDir).filter(f => f.endsWith('.json')).sort()
  if (files.length === 0) return { code: 2, out: [], err: [USAGE, `手順のフォルダに手順が無い: ${procDir}`], written: [] }
  // 同じフォルダへ写すと、手順を定義で上書きする (束の P は出し直さない)
  if (existsSync(defDir) && realpathSync(defDir) === realpathSync(procDir)) return { code: 2, out: [], err: [USAGE, `手順のフォルダと定義のフォルダが同じ: ${defDir}`], written: [] }
  mkdirSync(defDir, { recursive: true })
  const err: string[] = []
  const written: string[] = []
  const count = new Map<string, number>()
  for (const f of files) {
    const name = f.slice(0, -'.json'.length)
    let proc: unknown
    try { proc = JSON.parse(readFileSync(join(procDir, f), 'utf-8')) } catch { proc = undefined }
    let r: ReturnType<typeof fromProcedure>
    // 壊れた手順 (pos が null など) で例外になっても、その 1 本だけを写さずに続ける
    try { r = proc === undefined ? { reasons: ['JSON が読めない'] } : fromProcedure(proc, name) } catch (e) {
      r = { reasons: [`写せない形 (${e instanceof Error ? `${e.name}: ${e.message}` : String(e)})`] }
    }
    if ('reasons' in r) {
      // 1 本 1 行 (縮める台本の reasonsFrom は、行の頭の名前で拾う)
      err.push(`${name}: ${r.reasons.join(' / ')}`.replace(/\s*\n\s*/g, ' '))
      // 本数は、理由の頭 (座標と状態を除いた字) で数える
      for (const k of new Set(r.reasons.map(reasonKind))) count.set(k, (count.get(k) ?? 0) + 1)
      continue
    }
    writeFileSync(join(defDir, `${name}.json`), definitionText(r.def))
    written.push(name)
  }
  const out = [`${files.length} 本のうち、写した ${written.length} 本・写さなかった ${files.length - written.length} 本`]
  for (const [k, n] of [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) out.push(`  ${n} 本: ${k}`)
  return { code: written.length === files.length ? 0 : 1, out, err, written }
}

/** 理由の字から、座標・tick・状態の字を除いた頭 */
const reasonKind = (r: string): string => r.replace(/^tick \S+ の \S+ \S+: /, '').replace(/ \(.*\)$/, '').replace(/ [a-z0-9_:]+\[[^\]]*\]$/, '')

// ─── 埋める出し方 ──────────────────────────────────────────────────

const HAND_ORDER = ['on', 'face', 'item', 'hit', 'yaw', 'pitch', 'sneak', 'result', 'before', 'mode']
/** hand の欄を README の表の順に並べる。表に無い欄は捨てずに後ろへ残す */
const ordered = <T extends object>(hand: T): T => {
  const h = hand as Record<string, unknown>
  const keys = [...HAND_ORDER.filter(k => k in h), ...Object.keys(h).filter(k => !HAND_ORDER.includes(k))]
  return Object.fromEntries(keys.map(k => [k, h[k]])) as T
}

/**
 * 撮った 1 本から、期待を埋めた定義を作る。place は result を Success に、block を読み直した状態の全部の値に、
 * break は before を壊す前の状態の全部の値にする。use とコマンドはそのまま。
 * 撮れていない・記録が定義の期待と違う・断られた手がある時は、理由を返す
 */
export function fillDefinition(def: PlanFixture, result: Parameters<typeof resultProblems>[1], summary: Parameters<typeof resultProblems>[2]): { def: Definition } | { reasons: string[] } {
  const problems = resultProblems(def, result, summary).map(p => p.replace(`${def.name}: `, ''))
  if (!result) return { reasons: problems.length > 0 ? problems : ['結果が無い'] }
  const records = result.inputs
  // 記録の数と並びが定義と同じ時だけ、記録を手と対にできる。ほかの理由があっても、断られた手を一緒に出す
  const key = (x: { tick?: unknown; action?: unknown; pos?: unknown }): string => JSON.stringify([x.tick, x.action, x.pos])
  const aligned = records.length === def.inputs.length && def.inputs.every((i, k) => key(i) === key(records[k]))
  const refused = !aligned ? [] : def.inputs.flatMap((i, k) => (i.action === 'place' && records[k].result !== 'Success'
    ? [`tick ${i.tick} の place ${JSON.stringify(i.pos)} が断られた (${String(records[k].result)})。断られた手を落としてから撮り直す`] : []))
  const reasons = [...problems, ...refused]
  if (!aligned && problems.length === 0) reasons.push('入力の記録の数か並びが、定義と違う')
  if (reasons.length > 0) return { reasons }
  const inputs = def.inputs.map((i, k): DefinitionInput => {
    const r = records[k]
    if (i.action === 'place') {
      return { tick: i.tick, pos: i.pos, action: 'place', block: normalizeState(String(r.block)), hand: ordered({ ...(i.hand as PlaceHand), result: 'Success' as const }) }
    }
    if (i.action === 'break') {
      return { tick: i.tick, pos: i.pos, action: 'break', hand: ordered({ ...(i.hand as BreakHand | undefined), before: normalizeState(String(r.before)) }) }
    }
    return i
  })
  const { source: _source, ...rest } = def
  return { def: { ...rest, mcVersion: result.mc, inputs } as Definition }
}

/** run の定義を埋めて書く。1 本でも埋められない物があれば、何も書かずに止まる。同じ名前の定義があっても止まる */
export function fillRun(runDir: string, defDir: string, names: readonly string[] = []): FromEngineResult {
  if (!isDir(runDir) || !existsSync(join(runDir, 'plan.json'))) return { code: 2, out: [], err: [USAGE, `run のフォルダ (plan.json) が無い: ${runDir}`], written: [] }
  if (existsSync(defDir) && !isDir(defDir)) return { code: 2, out: [], err: [USAGE, `定義のフォルダがフォルダでない: ${defDir}`], written: [] }
  const { plan, summary, results } = readRun(runDir)
  const planned = new Map(plan.fixtures.map(f => [f.name, f]))
  const unknown = names.filter(n => !planned.has(n))
  if (unknown.length > 0) return { code: 2, out: [], err: [USAGE, `run の計画に無い名前: ${unknown.join('・')}`], written: [] }
  const picked = names.length > 0 ? names.map(n => planned.get(n)!) : plan.fixtures
  const err: string[] = []
  const filled: Definition[] = []
  for (const def of picked) {
    const r = fillDefinition(def, results.get(def.name), summary)
    if ('reasons' in r) err.push(`${def.name}: ${r.reasons.join(' / ')}`.replace(/\s*\n\s*/g, ' '))
    else if (existsSync(join(defDir, `${def.name}.json`))) err.push(`${def.name}: 同じ名前の定義がもうある (書き直さない)`)
    else filled.push(r.def)
  }
  if (err.length > 0) return { code: 1, out: [`${picked.length} 本のうち ${err.length} 本を埋められない。何も書いていない`], err, written: [] }
  mkdirSync(defDir, { recursive: true })
  for (const def of filled) writeFileSync(join(defDir, `${def.name}.json`), definitionText(def))
  return { code: 0, out: [`${filled.length} 本を埋めて書いた`], err: [], written: filled.map(d => d.name) }
}

export function run(args: readonly string[]): FromEngineResult {
  if (args[0] === '--fill') {
    const [, runDir, defDir, ...names] = args
    if (!runDir || !defDir || [runDir, defDir, ...names].some(a => a.startsWith('--'))) return { code: 2, out: [], err: [USAGE], written: [] }
    return fillRun(runDir, defDir, names)
  }
  if (args.length !== 2 || args.some(a => a.startsWith('--'))) return { code: 2, out: [], err: [USAGE], written: [] }
  return copyProcedures(args[0], args[1])
}

/** 命令として呼ばれたか。リンクを通した道筋で呼んでも真にする (偽だと、何もせずに終了コード 0 で終わる) */
function isMain(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  const r = run(process.argv.slice(2))
  for (const l of r.out) console.log(l)
  for (const l of r.err) console.error(l)
  process.exit(r.code)
}
