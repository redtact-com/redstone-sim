import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { VERBATIM } from '../ip-hygiene-patterns.js'
import { runFixtureOnSim, type Fixture } from '../../packages/sim/test/fixture-runner.js'
import { diffAgainstBaseline, rawBoards } from './compare.js'
import {
  checkCommitted, committedVersions, diffCell, draftRow, loadCommitted, outOfSimCell, parseTable, RULES, TABLE_HEADER, MAX_BYTES,
  type CommittedContext, type Rule,
} from './committed.js'
import { buildPlan, definitionsDir, resolveDefinition, type Definition } from './gen-datapack.js'
import { handDef, handResult } from './hand-sample.js'
import { repoRoot } from './provenance.js'
import { fixtureText, resultToFixture, type OracleFixture, type OracleResult } from './to-fixture.js'

// ─── コミットした物 ─────────────────────────────────────────────────

/** 置いてある本数の下限。fixture と表の行を一緒に消しても、ほかの規則は通ってしまうので数で見る。足した PR で上げる */
const MIN_COUNT: Readonly<Record<string, number>> = { '26.3': 48 }

describe('conformance に置いた 26.3 の fixture', () => {
  const versions = committedVersions(repoRoot)
  it('置き場がある', () => {
    expect(versions).toEqual(['26.3'])
  })
  for (const v of versions) {
    it(`${v}: 本数が下限より減っていない`, () => {
      expect(MIN_COUNT[v], '下限が決まっていない版').toBeGreaterThan(0)
      expect(loadCommitted(repoRoot, v).files.size).toBeGreaterThanOrEqual(MIN_COUNT[v])
    })
    it(`${v}: 見張りの規則を全部通る`, () => {
      const problems = checkCommitted(loadCommitted(repoRoot, v))
      expect(problems, problems.map(p => `[${p.rule}] ${p.at}: ${p.message}`).join('\n')).toEqual([])
    })
  }
  it('定義の description に Java の字面が無い', () => {
    const hits = readdirSync(definitionsDir).filter(f => f.endsWith('.json')).flatMap(f => {
      const def = JSON.parse(readFileSync(join(definitionsDir, f), 'utf-8')) as Definition
      return VERBATIM.filter(p => p.re.test(def.description ?? '')).map(p => `${f}: ${p.name}`)
    })
    expect(hits).toEqual([])
  })
})

// ─── 見本 ────────────────────────────────────────────────────────
// 置き場が空でも、見張りの規則が 1 つずつ働いていることを、見本に壊し方を当てて確かめる。
// lamp-off-delay は 1.21.1 の生成済みがある物 (同じ)、priority-on-vs-lamp は無い物 (相手なし) の見本

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const readJson = (rel: string) => JSON.parse(readFileSync(join(repoRoot, rel), 'utf-8')) as Fixture
const baseline121 = readJson('packages/sim/test/fixtures/lamp-off-delay.json')

/** 盤面の列から、実機の結果の形 (名前空間つき) を作って写す */
function sample(name: string, boards: readonly ReadonlyMap<string, string>[]): OracleFixture {
  const def = buildPlan('26.3', [resolveDefinition(name)]).fixtures[0]
  const result: OracleResult = {
    name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: 92, startGameTime: 100,
    chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1, inputs: [],
    ticks: boards.map((b, i) => ({
      tick: i - 1, gameTime: 100 + Math.max(i - 1, 0),
      blocks: Object.fromEntries([...b].map(([k, v]) => [k, `minecraft:${v}`])),
    })),
  }
  return resultToFixture(def, result, { at: '2026-12-01T00:00:00.000Z', commit: COMMIT }).fixture
}
const lamp = sample('lamp-off-delay', rawBoards(baseline121))
const prioDef = resolveDefinition('priority-on-vs-lamp').def
const prioSim = runFixtureOnSim({ ...prioDef, expect: [] } as Fixture)
const prio = sample('priority-on-vs-lamp', [rawBoards({ ...prioDef, expect: [] } as Fixture)[0], ...prioSim])

const ROWS = [
  '| lamp-off-delay.json | A1 | 0 | 同じ | — | — |',
  '| priority-on-vs-lamp.json | 優先度 | — | 相手なし | #449 のコメント | 一致 |',
]
const readme = (rows: readonly string[]) => ['# 見本', '', TABLE_HEADER, '|---|---|---|---|---|---|', ...rows, '', '終わり', ''].join('\n')

function context(o: { files?: Record<string, string>; rows?: readonly string[]; readme?: string; tracked?: readonly string[]; entries?: readonly string[] } = {}): CommittedContext {
  const files = new Map(Object.entries(o.files ?? { 'lamp-off-delay': fixtureText(lamp), 'priority-on-vs-lamp': fixtureText(prio) }))
  return {
    version: '26.3',
    files,
    readme: o.readme ?? readme(o.rows ?? ROWS),
    entries: [...(o.entries ?? ['README.md', ...[...files.keys()].map(n => `${n}.json`)])],
    tracked: [...(o.tracked ?? [
      'tools/gt-oracle/run.sh', 'tools/gt-oracle/README.md', 'tools/gt-oracle/committed.ts',
      'tools/gt-oracle/java/gtoracle/Driver.java', 'tools/gt-oracle/definitions/priority-on-vs-lamp.json',
      'conformance/26.3/README.md', 'conformance/26.3/lamp-off-delay.json',
    ])],
    definition: n => { try { return resolveDefinition(n).def } catch { return null } },
    baseline: n => (n === 'lamp-off-delay' ? baseline121 : null),
  }
}
const messagesOf = (ctx: CommittedContext, rule: Rule) => checkCommitted(ctx).filter(p => p.rule === rule).map(p => p.message)

/** lamp-off-delay の中身を変えた置き場 */
function edit(f: (fx: OracleFixture & Record<string, any>) => void, rows?: readonly string[]): CommittedContext {
  const fx = structuredClone(lamp)
  f(fx)
  return context({ files: { 'lamp-off-delay': fixtureText(fx), 'priority-on-vs-lamp': fixtureText(prio) }, rows })
}
const row = (i: number, line: string) => ROWS.map((r, k) => (k === i ? line : r))
const text = (t: string) => context({ files: { 'lamp-off-delay': t, 'priority-on-vs-lamp': fixtureText(prio) } })
/** 1.21.1 と 1 か所違う物 (tick 14 にランプが消えず、最後まで点いている) */
const late = (f?: (fx: OracleFixture) => void) => (rows: readonly string[]) =>
  edit(fx => { fx.expect = fx.expect.filter((e: { tick: number }) => e.tick !== 14); f?.(fx) }, rows)
