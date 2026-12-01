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
// ============================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildExpect, fixtureBlocks, normalizeState, settleMismatches, type SettleMismatch,
} from '../mc-harness/runner/generate.js'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'
import type { Plan, PlanFixture } from './gen-datapack.js'
import { engineInputs, inputMismatch } from './hand.js'
import { commitLabel, readProvenance } from './provenance.js'

/** Driver.java が書く 1 tick 分 */
export interface OracleSnapshot {
  tick: number
  gameTime: number
  /** 'x,y,z' → 名前空間つきの blockstate (空気は持たない) */
  blocks: Record<string, string>
}

/** Driver.java が書く 1 本分 (results/<名前>.json) */
export interface OracleResult {
  name: string
  oracle: string
  mc: string
  dataVersion: number
  placedGameTime: number
  startGameTime: number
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

/** fixture の JSON の字。置き場の見張りは、ファイルがこれと 1 字まで同じことを見る */
export function fixtureText(fixture: Fixture): string {
  return JSON.stringify(fixture, null, 2) + '\n'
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
