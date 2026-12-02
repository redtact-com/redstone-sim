// ============================================================
// オラクルの結果 (results/<名前>.json) を、今の fixture の形式に写す (docs/research/18 §4.1 の 5・§7)。
//
// 使い方: npx tsx tools/gt-oracle/to-fixture.ts --run <作業フォルダ>
//   <作業フォルダ>/fixtures/<名前>.json に書く。**手元で見るための物で、コミットしない**。
//   conformance/<版>/ に置くのは place-fixture.ts で、ここが書いた物は使わず、結果と計画から作り直す
//
// 写し方は今のハーネスの generate.ts の後半と同じで、関数もそのまま使う:
//   - 実機の文字列を書く形にそろえる (名前空間を外してキーを並べる。材質は畳まない)
//   - settle 照合: 定義の blocks と tick -1 を、両側を canonicalize して比べる
//   - expect: tick 0 の基準を定義の blocks にして、tick ごとの差分を並べる
// 版と採取系 (R18 §7.1):
//   - mcVersion と generated.mc に、jar から読んだ版 (26.3) を書く
//   - generated.carpet は "none"。generated.oracle に採取系の名前と採取系の commit を書く。
//     commit と日時は run.sh が最初に決めた物 (provenance.json) を読むだけで、ここでは決めない
//   - startGameTime (R18 §7.2) に、tick -1 を撮った時点の gameTime を書く。tick -1 と tick 0 は同じ gameTime で撮る
//   - 置く・壊す (place・break) は、撮った記録と定義の期待を照らしてから、撮る側の欄 hand を外して写す (hand.ts)。
//     断られた place は書かない
//   - skipUntil・skipReason は写さない。1.21.1 の TS の事情で、26.3 の正解に関係が無い
// 予約の列 (R18 §7.2 の queue。読み方は conformance/26.3/README.md):
//   - ここが書く物は、いつも queue と orderTotal を持つ (conformance に持たせるかは、置く道具が一覧の名前で決める)。
//     queue を読まない実行器に当てる時は、読む側で 2 つを外す
//   - 結果の番号は生の値なので、基準 (初めて空でなくなった列の最小の番号) を引いて書く。生の値は撮るたびに変わる
// ============================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildExpect, fixtureBlocks, normalizeState, settleMismatches, type SettleMismatch,
} from '../mc-harness/runner/generate.js'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'
import type { FixtureQueueEntry, FixtureQueueTick } from '../../packages/sim/src/fixture-driver.js'
import type { Plan, PlanFixture } from './gen-datapack.js'
import { engineInputs, inputMismatch } from './hand.js'
import { commitLabel, readProvenance } from './provenance.js'

/** Driver.java が書く 1 tick 分 */
export interface OracleSnapshot {
  tick: number
  gameTime: number
  /** 'x,y,z' → 名前空間つきの blockstate (空気は持たない) */
  blocks: Record<string, string>
  /** 予約の列。名前は名前空間つき、番号は生の値、並びに意味は無い */
  queue?: FixtureQueueEntry[]
  /** ディメンション全体の予約の件数 (ブロックと流体の和) */
  levelTicks?: number
  /** 読み込んだまま展開していない予約の件数 */
  packedTicks?: number
}

/** Driver.java が書く 1 本分 (results/<名前>.json) */
export interface OracleResult {
  name: string
  oracle: string
  mc: string
  dataVersion: number
  placedGameTime: number
  startGameTime: number
  /** 予約順のカウンターの読み (tick -1 の列を読む前・最後の tick の列を読んだ後)。読むと 1 進む */
  counterStart?: number
  counterEnd?: number
  chunkWaitTicks: number
  chunkWaitMs: number
  wallMs: number
  inputs: Record<string, unknown>[]
  ticks: OracleSnapshot[]
  error?: string
}

/** Driver.java が書く 1 回分 (results/_run.json) */
export interface OracleRunSummary {
  oracle: string
  mc: string
  dataVersion: number
  bootMs: number
  driveMs: number
  enabledFeatures: string[]
  gameRules: Record<string, boolean | number>
  fixtures: { name: string; ok: boolean; wallMs: number; chunkWaitTicks: number; chunkWaitMs: number; error?: string }[]
  error?: string
}