const LATE_DIFF = '5 (最初は tick 14 の 4,1,0・印 c44f19e0)'
/** 相手なしの見本で、TS の sim と違う物 (最後の変化が無い)。f でさらに変える */
const simDiffers = (rows: readonly string[], f?: (fx: OracleFixture) => void): CommittedContext => {
  const fx = structuredClone(prio)
  fx.expect = fx.expect.slice(0, -1)
  f?.(fx)
  return context({ files: { 'lamp-off-delay': fixtureText(lamp), 'priority-on-vs-lamp': fixtureText(fx) }, rows })
}
const SIM_DIFF = '違う 24 (最初は tick 11 の -2,1,-15・印 6927e127)'
const simRow = (cell: string) => row(1, ROWS[1].replace('一致', cell))

// 置く・壊すを持つ見本 (hand-sample.ts)。定義もリポに無い
const handFx = resultToFixture(buildPlan('26.3', [{ def: handDef, source: 'x' }]).fixtures[0], handResult(100), { at: '2026-12-01T00:00:00.000Z', commit: COMMIT }).fixture
const HAND_SIM = '対象外 (place・break) a23a619ae6cf'
/** 見本の fixture と定義を変えた置き場。sim を渡さなければ、変える前の要約のまま */
function hand(f: (fx: OracleFixture & Record<string, any>) => void = () => {}, g: (def: Definition & Record<string, any>) => void = () => {}, sim = HAND_SIM): CommittedContext {
  const fx = structuredClone(handFx)
  const def = structuredClone(handDef)
  f(fx)
  g(def)
  return {
    ...context({ files: { 'hand-sample': fixtureText(fx) }, rows: [`| hand-sample.json | 手で組む | — | 相手なし | #458 | ${sim} |`], tracked: ['conformance/26.3/hand-sample.json'] }),
    definition: n => (n === 'hand-sample' ? def : null),
  }
}
/** 置く・壊すを持つ行の 1 か所だけを書き換える */
const handRow = (from: string, to: string): CommittedContext => {
  const ctx = hand()
  const line = `| hand-sample.json | 手で組む | — | 相手なし | #458 | ${HAND_SIM} |`
  return { ...ctx, readme: readme([line.replace(from, to)]) }
}
const handOf = (def: Definition, k: number) => def.inputs[k] as Record<string, any>
/** 相手なしの見本 (優先度) に、空気を壊す 1 行か、断られる place 1 行を足した置き場 */
const addOne = (what: '空気を壊す' | '断られる place', sim: string): CommittedContext => {
  const fx = structuredClone(prio)
  const def = structuredClone(prioDef)
  if (what === '空気を壊す') {
    fx.inputs.push({ tick: 10, pos: [0, 1, -14], action: 'break' })
    def.inputs.push({ tick: 10, pos: [0, 1, -14], action: 'break', hand: { before: 'air' } })
  } else {
    def.inputs.push({ tick: 10, pos: [-1, 1, -16], action: 'place', hand: { on: [-1, 0, -16], face: 'up', item: 'stone', result: 'Fail' } })
  }
  return {
    ...context({ files: { 'priority-on-vs-lamp': fixtureText(fx) }, rows: [ROWS[1].replace('| 一致 |', `| ${sim} |`)] }),
    definition: n => (n === 'priority-on-vs-lamp' ? def : null),
  }
}