/** 26.3 の fixture。今の Fixture の任意の欄のうち、採取系の欄と startGameTime を必ず持つもの */
export type OracleFixture = Fixture & {
  startGameTime: number
  generated: {
    at: string
    mc: string
    carpet: 'none'
    oracle: { name: string; commit: string; dataVersion: number }
  }
}

/** 定義が持ってよい欄。ここに無い欄は、黙って落とさずに止まる */
const DEFINITION_KEYS = new Set([
  'name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs',
  // 写さない欄: source は計画が足した物、expect は定義の空の配列、skip は 1.21.1 の TS の事情
  'source', 'expect', 'skipUntil', 'skipReason',
])

export interface ToFixtureResult {
  fixture: OracleFixture
  /** settle 照合で食い違った座標 (空なら一致) */
  settle: SettleMismatch[]
}

/** 結果の文字列を書く形にそろえる (名前空間を外してキーを並べる) */
export function normalizeSnapshots(ticks: readonly OracleSnapshot[]): { tick: number; blocks: Record<string, string> }[] {
  return ticks.map(t => ({
    tick: t.tick,
    blocks: Object.fromEntries(Object.entries(t.blocks).map(([k, v]) => [k, normalizeState(v)])),
  }))
}

// ─── 予約の列 ─────────────────────────────────────────────────────

/** 1 つの列の中での鍵。ブロックと流体は名前が同じでも別の予約 (水の上の泡柱の確認と、水の流れ。docs/vanilla/16 §2.7) */
export const queueKey = (e: FixtureQueueEntry): string =>
  `${e.pos.join(',')} の ${e.block !== undefined ? `block ${e.block}` : `fluid ${e.fluid}`}`

/** 書く並び。発火の順 (同じ tick では、ブロックを全部回してから流体を回す) */
export const byFiring = (a: FixtureQueueEntry, b: FixtureQueueEntry): number =>
  a.delay - b.delay || Number(a.fluid !== undefined) - Number(b.fluid !== undefined) || a.priority - b.priority || a.order - b.order

/** 結果の予約の列を fixture の形に写す。tick ごとの列が無い結果は、空の列と取り違えないように断る */
export function queueOf(result: OracleResult): FixtureQueueTick[] {
  let base: number | null = null
  const out: FixtureQueueTick[] = []
  for (const t of result.ticks) {
    if (!t.queue) throw new Error(`${result.name}: tick ${t.tick} の予約の列が結果に無い`)
    if (t.tick < 0 || t.queue.length === 0) continue
    base ??= Math.min(...t.queue.map(e => e.order))
    const entries = t.queue.map(e => ({
      pos: e.pos,
      ...(e.block !== undefined ? { block: normalizeState(e.block) } : { fluid: normalizeState(e.fluid!) }),
      delay: e.delay,
      priority: e.priority,
      order: e.order - base!,
    }))
    out.push({ tick: t.tick, entries: entries.sort(byFiring) })
  }
  return out
}

/** fixture 1 本で使った番号の数。1 回目の読みが 1 つ使うので、その分を引く */
export function orderTotalOf(result: OracleResult): number {
  if (result.counterStart === undefined || result.counterEnd === undefined) throw new Error(`${result.name}: 予約順のカウンターの読みが結果に無い`)
  return result.counterEnd - result.counterStart - 1
}

/** 列の崩れ。見張り (committed.ts) と queueProblems が同じ物を使う */
export interface QueueIssue { tick: number; message: string }

/** 列 1 つずつの崩れ: 鍵と番号の重なり・残り遅延と優先度と番号の範囲 */
export function columnIssues(queue: readonly FixtureQueueTick[]): QueueIssue[] {
  const out: QueueIssue[] = []
  for (const { tick, entries } of queue) {
    const keys = new Set<string>()
    const orders = new Set<number>()
    for (const e of entries) {
      const key = queueKey(e)
      if (keys.has(key)) out.push({ tick, message: `${key} の予約が 2 つある` })
      if (orders.has(e.order)) out.push({ tick, message: `${key} の番号 ${e.order} が重なる` })
      keys.add(key)
      orders.add(e.order)
      if (!Number.isInteger(e.delay) || e.delay < 1 || e.delay > 0x7fffffff) out.push({ tick, message: `${key} の残り遅延が ${e.delay} (1 以上の 32 ビットの整数のはず)` })
      if (!Number.isInteger(e.priority) || Math.abs(e.priority) > 3) out.push({ tick, message: `${key} の優先度が ${e.priority} (-3〜3 のはず)` })
      if (!Number.isSafeInteger(e.order) || e.order < 0) out.push({ tick, message: `${key} の番号が ${e.order} (0 以上の整数のはず)` })
    }
  }
  return out
}

/**
 * 列どうしの続き方の崩れ。予約は消えるまで同じ番号・同じ優先度のまま残り遅延だけが 1 ずつ減り、
 * 新しい予約の番号は、前に出た全部より大きい (docs/vanilla/02 §3.6・§4.2)
 */
export function chainIssues(queue: readonly FixtureQueueTick[], ticks: number): QueueIssue[] {
  const out: QueueIssue[] = []
  const at = new Map(queue.map(q => [q.tick, new Map(q.entries.map(e => [queueKey(e), e]))]))
  let max = -1
  for (let t = 0; t <= ticks; t++) {
    const now = at.get(t) ?? new Map<string, FixtureQueueEntry>()
    const before = at.get(t - 1) ?? new Map<string, FixtureQueueEntry>()
    for (const [key, e] of before) {
      const next = now.get(key)
      if (e.delay >= 2) {
        if (!next || next.delay !== e.delay - 1 || next.priority !== e.priority || next.order !== e.order) {
          out.push({ tick: t, message: `${key} (残り ${e.delay}・優先度 ${e.priority}・番号 ${e.order}) が、次の tick に 1 減って続いていない` })
        }
      } else if (next?.order === e.order) {
        out.push({ tick: t, message: `${key} (番号 ${e.order}) が、走ったはずの tick に残っている` })
      }
    }
    const fresh = [...now].filter(([key, e]) => before.get(key)?.order !== e.order)
    for (const [key, e] of fresh) {
      if (e.order <= max) out.push({ tick: t, message: `${key} は新しい予約なのに、番号 ${e.order} が前に出た ${max} より大きくない` })
    }
    max = Math.max(max, ...fresh.map(([, e]) => e.order))
  }
  return out
}

/**
 * 結果の予約の列が、正解として使えるか。使えない理由を並べる (空なら使える)。
 * queue を conformance に書かない物にも当てる。前の 1 本の残りや、背後で動いた物が混ざれば、盤面も疑わしい
 */
export function queueProblems(def: Pick<PlanFixture, 'name' | 'ticks' | 'region'>, result: OracleResult): string[] {
  const out: string[] = []
  const bad = (m: string) => { out.push(`${def.name}: ${m}`) }
  const show = (entries: readonly FixtureQueueEntry[]) => entries.map(e => `${queueKey(e)} (残り ${e.delay})`).join('・')
  for (const t of result.ticks) {
    const absent = (['queue', 'levelTicks', 'packedTicks'] as const).filter(k => t[k] === undefined)
    if (absent.length > 0) bad(`tick ${t.tick} に ${absent.join('・')} の欄が無い`)
  }
  const counters = (['counterStart', 'counterEnd'] as const).filter(k => result[k] === undefined)
  if (counters.length > 0) bad(`予約順のカウンターの読み ${counters.join('・')} が無い`)
  if (out.length > 0) return out

  const settled = result.ticks.find(t => t.tick === -1)
  // 読む側は、予約の無い初めの盤面から始める。空でない物は、読む側が再現できない
  if (!settled || settled.queue!.length > 0 || settled.levelTicks !== 0) {
    bad(`tick -1 の列が空でない (前の 1 本の残りか、settle が積んだ物): 全体で ${settled?.levelTicks ?? '-'} 件・読んだ物 ${show(settled?.queue ?? []) || 'なし'}`)
  }
  const first = (what: string, hit: OracleSnapshot | undefined, m: (t: OracleSnapshot) => string) => {
    if (hit) bad(`${what} (最初は tick ${hit.tick}: ${m(hit)})`)
  }
  first('ディメンション全体の予約の件数が、読んだ件数と違う', result.ticks.find(t => t.levelTicks !== t.queue!.length),
    t => `全体 ${t.levelTicks}・読んだ ${t.queue!.length}`)
  first('展開していない予約がある', result.ticks.find(t => t.packedTicks !== 0), t => `${t.packedTicks} 件`)
  const { from, to } = def.region
  const outside = (e: FixtureQueueEntry) => e.pos.some((v, i) => v < Math.min(from[i], to[i]) || v > Math.max(from[i], to[i]))
  first('範囲の外の予約がある', result.ticks.find(t => t.queue!.some(outside)), t => show(t.queue!.filter(outside)))

  let queue: FixtureQueueTick[]
  try { queue = queueOf(result) } catch (e) {
    bad(`予約の列を写せない: ${e instanceof Error ? e.message : String(e)}`)
    return out
  }
  for (const issues of [columnIssues(queue), chainIssues(queue, def.ticks)]) {
    if (issues.length > 0) bad(`予約の列が崩れている (tick ${issues[0].tick}): ${issues[0].message}${issues.length > 1 ? ` (ほか ${issues.length - 1} 件)` : ''}`)
  }
  // 両端の検査。tick -1 から先に、この fixture のほかに番号を使った物が無いか
  const orders = result.ticks.flatMap(t => t.queue!.map(e => e.order))
  if (orders.length > 0 ? Math.min(...orders) !== result.counterStart! + 1 : orderTotalOf(result) !== 0) {
    bad(`背後で予約順の番号を使う物がある (カウンターは ${result.counterStart} から ${result.counterEnd}・最初の予約の番号は ${orders.length > 0 ? Math.min(...orders) : 'なし'})`)
  }
  return out
}