/** 何を壊すか・壊した置き場・出るはずの文。文まで見るのは、同じ規則のほかの行が代わりに落ちて、効いていない行を隠さないように */
type Break = [what: string, ctx: () => CommittedContext, message: RegExp]
const BREAKS: Record<Rule, Break[]> = {
  text: [
    ['1 行の JSON', () => text(JSON.stringify(lamp) + '\n'), /字が違う/],
    ['最後の改行が無い', () => text(fixtureText(lamp).trimEnd()), /字が違う/],
    ['CRLF', () => text(fixtureText(lamp).replace(/\n/g, '\r\n')), /字が違う/],
    ['同じキーが 2 つ', () => text(fixtureText(lamp).replace('  "ticks": 18,', '  "ticks": 18,\n  "ticks": 18,')), /字が違う/],
    ['数の字面 (18.0)', () => text(fixtureText(lamp).replace('"ticks": 18,', '"ticks": 18.0,')), /字が違う/],
    ['JSON でない', () => text('{'), /JSON として読めない/],
  ],
  size: [['512 KB を超える', () => edit(fx => { fx.description = 'あ'.repeat(MAX_BYTES / 3 + 1) }), /バイト/]],
  name: [
    ['name がファイル名と違う', () => edit(fx => { fx.name = 'lever-wire-lamp' }), /lever-wire-lamp/],
    ['名前の形でない', () => context({ files: { 'Lamp_1': fixtureText({ ...structuredClone(lamp), name: 'Lamp_1' }) }, rows: ['| Lamp_1.json | A1 | — | 相手なし | #449 | 一致 |'] }), /Lamp_1/],
  ],
  keys: [
    ['skipReason', () => edit(fx => { fx.skipReason = 'x' }), /^キーが .*skipReason/],
    ['player', () => edit(fx => { fx.player = {} }), /^キーが .*player/],
    ['trustAuthored', () => edit(fx => { fx.trustAuthored = true }), /^キーが .*trustAuthored/],
    ['並びが違う', () => { const { name, ...rest } = structuredClone(lamp); return text(fixtureText({ ...rest, name })) }, /^キーが description,/],
    ['startGameTime が無い', () => edit(fx => { delete (fx as Partial<OracleFixture>).startGameTime }), /^キーが .*expect,generated/],
    ['配列', () => text('[]\n'), /中身がオブジェクトでない/],
    ['name が空', () => edit(fx => { fx.name = '' }), /^name が空でない文字列でない/],
    ['description が文字列でない', () => edit(fx => { (fx as any).description = 1 }), /^description が空でない文字列でない/],
    ['ticks が文字列', () => edit(fx => { (fx as any).ticks = '18' }), /^ticks が 0 以上の整数でない/],
    ['region が配列', () => edit(fx => { (fx as any).region = [] }), /^region がオブジェクトでない/],
    ['region に知らないキー', () => edit(fx => { (fx.region as any).size = [1, 1, 1] }), /^region のキーが/],
    ['region の座標が 2 つ', () => edit(fx => { (fx.region as any).from = [0, 0] }), /^region の from と to が座標でない/],
    ['blocks が配列でない', () => edit(fx => { (fx as any).blocks = {} }), /^blocks が配列でない/],
    ['blocks に知らないキー', () => edit(fx => { (fx.blocks[0] as any).lectern = { page: 0, pages: 1 } }), /^blocks の項目 のキーが .*lectern/],
    ['blocks の座標が 2 つ', () => edit(fx => { (fx.blocks[0] as any).pos = [0, 0] }), /^blocks の項目の型が違う/],
    ['inputs の項目が文字列', () => edit(fx => { (fx.inputs as any)[0] = 'use' }), /^inputs の項目がオブジェクトでない/],
    ['use に block', () => edit(fx => { fx.inputs[0].block = 'stone' }), /^inputs の項目 のキーが .*block/],
    ['place に hand が残る', () => hand(fx => { (fx.inputs[0] as any).hand = handOf(handDef, 0).hand }), /^inputs の項目 のキーが .*hand/],
    ['break に hand が残る', () => hand(fx => { (fx.inputs[4] as any).hand = { before: 'air' } }), /^inputs の項目 のキーが .*hand/],
    ['place に block が無い', () => hand(fx => { delete fx.inputs[0].block }), /^inputs の項目 のキーが tick,pos,action /],
    ['place の block が数', () => hand(fx => { (fx.inputs[0] as any).block = 1 }), /^place の block が文字列でない/],
    ['break に block', () => hand(fx => { fx.inputs[4].block = 'air' }), /^inputs の項目 のキーが .*block/],
    ['inputs の tick が文字列', () => edit(fx => { (fx.inputs[0] as any).tick = '2' }), /^inputs の項目の型が違う/],
    ['expect の tick が文字列', () => edit(fx => { (fx.expect[0] as any).tick = '2' }), /^expect の tick が数でない/],
    ['expect に知らないキー', () => edit(fx => { (fx.expect[0] as any).note = 'x' }), /^expect の項目 のキーが .*note/],
    ['changes の block が無い', () => edit(fx => { delete (fx.expect[0].changes[0] as any).block }), /^changes の項目 のキーが/],
    ['changes の block が数', () => edit(fx => { (fx.expect[0].changes[0] as any).block = 1 }), /^changes の項目の型が違う/],
    ['generated.oracle が無い', () => edit(fx => { delete (fx.generated as Partial<OracleFixture['generated']>).oracle }), /^generated のキーが/],
    ['generated の並び', () => edit(fx => { const { at, ...rest } = fx.generated; (fx as any).generated = { ...rest, at } }), /^generated のキーの並びが mc,carpet,oracle,at /],
    ['generated.oracle の並び', () => edit(fx => { const { name, ...rest } = fx.generated.oracle; (fx.generated as any).oracle = { ...rest, name } }), /^generated\.oracle のキーの並びが commit,dataVersion,name /],
    ['generated.at が数', () => edit(fx => { (fx.generated as any).at = 1 }), /^generated の at・mc・carpet が文字列でない/],
    ['oracle に知らないキー', () => edit(fx => { (fx.generated.oracle as any).host = 'x' }), /^generated\.oracle のキーが .*host/],
    ['oracle.commit が数', () => edit(fx => { (fx.generated.oracle as any).commit = 1 }), /^generated\.oracle の name・commit が文字列でない/],
  ],
  version: [
    ['mcVersion', () => edit(fx => { fx.mcVersion = '1.21.1' }), /mcVersion 1\.21\.1/],
    ['generated.mc', () => edit(fx => { fx.generated.mc = '26.2' }), /generated\.mc 26\.2/],
  ],
  generated: [
    ['carpet', () => edit(fx => { (fx.generated as any).carpet = '1.21' }), /carpet/],
    ['-dirty', () => edit(fx => { fx.generated.oracle.commit = `${COMMIT}-dirty` }), /40 桁.*-dirty/],
    ['短い桁', () => edit(fx => { fx.generated.oracle.commit = COMMIT.slice(0, 7) }), /40 桁/],
    ['採取系の名前', () => edit(fx => { fx.generated.oracle.name = 'other' }), /oracle\.name/],
    ['データの版', () => edit(fx => { fx.generated.oracle.dataVersion = 0 }), /oracle\.dataVersion/],
    ['日時', () => edit(fx => { fx.generated.at = '2026-12-01' }), /ISO の日時/],
    ['読めない日時', () => edit(fx => { fx.generated.at = 'きのう' }), /ISO の日時/],
  ],
  uniform: [['データの版が 1 本だけ違う', () => edit(fx => { fx.generated.oracle.dataVersion = 5024 }), /5024/]],
  startGameTime: [
    ['負', () => edit(fx => { fx.startGameTime = -1 }), /-1/],
    ['小数', () => edit(fx => { fx.startGameTime = 1.5 }), /1\.5/],
    ['文字列', () => edit(fx => { (fx as any).startGameTime = '100' }), /100/],
  ],
  state: [
    ['名前空間つき', () => edit(fx => { fx.blocks[0].block = `minecraft:${fx.blocks[0].block}` }), /blocks の .*minecraft:/],
    ['キーの順', () => edit(fx => { fx.expect[0].changes[0].block = 'lever[powered=true,face=floor,facing=north]' }), /tick 2 の 0,1,0/],
    ['blocks に空気', () => edit(fx => { fx.blocks[0].block = 'air' }), /blocks の 0,0,0 の air/],
    ['読めない字', () => edit(fx => { fx.blocks[0].block = 'Stone!' }), /Stone!/],
    ['place の block に名前空間', () => hand(fx => { fx.inputs[0].block = 'minecraft:redstone_block' }), /tick 0 の place 1,1,1 の minecraft:/],
    ['place の block のキーの順', () => hand(fx => { fx.inputs[2].block = 'lever[facing=north,face=floor,powered=false]' }), /tick 0 の place 4,1,1 の lever/],
    ['place の block が空気', () => hand(fx => { fx.inputs[0].block = 'air' }), /tick 0 の place 1,1,1 の air/],
  ],
  region: [
    ['blocks が範囲の外', () => edit(fx => { fx.blocks[0].pos = [99, 0, 0] }), /^blocks の 99,0,0 が範囲の外/],
    ['blocks が範囲の下限より小さい', () => edit(fx => { fx.blocks[0].pos = [-1, 0, 0] }), /^blocks の -1,0,0 が範囲の外/],
    ['expect が範囲の外', () => edit(fx => { fx.expect[0].changes[0].pos = [0, 9, 0] }), /^tick 2 の 0,9,0 が範囲の外/],
    ['place が範囲の外', () => hand(fx => { fx.inputs[0].pos = [1, 9, 1] }), /^inputs の 1,9,1 が範囲の外/],
    ['break が範囲の外', () => hand(fx => { fx.inputs[4].pos = [1, 9, 1] }), /^inputs の 1,9,1 が範囲の外/],
    ['inputs が範囲の外', () => edit(fx => { fx.inputs[0].pos = [0, 9, 0] }), /^inputs の 0,9,0 が範囲の外/],
    ['blocks の重なり', () => edit(fx => { fx.blocks.push(fx.blocks[0]) }), /^blocks の 0,0,0 が 2 つある/],
    ['from が to より大きい', () => edit(fx => { fx.region = { from: fx.region.to, to: fx.region.from } }), /^region の from が to より大きい/],
  ],
  expect: [
    ['tick が ticks を超える', () => edit(fx => { fx.expect[fx.expect.length - 1].tick = fx.ticks + 1 }), /^tick 19 \(/],
    ['tick が逆順', () => edit(fx => { fx.expect.reverse() }), /前は 14/],
    ['変化が無い', () => edit(fx => { fx.expect[0].changes = [] }), /tick 2 に変化が無い/],
    ['座標の順', () => edit(fx => { fx.expect[0].changes.reverse() }), /順に並んでいない/],
    ['座標の重なり', () => edit(fx => { fx.expect[0].changes.push(fx.expect[0].changes[fx.expect[0].changes.length - 1]) }), /順に並んでいない/],
    ['変わっていない変化', () => edit(fx => { fx.expect.push({ tick: 15, changes: [{ pos: [4, 1, 0], block: 'redstone_lamp[lit=false]' }] }) }), /tick 15 の 4,1,0 は変わっていない/],
  ],
  rebuild: [['材質だけの変化 (畳むと消える)', () => edit(fx => { fx.expect.push({ tick: 15, changes: [{ pos: [0, 0, 0], block: 'white_wool' }] }) }), /expect が変わる/]],
  inputs: [
    ['tick が ticks を超える', () => edit(fx => { fx.inputs[1].tick = fx.ticks + 1 }), /tick 19 の入力が ticks \(18\) の外/],
    ['撮れない action', () => edit(fx => { fx.inputs[0].action = 'step' }), /action step は撮れない/],
    ['負の tick', () => edit(fx => { fx.inputs[0].tick = -1 }), /tick -1 の入力/],
    ['撮れない定義', () => ({ ...context(), definition: n => ({ ...resolveDefinition(n).def, trustAuthored: true }) }), /trustAuthored と見えない状態の注入/],
    ['撮れない定義 (hand の形)', () => hand(undefined, def => { handOf(def, 0).hand.face = 'top' }), /hand\.face が 6 方向/],
    ['撮れない定義 (範囲の外の break)', () => hand(undefined, def => { handOf(def, 5).pos = [5, 1, 1] }), /break \[5,1,1\]: pos が範囲の外/],
    ['result が any', () => hand(undefined, def => { handOf(def, 0).hand.result = 'any' }), /result が any の定義は置けない/],
    ['before が any', () => hand(undefined, def => { handOf(def, 5).hand = { before: 'any' } }), /before が any の定義は置けない/],
    ['mode が survival', () => hand(undefined, def => { handOf(def, 5).hand = { mode: 'survival' } }), /mode が survival の定義は置けない/],
    ['断られても予約が残る物', () => hand(undefined, def => { handOf(def, 2).hand.item = 'fire_coral_block' }), /断られても予約か乱数が残る物 \(fire_coral_block\)/],
    ['壊すのが空気だけ', () => addOne('空気を壊す', '一致'), /置けた place も、空気でない物を壊す break も無い/],
    ['断られる place だけ', () => addOne('断られる place', '一致'), /置けた place も、空気でない物を壊す break も無い/],
    ['1.21.1 の相手がある行に、断られる place だけ', () => ({ ...context(), definition: n => {
      const def = structuredClone(resolveDefinition(n).def)
      return n !== 'lamp-off-delay' ? def : { ...def, inputs: [...def.inputs, { tick: 18, pos: [0, 0, 0], action: 'place', hand: { on: [0, 0, 0], face: 'up', item: 'stone', result: 'Fail' } }] }
    } }), /置けた place も、空気でない物を壊す break も無い/],
  ],
  inputOrder: [
    ['place の後に setblock', () => hand(fx => { fx.inputs.splice(3, 0, { tick: 0, pos: [3, 1, 1], action: 'setblock', block: 'stone' }) }), /tick 0 で/],
    ['break の後に setblock', () => hand(fx => { fx.inputs.push({ tick: 2, pos: [3, 1, 1], action: 'setblock', block: 'stone' }) }), /tick 2 で/],
    ['use の後に setblock', () => edit(fx => { fx.inputs.push({ tick: 10, pos: [3, 1, 0], action: 'setblock', block: 'air' }) }), /tick 10 で/],
  ],
  placed: [
    // 定義と fixture の両方を書き換えても、盤面と合わない (レバーは tick 0 の最後の入力)
    ['盤面と違う block', () => hand(fx => { fx.inputs[2].block = 'lever[face=floor,facing=south,powered=false]' }, def => { def.inputs[3].block = 'lever[face=floor,facing=south,powered=false]' }), /^tick 0 の 4,1,1 の盤面は lever\[face=floor,facing=north,powered=false\]、place の block は lever\[face=floor,facing=south,/],
    ['tick 0 でない place', () => hand(fx => { fx.inputs.push({ tick: 3, pos: [1, 1, 1], action: 'place', block: 'redstone_block' }) }, def => { def.inputs.push({ ...def.inputs[0], tick: 3 }) }), /^tick 3 の 1,1,1 の盤面は air、place の block は redstone_block$/],
    ['盤面に無い place', () => hand(fx => { fx.inputs[2].pos = [3, 1, 1] }, def => { def.inputs[3].pos = [3, 1, 1] }), /^tick 0 の 3,1,1 の盤面は air、/],
  ],
  definition: [
    ['place の block', () => hand(fx => { fx.inputs[1].block = 'redstone_lamp[lit=false]' }), /inputs が定義と違う/],
    ['place の座標', () => hand(fx => { fx.inputs[1].pos = [3, 1, 1] }), /inputs が定義と違う/],
    ['place が足りない', () => hand(fx => { fx.inputs.splice(1, 1) }), /inputs が定義と違う/],
    ['断られた place が残る', () => hand(fx => { fx.inputs.splice(2, 0, { tick: 0, pos: [2, 1, 1], action: 'place', block: 'repeater' }) }), /inputs が定義と違う/],
    ['place の順', () => hand(fx => { fx.inputs.splice(0, 2, fx.inputs[1], fx.inputs[0]) }), /inputs が定義と違う/],
    ['break が足りない', () => hand(fx => { fx.inputs.splice(5, 1) }), /inputs が定義と違う/],
    ['置く・壊すを持つ物の ticks', () => hand(undefined, def => { def.ticks = 7 }), /^ticks が定義と違う/],
    ['置く・壊すを持つ物の region', () => hand(undefined, def => { def.region.to = [4, 3, 2] }), /^region が定義と違う/],
    ['置く・壊すを持つ物の blocks', () => hand(undefined, def => { def.blocks.pop() }), /^blocks が定義と違う/],
    ['定義の block が一部だけ', () => hand(undefined, def => { def.inputs[3].block = 'lever[facing=north]' }), /inputs が定義と違う/],
    ['description', () => edit(fx => { fx.description += '。' }), /description が定義と違う/],
    ['ticks', () => edit(fx => { fx.ticks = 17 }), /ticks が定義と違う/],
    ['region', () => edit(fx => { fx.region.to = [9, 9, 9] }), /region が定義と違う/],
    ['blocks', () => edit(fx => { fx.blocks = fx.blocks.slice(1) }), /blocks が定義と違う/],
    ['inputs', () => edit(fx => { fx.inputs[0].tick = 1 }), /inputs が定義と違う/],
    ['定義の無い名前', () => context({
      files: { 'no-such-fixture': fixtureText({ ...structuredClone(lamp), name: 'no-such-fixture' }) },
      rows: ['| no-such-fixture.json | A1 | — | 相手なし | #449 | 一致 |'],
    }), /定義が無い/],
  ],
  verbatim: [['Java の呼び出し文', () => edit(fx => { fx.description = 'level.setBlock(pos, state, 2);' }), /Java の呼び出し文/]],
  tableFormat: [
    ['見出しが無い', () => context({ readme: '# 表なし\n' }), /見出しが 0 個/],
    ['見出しが 2 つ', () => context({ readme: readme(ROWS) + readme(ROWS) }), /見出しが 2 個/],
    ['列が足りない', () => context({ rows: [...ROWS, '| x.json | A1 | 0 | 同じ |'] }), /6 列でない/],
    ['空の欄', () => context({ rows: row(0, '| lamp-off-delay.json | A1 | 0 | 同じ |  | — |') }), /空の欄/],
    ['行の重なり', () => context({ rows: [...ROWS, ROWS[0]] }), /同じ行が 2 つ/],
    ['群が下書きのまま (置く・壊すを持つ行)', () => handRow('手で組む', '(群)'), /群が下書きのまま: hand-sample\.json/],
    ['群が下書きのまま', () => context({ rows: row(0, ROWS[0].replace('| A1 |', '| (群) |')) }), /群が下書きのまま: lamp-off-delay\.json/],
    ['区切りの行が無い', () => context({ readme: ['', TABLE_HEADER, ...ROWS, ''].join('\n') }), /6 列の区切りでない/],
  ],
  tableNames: [
    ['表に無いファイル', () => context({ rows: [ROWS[0]] }), /ファイルがあるが、表に無い/],
    ['ファイルの無い行', () => context({ rows: [...ROWS, '| torch-chain-2.json | A1 | 0 | 同じ | — | — |'] }), /表にあるが、ファイルが無い/],
    ['.json の無い 1 列目', () => context({ rows: row(0, ROWS[0].replace('.json', '')) }), /表にあるが、ファイルが無い/],
    ['余計なファイル', () => context({ entries: ['README.md', 'lamp-off-delay.json', 'priority-on-vs-lamp.json', 'notes.txt'] }), /README\.md と/],
  ],
  baseline: [
    ['生成済みがあるのに相手なし', () => context({ rows: row(0, '| lamp-off-delay.json | A1 | — | 相手なし | #449 | 一致 |') }), /生成済みがあるのに/],
    ['生成済みが無いのに同じ', () => context({ rows: row(1, '| priority-on-vs-lamp.json | 優先度 | 0 | 同じ | — | — |') }), /生成済みが無いのに、判定が 同じ/],
    ['置く・壊すを持つ行の判定が同じ', () => handRow('相手なし', '同じ'), /生成済みが無いのに、判定が 同じ/],
    ['違う回路と比べている', () => ({ ...context(), baseline: n => (n === 'lamp-off-delay' ? { ...baseline121, inputs: [] } : null) }), /同じ回路を比べていない/],
    ['違う tick 数と比べている', () => ({ ...context(), baseline: n => (n === 'lamp-off-delay' ? { ...baseline121, ticks: 17 } : null) }), /ticks が違う/],
  ],
  diff: [
    ['差があるのに 0', () => late()(row(0, '| lamp-off-delay.json | A1 | 0 | 版差 | V04 §6.3 | — |')), /表は 0、数え直すと 5 /],
    ['最初の tick と座標が無い', () => late()(row(0, '| lamp-off-delay.json | A1 | 5 | 版差 | V04 §6.3 | — |')), /表は 5、数え直すと 5 \(最初は/],
    ['数と最初の所が同じまま、違いの中身が替わる', () => late(fx => { fx.expect.push({ tick: 16, changes: [{ pos: [4, 1, 0], block: 'glass' }] }) })(
      row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 版差 | V04 §6.3 | — |`)),
    /表は 5 \(最初は tick 14 の 4,1,0・印 c44f19e0\)、数え直すと 5 \(最初は tick 14 の 4,1,0・印 (?!c44f19e0)[0-9a-f]{8}\)$/],
    ['印が違う', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF.replace('c44f19e0', '00000000')} | 版差 | V04 §6.3 | — |`)), /印 00000000\)、数え直すと .*・印 c44f19e0\)$/],
    ['差が 0 なのに数', () => context({ rows: row(0, ROWS[0].replace('| 0 |', '| 1 |')) }), /表は 1、数え直すと 0/],
    ['置く・壊すを持つ行に数', () => handRow('| — |', '| 0 |'), /生成済みが無いのに、差が 0/],
    ['相手なしに数', () => context({ rows: row(1, ROWS[1].replace('| — | 相手なし', '| 0 | 相手なし')) }), /生成済みが無いのに、差が 0/],
  ],
  judge: [
    ['知らない判定', () => context({ rows: row(0, '| lamp-off-delay.json | A1 | 0 | 採取系 | #1 | — |') }), /知らない判定: 採取系/],
    ['差が 0 なのに版差', () => context({ rows: row(0, '| lamp-off-delay.json | A1 | 0 | 版差 | V04 §6.3 | — |') }), /差が 0 なのに、判定が 版差/],
    ['差があるのに同じ', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 同じ | — | — |`)), /差が 5 なのに、判定が 同じ/],
    ['26.3 の側の誤り', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 採取系 (26.3 の側) | #1 | — |`)), /直して撮り直すまで置かない/],
    ['26.3 の側の誤り (相手なし)', () => context({ rows: row(1, ROWS[1].replace('相手なし', '採取系 (26.3 の側)')) }), /直して撮り直すまで置かない/],
  ],
  reason: [
    ['版差に節が無い', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 版差 | たぶん版差 #1 | — |`)), /版差 の理由には/],
    ['不明に issue が無い', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 不明 | 調べ中 | — |`)), /不明 の理由には/],
    ['採取系 (1.21.1 の側) に issue が無い', () => late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | 採取系 (1.21.1 の側) | 狙点 | — |`)), /採取系 \(1\.21\.1 の側\) の理由には/],
    ['置く・壊すを持つ行に出どころが無い', () => handRow('#458', '手で組む'), /相手なし の理由には/],
    ['相手なしに出どころが無い', () => context({ rows: row(1, ROWS[1].replace('#449 のコメント', '—')) }), /相手なし の理由には/],
    ['同じに理由がある', () => context({ rows: row(0, ROWS[0].replace('同じ | —', '同じ | 同じだから')) }), /同じ の理由には/],
  ],
  sim: [
    ['相手のある行で TS を見る', () => context({ rows: row(0, ROWS[0].replace('同じ | — | —', '同じ | — | 一致')) }), /「相手なし」の行だけ/],
    ['相手なしで見ていない', () => context({ rows: simRow('—') }), /「一致」か「違う 数/],
    ['違う数が無い', () => simDiffers(simRow('違う: #1')), /「一致」か「違う 数/],
    ['違う理由の欄が無い', () => simDiffers(simRow(SIM_DIFF)), /「一致」か「違う 数/],
    ['もう合っているのに違う', () => context({ rows: simRow(`${SIM_DIFF}: #1`) }), /表は 違う 24 .*、数え直すと 一致$/],
    ['違うのに一致', () => simDiffers(ROWS), /表は 一致、数え直すと 違う 24 \(最初は tick 11 の -2,1,-15・印 6927e127\) \(実機 /],
    ['違う数が違う', () => simDiffers(simRow(SIM_DIFF.replace('24', '23') + ': #1')), /表は 違う 23 .*、数え直すと 違う 24 /],
    ['最初の tick が違う', () => simDiffers(simRow(SIM_DIFF.replace('tick 11', 'tick 12') + ': #1')), /表は .*tick 12 .*、数え直すと .*tick 11 /],
    ['最初の座標が違う', () => simDiffers(simRow(SIM_DIFF.replace('-2,1,-15', '0,0,0') + ': #1')), /表は .*0,0,0・印 6927e127\)、数え直すと .*-2,1,-15・印 6927e127\)/],
    ['違う行で expect を空にする', () => simDiffers(simRow(`${SIM_DIFF}: #1`), fx => { fx.expect = [] }), /表は 違う 24 .*、数え直すと 違う 68 \(最初は tick 2 の -1,1,-15・印 /],
    // 最後の変化が 2 tick 遅れて起きる。最初の違いは同じ所で、数だけが減る
    ['違いの一部だけが消える', () => simDiffers(simRow(`${SIM_DIFF}: #1`), fx => {
      fx.expect.push({ ...prio.expect[prio.expect.length - 1], tick: prio.expect[prio.expect.length - 1].tick + 2 })
    }), /表は 違う 24 .*、数え直すと 違う 2 \(最初は tick 11 の -2,1,-15・印 (?!6927e127)/],
    ['数と最初の所が同じまま、違いの中身が替わる', () => simDiffers(simRow(`${SIM_DIFF}: #1`), fx => {
      fx.expect.push({ tick: 20, changes: [{ pos: [-2, 1, -15], block: 'glass' }] })
    }), /表は 違う 24 \(最初は tick 11 の -2,1,-15・印 6927e127\)、数え直すと 違う 24 \(最初は tick 11 の -2,1,-15・印 (?!6927e127)[0-9a-f]{8}\) /],
    ['印が違う', () => simDiffers(simRow(`${SIM_DIFF.replace('6927e127', '00000000')}: #1`)), /印 00000000\)、数え直すと .*・印 6927e127\) /],
    ['印が無い', () => simDiffers(simRow('違う 24 (最初は tick 11 の -2,1,-15): #1')), /表は 違う 24 \(最初は tick 11 の -2,1,-15\)、数え直すと /],
    ['違う理由が無い', () => simDiffers(simRow(`${SIM_DIFF}: 調べ中`)), /違う理由には/],
    ['置く・壊すを持つ行に「一致」', () => hand(undefined, undefined, '一致'), /^表は 一致、数え直すと 対象外 \(place・break\) a23a619ae6cf$/],
    ['置く・壊すを持つ行に「違う」', () => hand(undefined, undefined, '違う 1 (最初は tick -1 の -): #458'), /^表は 違う 1 .*、数え直すと 対象外/],
    ['要約が無い', () => hand(undefined, undefined, '対象外 (place・break)'), /^表は 対象外 \(place・break\)、数え直すと/],
    ['要約の後ろに字がある', () => hand(undefined, undefined, `${HAND_SIM}: 一致`), /^表は .*: 一致、数え直すと 対象外/],
    ['要約の前に字がある', () => hand(undefined, undefined, `一致 ${HAND_SIM}`), /^表は 一致 対象外 .*、数え直すと 対象外/],
    ['要約が大文字', () => hand(undefined, undefined, '対象外 (place・break) A23A619AE6CF'), /^表は .* A23A619AE6CF、数え直すと/],
    ['相手のある行に「対象外」', () => context({ rows: row(0, ROWS[0].replace('同じ | — | —', `同じ | — | ${HAND_SIM}`)) }), /「相手なし」の行だけ/],
    ['要約が違う', () => hand(undefined, undefined, '対象外 (place・break) 000000000000'), /^表は .* 000000000000、数え直すと/],
    ['expect だけの書き換え', () => hand(fx => { fx.expect[fx.expect.length - 1].tick = 7 }), /^表は .* a23a619ae6cf、数え直すと/],
    ['定義の hand だけの書き換え (fixture には出ない)', () => hand(undefined, def => { handOf(def, 3).hand.pitch = 31 }), /^表は .* a23a619ae6cf、数え直すと/],
    ['定義と fixture の両方の書き換え', () => hand(fx => { fx.inputs[4].tick = 3 }, def => { def.inputs[5].tick = 3 }), /^表は .* a23a619ae6cf、数え直すと/],
    ['データの版だけの書き換え', () => hand(fx => { fx.generated.oracle.dataVersion = 1 }), /^表は .* a23a619ae6cf、数え直すと/],
    ['置く・壊すの無い行に「対象外」', () => context({ rows: simRow(HAND_SIM) }), /「一致」か「違う 数/],
    ['空気を壊すだけの行に「対象外」', () => addOne('空気を壊す', HAND_SIM), /「一致」か「違う 数/],
    ['断られる place だけの行に「対象外」', () => addOne('断られる place', HAND_SIM), /「一致」か「違う 数/],
    ['番号が理由でなく座標の所にある', () => simDiffers(simRow('違う 24 (最初は tick 11 の #1): 調べ中')), /違う理由には/],
  ],
  tracked: [
    ['jar', () => context({ tracked: ['tools/gt-oracle/work/jars/26.3/server.jar'] }), /決めた場所の外/],
    ['class', () => context({ tracked: ['tools/gt-oracle/java/gtoracle/Driver.class'] }), /決めた場所の外/],
    ['ゲームのデータ (json)', () => context({ tracked: ['tools/gt-oracle/blocks.json'] }), /決めた場所の外/],
    ['ゲームのデータ (conformance)', () => context({ tracked: ['conformance/26.3/blocks.json'] }), /決めた場所の外/],
    ['別のフォルダの java', () => context({ tracked: ['tools/gt-oracle/java/net/minecraft/Foo.java'] }), /決めた場所の外/],
    ['work の java', () => context({ tracked: ['tools/gt-oracle/work/Foo.java'] }), /決めた場所の外/],
    ['版の外', () => context({ tracked: ['conformance/blocks.json'] }), /決めた場所の外/],
    ['下のフォルダの ts', () => context({ tracked: ['tools/gt-oracle/lib/x.ts'] }), /決めた場所の外/],
    ['ts で終わらない名前', () => context({ tracked: ['tools/gt-oracle/x.ts.jar'] }), /決めた場所の外/],
    ['ほかの sh', () => context({ tracked: ['tools/gt-oracle/x.sh'] }), /決めた場所の外/],
    ['定義の下のフォルダ', () => context({ tracked: ['tools/gt-oracle/definitions/sub/x.json'] }), /決めた場所の外/],
    ['定義の json でない名前', () => context({ tracked: ['tools/gt-oracle/definitions/x.json.gz'] }), /決めた場所の外/],
    ['java の下のフォルダ', () => context({ tracked: ['tools/gt-oracle/java/gtoracle/sub/X.java'] }), /決めた場所の外/],
    ['置き場のほかの md', () => context({ tracked: ['conformance/26.3/NOTES.md'] }), /決めた場所の外/],
    ['追跡した隠しファイル', () => context({ tracked: ['conformance/26.3/.DS_Store'] }), /決めた場所の外/],
    ['置き場の下のフォルダ', () => context({ tracked: ['conformance/26.3/raw/blocks.json'] }), /決めた場所の外/],
  ],
}