/** 2 つの列の、最初に違う tick と鍵。同じなら null */
export function firstQueueDiff(a: readonly FixtureQueueTick[], b: readonly FixtureQueueTick[]): { tick: number; key: string; a: string; b: string } | null {
  const show = (e: FixtureQueueEntry | undefined) => (e ? `残り ${e.delay}・優先度 ${e.priority}・番号 ${e.order}` : 'なし')
  const columns = (q: readonly FixtureQueueTick[]) => new Map(q.map(t => [t.tick, new Map(t.entries.map(e => [queueKey(e), e]))]))
  const ca = columns(a)
  const cb = columns(b)
  for (const tick of [...new Set([...ca.keys(), ...cb.keys()])].sort((x, y) => x - y)) {
    for (const key of [...new Set([...(ca.get(tick)?.keys() ?? []), ...(cb.get(tick)?.keys() ?? [])])].sort()) {
      const [x, y] = [show(ca.get(tick)?.get(key)), show(cb.get(tick)?.get(key))]
      if (x !== y) return { tick, key, a: x, b: y }
    }
  }
  return null
}

export function resultToFixture(
  def: PlanFixture, result: OracleResult, meta: { at: string; commit: string },
): ToFixtureResult {
  if (result.error) throw new Error(`${result.name}: オラクルが失敗している: ${result.error}`)
  if (result.name !== def.name) throw new Error(`結果の name が ${result.name} で、定義の ${def.name} と違う`)
  const ticks = normalizeSnapshots(result.ticks)
  const settled = ticks.find(t => t.tick === -1)
  if (!settled) throw new Error(`${def.name}: tick -1 (settle 後) が結果に無い`)
  const settle = settleMismatches(def.blocks, settled.blocks)
  const expect = buildExpect(def.blocks, ticks, def.ticks)
  const unknown = Object.keys(def).filter(k => !DEFINITION_KEYS.has(k))
  if (unknown.length > 0) throw new Error(`${def.name}: 定義に知らない欄がある: ${unknown.join('・')}`)
  const wrong = inputMismatch(def.inputs, result.inputs)
  if (wrong.length > 0) throw new Error(`${def.name}: 置く・壊すの記録が、定義の期待と違う:\n  ${wrong.join('\n  ')}`)
  const fixture: OracleFixture = {
    name: def.name,
    description: def.description,
    mcVersion: result.mc,
    ticks: def.ticks,
    region: def.region,
    blocks: fixtureBlocks(def.blocks),
    inputs: engineInputs(def.inputs, result.inputs),
    expect,
    queue: queueOf(result),
    orderTotal: orderTotalOf(result),
    startGameTime: result.startGameTime,
    generated: {
      at: meta.at,
      mc: result.mc,
      carpet: 'none',
      oracle: { name: result.oracle, commit: meta.commit, dataVersion: result.dataVersion },
    },
  }
  return { fixture, settle }
}

/**
 * fixture の JSON の字。置き場の見張りは、ファイルがこれと 1 字まで同じことを見る。
 * queue だけは 1 件 1 行で書く (整形のままだと 1 件 11 行になり、大きさが倍になる)。
 * 形の崩れた queue は整形のまま返す。見張りは形を見る前にこれを呼ぶので、ここで例外にしない
 */
export function fixtureText(fixture: Fixture): string {
  const queue = queueText(fixture.queue)
  if (queue === null) return JSON.stringify(fixture, null, 2) + '\n'
  // 整形した JSON で、行頭の空白 2 つのキーは最上位だけ (文字列の中の改行は \n と書かれる)
  return JSON.stringify({ ...fixture, queue: 0 }, null, 2).replace('\n  "queue": 0', () => `\n  "queue": ${queue}`) + '\n'
}

/** 1 件 1 行の字。形が崩れていれば null */
function queueText(queue: unknown): string | null {
  const isObject = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => k in v)
  const entry = (e: unknown): string | null => {
    const kind = typeof e === 'object' && e !== null && 'fluid' in e ? 'fluid' : 'block'
    if (!isObject(e, ['pos', kind, 'delay', 'priority', 'order'])) return null
    const { pos, [kind]: name, delay, priority, order } = e
    if (!Array.isArray(pos) || pos.length !== 3 || typeof name !== 'string' || ![...pos, delay, priority, order].every(n => typeof n === 'number')) return null
    const json = JSON.stringify
    return `      {"pos": [${pos.map(n => json(n)).join(', ')}], "${kind}": ${json(name)}, "delay": ${json(delay)}, "priority": ${json(priority)}, "order": ${json(order)}}`
  }
  if (!Array.isArray(queue)) return null
  if (queue.length === 0) return '[]'
  const ticks: string[] = []
  for (const t of queue) {
    if (!isObject(t, ['tick', 'entries']) || typeof t.tick !== 'number' || !Array.isArray(t.entries) || t.entries.length === 0) return null
    const entries = t.entries.map(entry)
    if (entries.includes(null)) return null
    ticks.push(`    {"tick": ${JSON.stringify(t.tick)}, "entries": [\n${entries.join(',\n')}\n    ]}`)
  }
  return `[\n${ticks.join(',\n')}\n  ]`
}

export function readRun(runDir: string): { plan: Plan; summary: OracleRunSummary | null; results: Map<string, OracleResult> } {
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf-8')) as Plan
  const summaryPath = join(runDir, 'results', '_run.json')
  const summary = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf-8')) as OracleRunSummary : null
  const results = new Map<string, OracleResult>()
  for (const f of plan.fixtures) {
    const p = join(runDir, 'results', `${f.name}.json`)
    if (existsSync(p)) results.set(f.name, JSON.parse(readFileSync(p, 'utf-8')) as OracleResult)
  }
  return { plan, summary, results }
}

function main(): void {
  const args = process.argv.slice(2)
  const i = args.indexOf('--run')
  const runDir = i >= 0 ? args[i + 1] : undefined
  if (!runDir) {
    console.error('使い方: npx tsx tools/gt-oracle/to-fixture.ts --run <作業フォルダ>')
    process.exit(1)
  }
  const { plan, summary, results } = readRun(runDir)
  if (summary?.error) console.error(`オラクル全体の失敗: ${summary.error}`)
  const outDir = join(runDir, 'fixtures')
  mkdirSync(outDir, { recursive: true })
  const provenance = readProvenance(runDir)
  const meta = { at: provenance.at, commit: commitLabel(provenance) }
  let failed = 0
  for (const def of plan.fixtures) {
    const result = results.get(def.name)
    if (!result) {
      console.error(`${def.name}: 結果が無い`)
      failed++
      continue
    }
    try {
      const queue = queueProblems(def, result)
      if (!result.error && queue.length > 0) {
        for (const p of queue) console.error(p)
        failed++
        continue
      }
      const { fixture, settle } = resultToFixture(def, result, meta)
      if (settle.length > 0) {
        console.error(`${def.name}: settle 照合が合わない (定義を直すか、版差として仕分ける):`)
        for (const d of settle) console.error(`  ${d.pos}: 定義=${d.authored} → 実機=${d.settled}`)
        failed++
        continue
      }
      writeFileSync(join(outDir, `${def.name}.json`), fixtureText(fixture))
      console.log(`${def.name}: fixture を書いた (変化のあった tick: ${fixture.expect.map(e => e.tick).join(', ') || 'なし'})`)
    } catch (e) {
      console.error(e instanceof Error ? e.message : e)
      failed++
    }
  }
  if (failed > 0 || summary?.error) process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