describe('見張りの規則 (見本)', () => {
  it('見本はそのままなら全部通る', () => {
    expect(checkCommitted(context())).toEqual([])
    expect(diffAgainstBaseline(baseline121, lamp)).toEqual([])
    // 相手なしの見本が、空の expect (何も見ていない) になっていない
    expect(prio.expect.length).toBeGreaterThan(3)
  })
  it('差のある見本は、表を合わせれば通る (版差・採取系 (1.21.1 の側)・不明)', () => {
    for (const [judge, reason] of [['版差', 'V04 §6.3'], ['版差', 'docs/vanilla/04_set-block-and-updates.md §6.3'], ['採取系 (1.21.1 の側)', '#1'], ['不明', '#1']]) {
      const ctx = late()(row(0, `| lamp-off-delay.json | A1 | ${LATE_DIFF} | ${judge} | ${reason} | — |`))
      expect(checkCommitted(ctx), judge).toEqual([])
    }
  })
  it('TS の sim と合わない相手なしは、理由を書けば通る', () => {
    expect(checkCommitted(simDiffers(simRow(`${SIM_DIFF}: V07 §4.10`)))).toEqual([])
    expect(checkCommitted(simDiffers(simRow(`${SIM_DIFF}: #1`)))).toEqual([])
  })
  it('sim が持たないブロックを含む相手なしは、例外 1 件を違いとして書く', () => {
    const unknown = (fx: OracleFixture) => { fx.blocks[0].block = 'no_such_block' }
    expect(messagesOf(simDiffers(simRow('違う 1 (最初は tick -1 の -): #1'), unknown), 'sim')).toEqual([])
    expect(messagesOf(simDiffers(ROWS, unknown), 'sim')).toEqual([
      '表は 一致、数え直すと 違う 1 (最初は tick -1 の -) (実機 -・sim sim が扱えないブロック: no_such_block)',
    ])
  })
  it('置く・壊すの見本はそのままなら全部通る', () => {
    expect(outOfSimCell(handDef, handFx)).toBe(HAND_SIM)
    expect(checkCommitted(hand())).toEqual([])
    expect(handFx.expect.map(e => e.tick)).toEqual([0, 1, 2, 6])
  })
  it('断られる place だけを足した物は、今までどおり TS の sim に当て、置けない (規則 inputs だけで落ちる)', () => {
    expect(checkCommitted(addOne('断られる place', '一致')).filter(p => p.rule !== 'tracked').map(p => p.rule)).toEqual(['inputs'])
  })
  it('要約は、description・撮った日時・gameTime・採取系の commit では変わらない', () => {
    const fx = structuredClone(handFx)
    fx.description = '直した文'
    fx.startGameTime = 999
    fx.generated.at = '2027-01-01T00:00:00.000Z'
    fx.generated.oracle.commit = COMMIT.replace('0', 'f')
    expect(outOfSimCell({ ...handDef, description: '直した文' }, fx)).toBe(HAND_SIM)
  })
  it('placed は、その tick の最後の入力だけを見る (前の place は、後の入力で変わってよい)', () => {
    // tick 2 に石を置き、RB と空気を壊す。石は最後の入力でない
    const add = { tick: 2, pos: [3, 1, 1] as [number, number, number], action: 'place' as const, block: 'stone' }
    const ctx = hand(fx => { fx.inputs.splice(4, 0, add) }, def => { def.inputs.splice(5, 0, { ...add, hand: { on: [3, 0, 1], face: 'up', item: 'stone' } }) })
    expect(messagesOf(ctx, 'placed')).toEqual([])
    expect(messagesOf(ctx, 'definition')).toEqual([])
  })
  it('表は CRLF でも読める', () => {
    expect(parseTable(readme(ROWS).replace(/\n/g, '\r\n')).rows).toHaveLength(2)
    expect(checkCommitted(context({ readme: readme(ROWS).replace(/\n/g, '\r\n') }))).toEqual([])
  })
  it('規則の全部に壊し方がある', () => {
    expect(Object.keys(BREAKS).sort()).toEqual(Object.keys(RULES).sort())
  })
  for (const rule of Object.keys(RULES) as Rule[]) {
    for (const [what, ctx, message] of BREAKS[rule]) {
      it(`${rule}: ${what} で落ちる`, () => {
        expect(messagesOf(ctx(), rule).some(m => message.test(m)), `${rule} の文: ${messagesOf(ctx(), rule).join(' / ') || '(無い)'}`).toBe(true)
      })
    }
  }
})

describe('表の行の下書き', () => {
  it('差が無ければ「同じ」、生成済みが無ければ「相手なし」', () => {
    expect(draftRow('lamp-off-delay', lamp, baseline121, null)).toBe('| lamp-off-delay.json | (群) | 0 | 同じ | — | — |')
    expect(draftRow('priority-on-vs-lamp', prio, null, prioDef)).toBe('| priority-on-vs-lamp.json | (群) | — | 相手なし | (定義の出どころ #番号) | 一致 |')
  })
  it('TS の sim と違えば、違うマスの数・最初の tick と座標・違いの列の印まで書く', () => {
    const fx = structuredClone(prio)
    fx.expect = fx.expect.slice(0, -1)
    expect(draftRow('priority-on-vs-lamp', fx, null, prioDef)).toBe(`| priority-on-vs-lamp.json | (群) | — | 相手なし | (定義の出どころ #番号) | ${SIM_DIFF}: (理由) |`)
  })
  it('置く・壊すを持つ物は、sim に当てずに、定義と中身の要約を書く', () => {
    expect(draftRow('hand-sample', handFx, null, handDef)).toBe(`| hand-sample.json | (群) | — | 相手なし | (定義の出どころ #番号) | ${HAND_SIM} |`)
  })
  it('断られる place だけを足した物の下書きは、TS の sim に当てる', () => {
    const def = structuredClone(prioDef)
    def.inputs.push({ tick: 10, pos: [-1, 1, -16], action: 'place', hand: { on: [-1, 0, -16], face: 'up', item: 'stone', result: 'Fail' } })
    expect(draftRow('priority-on-vs-lamp', prio, null, def)).toBe('| priority-on-vs-lamp.json | (群) | — | 相手なし | (定義の出どころ #番号) | 一致 |')
  })
  it('生成済みがあれば、置く・壊すを持つ定義でも対象外と書かない', () => {
    expect(draftRow('hand-sample', handFx, handFx, handDef)).toBe('| hand-sample.json | (群) | 0 | 同じ | — | — |')
  })
  it('差は数と、最初の tick と座標と、差の列の印で書く', () => {
    expect(diffCell([])).toBe('0')
    expect(diffCell([{ tick: 3, pos: '1,1,0', expected: 'a', actual: 'b' }, { tick: 4, pos: '1,1,0', expected: 'a', actual: 'b' }])).toBe('2 (最初は tick 3 の 1,1,0・印 b9a68034)')
  })
})
