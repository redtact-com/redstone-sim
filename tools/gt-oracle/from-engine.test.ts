import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCommitted, outOfSimCell, TABLE_HEADER, type CommittedContext } from './committed.js'
import { copyProcedures, placeOf, run } from './from-engine.js'
import { buildPlan, resolveDefinition, unsupported, type Definition } from './gen-datapack.js'
import { handDef, handResult } from './hand-sample.js'
import { engineInputs, localOnly, type DefinitionInput, type InputRecord, type PlaceHand } from './hand.js'
import { repoRoot } from './provenance.js'
import { fixtureText, resultToFixture, type OracleResult, type OracleRunSummary } from './to-fixture.js'

// rse gen の手順を定義へ写す道具 (PR #460 の方針 §6・redstone-engine の docs/random-circuits.md §1) を、手で書いた手順と run で回す。
// 実機も Docker も使わない

const tmp = mkdtempSync(join(tmpdir(), 'gt-from-engine-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let count = 0
const fresh = (): string => { const d = join(tmp, `d${count++}`); mkdirSync(d); return d }
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf-8')) as T

type Pos = [number, number, number]
const AT: Pos = [2, 1, 2]
const SNEAK_ANY = { sneak: true, result: 'any' }

/** rse gen の書く形の手順 (6 つの欄だけ・この並び)。床は 5 × 5 の石 */
function procedure(name: string, inputs: unknown[], ticks = 16): Record<string, unknown> {
  const blocks = []
  for (let z = 0; z <= 4; z++) for (let x = 0; x <= 4; x++) blocks.push({ pos: [x, 0, z], block: 'stone' })
  return { name, description: `rse gen live 種 0x0 の候補 0 (見本 ${name})`, ticks, region: { from: [0, 0, 0], to: [4, 2, 4] }, blocks, inputs }
}
function writeProcedures(dir: string, procs: Record<string, unknown>[]): void {
  for (const p of procs) writeFileSync(join(dir, `${String(p.name)}.json`), JSON.stringify(p, null, 1))
}

describe('方針 §6 の表: 置く手 1 つの写し方', () => {
  it('ダスト・ランプ・RB・石・銅の電球は、真下の上の面を押し、yaw 0 で、名前だけを書く (持ち物はダストだけ redstone)。読み直しで決まる値は読まずに落とす', () => {
    const plain = (item: string) => ({ on: [2, 0, 2], face: 'up', item, yaw: 0, ...SNEAK_ANY })
    expect(placeOf(AT, 'redstone_wire[east=none,north=none,power=0,south=none,west=none]')).toEqual({ block: 'redstone_wire', hand: plain('redstone') })
    expect(placeOf(AT, 'redstone_wire[east=side,north=up,power=15,south=none,west=side]')).toEqual({ block: 'redstone_wire', hand: plain('redstone') })
    expect(placeOf(AT, 'redstone_lamp[lit=false]')).toEqual({ block: 'redstone_lamp', hand: plain('redstone_lamp') })
    expect(placeOf(AT, 'redstone_lamp[lit=true]')).toEqual({ block: 'redstone_lamp', hand: plain('redstone_lamp') })
    expect(placeOf(AT, 'redstone_block')).toEqual({ block: 'redstone_block', hand: plain('redstone_block') })
    expect(placeOf(AT, 'stone')).toEqual({ block: 'stone', hand: plain('stone') })
    expect(placeOf(AT, 'copper_bulb[lit=true,powered=true]')).toEqual({ block: 'copper_bulb', hand: plain('copper_bulb') })
  })

  it('リピーターとコンパレーターは、真下の上の面を押し、facing の逆を向いて置く。定義の block は名前と facing (locked は落とす)', () => {
    // 0 = 南・90 = 西・180 = 北・-90 = 東。facing=west は東を向いて置く (方針 §1 の例)
    const want: Record<string, number> = { north: 0, south: 180, west: -90, east: 90 }
    for (const [facing, yaw] of Object.entries(want)) {
      for (const locked of ['false', 'true']) {
        expect(placeOf(AT, `repeater[delay=1,facing=${facing},locked=${locked},powered=false]`), facing)
          .toEqual({ block: `repeater[facing=${facing}]`, hand: { on: [2, 0, 2], face: 'up', item: 'repeater', yaw, ...SNEAK_ANY } })
      }
      expect(placeOf(AT, `comparator[facing=${facing},mode=compare,powered=false]`), facing)
        .toEqual({ block: `comparator[facing=${facing}]`, hand: { on: [2, 0, 2], face: 'up', item: 'comparator', yaw, ...SNEAK_ANY } })
    }
  })

  it('レバーとボタン: 床付きは真下の上の面を facing を向いて、天井付きは真上の下の面を、壁付きは facing の逆の隣の facing の面を (yaw 0) 押す', () => {
    const yaw: Record<string, number> = { south: 0, west: 90, north: 180, east: -90 }
    const step: Record<string, Pos> = { north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] }
    for (const item of ['lever', 'stone_button', 'oak_button']) {
      for (const facing of Object.keys(yaw)) {
        const state = (face: string) => `${item}[face=${face},facing=${facing},powered=false]`
        const block = (face: string) => `${item}[face=${face},facing=${facing}]`
        expect(placeOf(AT, state('floor'))).toEqual({ block: block('floor'), hand: { on: [2, 0, 2], face: 'up', item, yaw: yaw[facing], ...SNEAK_ANY } })
        expect(placeOf(AT, state('ceiling'))).toEqual({ block: block('ceiling'), hand: { on: [2, 2, 2], face: 'down', item, yaw: yaw[facing], ...SNEAK_ANY } })
        const on = AT.map((v, k) => v - step[facing][k])
        expect(placeOf(AT, state('wall'))).toEqual({ block: block('wall'), hand: { on, face: facing, item, yaw: 0, ...SNEAK_ANY } })
      }
    }
  })

  it('写さない置く手: delay が 1 でない・mode が compare でない・powered が true・表に無いブロック・向きと付き方の誤り', () => {
    const refused = [
      'repeater[delay=2,facing=north,locked=false,powered=false]',
      'comparator[facing=north,mode=subtract,powered=false]',
      'repeater[delay=1,facing=north,locked=false,powered=true]',
      'comparator[facing=north,mode=compare,powered=true]',
      'lever[face=floor,facing=north,powered=true]',
      'stone_button[face=wall,facing=east,powered=true]',
      'oak_button[face=ceiling,facing=south,powered=true]',
      'observer[facing=north,powered=false]',
      'redstone_torch[lit=true]',
      'repeater[delay=1,facing=up,locked=false,powered=false]',
      'lever[face=side,facing=north,powered=false]',
      'lever[powered=false]',
      'not a state',
    ]
    for (const s of refused) expect(typeof placeOf(AT, s), s).toBe('string')
    expect(placeOf(AT, 'repeater[delay=4,facing=north,locked=false,powered=false]')).toBe('repeater の delay が 1 でない (4)')
    expect(placeOf(AT, 'observer[facing=north,powered=false]')).toBe('表に無いブロック observer')
  })
})

describe('手順のフォルダを写す', () => {
  const inputs = [
    { tick: 0, pos: [1, 1, 1], action: 'place', block: 'redstone_block' },
    { tick: 0, pos: [2, 1, 1], action: 'place', block: 'redstone_lamp[lit=false]' },
    { tick: 0, pos: [2, 1, 1], action: 'place', block: 'repeater[delay=1,facing=west,locked=false,powered=false]' },
    { tick: 2, pos: [3, 1, 1], action: 'place', block: 'lever[face=wall,facing=east,powered=false]' },
    { tick: 3, pos: [3, 1, 1], action: 'use' },
    { tick: 5, pos: [1, 1, 1], action: 'break' },
    { tick: 6, pos: [0, 1, 0], action: 'break' },
  ]

  it('1 本 1 ファイルで写す。欄は name・description・mcVersion・ticks・region・blocks・inputs の並び。break は before: any、use はそのまま', () => {
    const [P, D] = [fresh(), join(fresh(), 'defs')]
    const proc = procedure('live-0-00000', inputs)
    writeProcedures(P, [proc])
    const r = copyProcedures(P, D)
    expect(r).toMatchObject({ code: 0, err: [], written: ['live-0-00000'] })
    expect(r.out[0]).toBe('1 本のうち、写した 1 本・写さなかった 0 本')
    const def = readJson<Definition>(join(D, 'live-0-00000.json'))
    expect(Object.keys(def)).toEqual(['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs'])
    expect(def).toMatchObject({ name: proc.name, description: proc.description, mcVersion: '26.3', ticks: 16, region: proc.region, blocks: proc.blocks })
    expect(def.inputs).toEqual([
      { tick: 0, pos: [1, 1, 1], action: 'place', block: 'redstone_block', hand: { on: [1, 0, 1], face: 'up', item: 'redstone_block', yaw: 0, ...SNEAK_ANY } },
      { tick: 0, pos: [2, 1, 1], action: 'place', block: 'redstone_lamp', hand: { on: [2, 0, 1], face: 'up', item: 'redstone_lamp', yaw: 0, ...SNEAK_ANY } },
      { tick: 0, pos: [2, 1, 1], action: 'place', block: 'repeater[facing=west]', hand: { on: [2, 0, 1], face: 'up', item: 'repeater', yaw: -90, ...SNEAK_ANY } },
      { tick: 2, pos: [3, 1, 1], action: 'place', block: 'lever[face=wall,facing=east]', hand: { on: [2, 1, 1], face: 'east', item: 'lever', yaw: 0, ...SNEAK_ANY } },
      { tick: 3, pos: [3, 1, 1], action: 'use' },
      { tick: 5, pos: [1, 1, 1], action: 'break', hand: { before: 'any' } },
      { tick: 6, pos: [0, 1, 0], action: 'break', hand: { before: 'any' } },
    ])
    // hand のキーの並びは README の表の順 (on・face・item・yaw・sneak・result)
    expect(Object.keys((def.inputs[2] as DefinitionInput).hand!)).toEqual(['on', 'face', 'item', 'yaw', 'sneak', 'result'])
    // 撮る前の形の検査と計画を通る。置き場には置けない (any があるため) ことも見張りが言う
    expect(unsupported(def)).toEqual([])
    expect(buildPlan('26.3', [{ def, source: '--dir/live-0-00000.json' }]).fixtures).toHaveLength(1)
    expect(localOnly(def.inputs).length).toBeGreaterThan(0)
  })

  it('写せない本は書かずに `名前: 理由` を 1 行ずつ出し、残りは写す (終了コード 1)。本数は理由ごとに出す', () => {
    const [P, D] = [fresh(), fresh()]
    writeProcedures(P, [
      procedure('rest-0-00001', inputs),
      procedure('rest-0-00002', [...inputs, { tick: 7, pos: [4, 1, 4], action: 'place', block: 'repeater[delay=3,facing=north,locked=false,powered=false]' }]),
      procedure('rest-0-00003', [{ tick: 1, pos: [4, 1, 4], action: 'place', block: 'comparator[facing=north,mode=subtract,powered=false]' }]),
      { ...procedure('rest-0-00004', inputs), expect: [] },
      procedure('rest-0-00006', [{ tick: 1, pos: [4, 1, 4], action: 'place', block: 'observer[facing=north,powered=false]' }]),
      // 押すマスが範囲の外 (撮る前の形の検査で止まる物)
      procedure('rest-0-00007', [{ tick: 1, pos: [4, 2, 4], action: 'place', block: 'lever[face=ceiling,facing=north,powered=false]' }]),
      procedure('rest-0-00008', [{ tick: 1, pos: [4, 1, 4], action: 'setblock', block: 'stone' }]),
      (({ description: _d, ...p }) => p)(procedure('rest-0-00011', inputs)),
      procedure('rest-0-00012', [{ tick: 1, pos: [4, 1, 4], action: 'use', block: 'stone' }]),
    ])
    writeFileSync(join(P, 'rest-0-00010.json'), '{ 読めない')
    writeFileSync(join(P, 'rest-0-00005.json'), JSON.stringify(procedure('rest-0-00009', inputs)))
    const r = copyProcedures(P, D)
    expect(r.code).toBe(1)
    expect(r.written).toEqual(['rest-0-00001'])
    expect(readdirSync(D)).toEqual(['rest-0-00001.json'])
    expect(r.err).toEqual([
      'rest-0-00002: tick 7 の place [4,1,4]: repeater の delay が 1 でない (3)',
      'rest-0-00003: tick 1 の place [4,1,4]: comparator の mode が compare でない (subtract)',
      'rest-0-00004: 手順に無いはずの欄 expect',
      'rest-0-00005: name が "rest-0-00009" で、ファイルの名前と違う',
      'rest-0-00006: tick 1 の place [4,1,4]: 表に無いブロック observer',
      'rest-0-00007: tick 1 の place [4,2,4]: hand.on が範囲の外',
      'rest-0-00008: tick 1 の setblock [4,1,4]: 写さない action',
      'rest-0-00010: JSON が読めない',
      'rest-0-00011: 欄が無い description',
      'rest-0-00012: tick 1 の use [4,1,4]: 欄が tick・pos・action・block (tick・pos・action のはず)',
    ])
    expect(r.out[0]).toBe('11 本のうち、写した 1 本・写さなかった 10 本')
    expect(r.out).toContain('  1 本: repeater の delay が 1 でない')
    expect(r.out).toContain('  1 本: 表に無いブロック observer')
  })

  it('定義のフォルダが無ければ作る。同じ名前の定義は書き直す (同じ束を流し直しても、前の定義を撮らない)', () => {
    const P = fresh()
    const D = join(fresh(), 'a', 'b')
    writeProcedures(P, [procedure('start-0-00000', inputs)])
    expect(copyProcedures(P, D).code).toBe(0)
    writeFileSync(join(D, 'start-0-00000.json'), '前の定義\n')
    expect(copyProcedures(P, D).code).toBe(0)
    expect(readJson<Definition>(join(D, 'start-0-00000.json')).name).toBe('start-0-00000')
  })

  it('name の形と ticks の値は見ない (縮める台本が -cut・-full・-rN-M の名前と短い ticks を渡す)', () => {
    const [P, D] = [fresh(), fresh()]
    const names = ['live-61-00249-cut', 'live-61-00249-full', 'live-61-00249-r3-7', 'x']
    writeProcedures(P, names.map(n => procedure(n, inputs.slice(0, 2), 1)))
    const r = copyProcedures(P, D)
    expect(r.code).toBe(0)
    expect(r.written).toEqual([...names].sort())
    expect(readJson<Definition>(join(D, 'live-61-00249-cut.json')).ticks).toBe(1)
  })

  it('理由が 2 つあっても、標準エラーは 1 本 1 行 (縮める台本の reasonsFrom は、行の頭の名前で拾い、改行の後を落とす)', () => {
    const [P, D] = [fresh(), fresh()]
    writeProcedures(P, [procedure('live-0-00001', [
      { tick: 1, pos: [4, 1, 4], action: 'place', block: 'observer[facing=north,powered=false]' },
      { tick: 2, pos: [3, 1, 4], action: 'place', block: 'repeater[delay=2,facing=north,locked=false,powered=false]' },
    ])])
    const r = copyProcedures(P, D)
    expect(r.code).toBe(1)
    expect(r.err).toEqual(['live-0-00001: tick 1 の place [4,1,4]: 表に無いブロック observer / tick 2 の place [3,1,4]: repeater の delay が 1 でない (2)'])
    expect(r.err[0]).not.toContain('\n')
  })

  it('縮めた形の手順も写す: ticks 0 で手が全部 tick 0 の -cut と、最後の手が tick = ticks の -rN-M', () => {
    const [P, D] = [fresh(), fresh()]
    writeProcedures(P, [
      procedure('start-61-00002-cut', inputs.slice(0, 3), 0),
      procedure('live-61-00003-r0-1', [inputs[0], { tick: 2, pos: [3, 1, 1], action: 'place', block: 'lever[face=wall,facing=east,powered=false]' }], 2),
    ])
    const r = copyProcedures(P, D)
    expect(r).toMatchObject({ code: 0, err: [], written: ['live-61-00003-r0-1', 'start-61-00002-cut'] })
    const cut = readJson<Definition>(join(D, 'start-61-00002-cut.json'))
    const last = readJson<Definition>(join(D, 'live-61-00003-r0-1.json'))
    expect([cut.ticks, cut.inputs.map(i => i.tick)]).toEqual([0, [0, 0, 0]])
    expect([last.ticks, last.inputs.map(i => i.tick)]).toEqual([2, [0, 2]])
  })

  it('壊れた手順 (place の pos が null) は、その 1 本だけを写さずに続ける。手順と定義のフォルダが同じなら、何も書かずに 2', () => {
    const [P, D] = [fresh(), fresh()]
    writeProcedures(P, [
      procedure('a', inputs.slice(0, 2)),
      procedure('b', [{ tick: 0, pos: null, action: 'place', block: 'stone' }]),
      procedure('c', inputs.slice(0, 2)),
    ])
    const r = copyProcedures(P, D)
    expect(r.code).toBe(1)
    expect(r.written).toEqual(['a', 'c'])
    expect(r.err).toHaveLength(1)
    expect(r.err[0]).toMatch(/^b: (tick 0 の place null: )?写せない形 \(TypeError: /)
    const before = readdirSync(P).map(f => readFileSync(join(P, f), 'utf-8'))
    expect(run([P, P]).code).toBe(2)
    expect(run([P, join(P, '.')]).code).toBe(2)
    expect(readdirSync(P).map(f => readFileSync(join(P, f), 'utf-8'))).toEqual(before)
  })

  it('引数の誤りは終了コード 2 で、何も書かない', () => {
    const P = fresh()
    writeProcedures(P, [procedure('live-0-00000', inputs)])
    const file = join(P, 'live-0-00000.json')
    const D = join(fresh(), 'none')
    for (const args of [[], [P], [P, D, 'extra'], ['--x', P], [join(P, 'missing'), D], [file, D], [fresh(), D], [P, file]]) {
      expect(run(args).code, args.join(' ')).toBe(2)
    }
    expect(existsSync(D)).toBe(false)
  })
})

// ─── 埋める出し方 ──────────────────────────────────────────────────

/** 本物と同じ形の run のフォルダ (計画・結果・_run.json) */
function makeRun(defs: readonly Definition[], results: readonly OracleResult[], summary: Partial<OracleRunSummary> = {}): string {
  const dir = fresh()
  mkdirSync(join(dir, 'results'))
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(buildPlan('26.3', defs.map(def => ({ def, source: `--dir/${def.name}.json` })))))
  for (const r of results) writeFileSync(join(dir, 'results', `${r.name}.json`), JSON.stringify(r))
  const full: OracleRunSummary = {
    oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, bootMs: 1, driveMs: 1, enabledFeatures: ['minecraft:vanilla'], gameRules: {},
    fixtures: results.map(r => ({ name: r.name, ok: true, wallMs: 1, chunkWaitTicks: 0, chunkWaitMs: 0 })), ...summary,
  }
  writeFileSync(join(dir, 'results', '_run.json'), JSON.stringify(full))
  return dir
}

/** 見本 (hand-sample) から、断られた手 (3 番目) を落とし、写す道具の出す形 (result: any・block は名前と向き・before: any) にした物 */
const REFUSED = 2
const anyDef: Definition = {
  ...handDef,
  inputs: handDef.inputs.filter((_, k) => k !== REFUSED).map((i): DefinitionInput => {
    if (i.action === 'place') return { ...i, block: String(i.block).replace(/\[lit=[a-z]+\]$/, '').replace(/,powered=[a-z]+\]$/, ']'), hand: { ...i.hand, result: 'any' } as DefinitionInput['hand'] }
    if (i.action === 'break') return { ...i, hand: { ...i.hand, before: 'any' } }
    return i
  }),
}
const anyResult = (): OracleResult => {
  const r = handResult(100)
  return { ...r, inputs: r.inputs.filter((_, k) => k !== REFUSED) }
}

describe('埋める出し方 (--fill)', () => {
  it('断られた手が 1 つでもあれば、何も書かずに止まる (終了コード 1)', () => {
    const D = fresh()
    const r = run(['--fill', makeRun([handDef], [handResult(100)]), D])
    expect(r.code).toBe(1)
    expect(r.err).toEqual(['hand-sample: tick 0 の place [2,1,1] が断られた (Fail)。断られた手を落としてから撮り直す'])
    expect(r.written).toEqual([])
    expect(readdirSync(D)).toEqual([])
  })

  it('result を Success に、block と before を記録の全部の値に埋める。use と hand のほかの欄はそのまま', () => {
    const D = join(fresh(), 'defs')
    const r = run(['--fill', makeRun([anyDef], [anyResult()]), D])
    expect(r).toMatchObject({ code: 0, err: [], written: ['hand-sample'] })
    const def = readJson<Definition>(join(D, 'hand-sample.json'))
    expect(Object.keys(def)).toEqual(['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs'])
    expect(def.inputs).toEqual([
      { tick: 0, pos: [1, 1, 1], action: 'place', block: 'redstone_block', hand: { on: [1, 0, 1], face: 'up', item: 'redstone_block', result: 'Success' } },
      { tick: 0, pos: [2, 1, 1], action: 'place', block: 'redstone_lamp[lit=true]', hand: { on: [2, 0, 1], face: 'up', item: 'redstone_lamp', result: 'Success' } },
      { tick: 0, pos: [4, 1, 1], action: 'place', block: 'lever[face=floor,facing=north,powered=false]', hand: { on: [4, 0, 1], face: 'up', hit: [0.5, 1, 0.25], item: 'lever', yaw: 180, pitch: 30, result: 'Success' } },
      { tick: 1, pos: [4, 1, 1], action: 'use' },
      { tick: 2, pos: [1, 1, 1], action: 'break', hand: { before: 'redstone_block' } },
      { tick: 2, pos: [0, 1, 1], action: 'break', hand: { before: 'air', mode: 'creative' } },
    ])
    // hand のキーの並びは README の表の順 (on・face・item・hit・yaw・pitch・sneak・result・before・mode)
    expect(def.inputs.map(i => Object.keys(i.hand ?? {}).join())).toEqual([
      'on,face,item,result', 'on,face,item,result', 'on,face,item,hit,yaw,pitch,result', '', 'before', 'before,mode',
    ])
  })

  it('埋めた定義は、置き場の見張りを全部通る (埋める前の定義は、any で落ちる)', () => {
    const D = fresh()
    expect(run(['--fill', makeRun([anyDef], [anyResult()]), D]).code).toBe(0)
    const filled = readJson<Definition>(join(D, 'hand-sample.json'))
    expect(unsupported(filled)).toEqual([])
    expect(localOnly(filled.inputs)).toEqual([])
    const context = (def: Definition): CommittedContext => {
      const plan = buildPlan('26.3', [{ def, source: `tools/gt-oracle/definitions/${def.name}.json` }]).fixtures[0]
      const { queue: _q, orderTotal: _t, ...fx } = resultToFixture(plan, anyResult(), { at: '2026-12-04T00:00:00.000Z', commit: '0123456789abcdef0123456789abcdef01234567' }).fixture
      expect(fx.inputs).toEqual(engineInputs(filled.inputs))
      const row = `| ${def.name}.json | 置く・壊す | — | 相手なし | #458 の見本 | ${outOfSimCell(def, fx)} |`
      return {
        version: '26.3',
        files: new Map([[def.name, fixtureText(fx)]]),
        readme: ['# 見本', '', TABLE_HEADER, '|---|---|---|---|---|---|', row, '', '終わり', ''].join('\n'),
        entries: ['README.md', `${def.name}.json`],
        tracked: [
          'tools/gt-oracle/run.sh', 'tools/gt-oracle/README.md', 'tools/gt-oracle/committed.ts', 'tools/gt-oracle/java/gtoracle/Driver.java',
          `tools/gt-oracle/definitions/${def.name}.json`, 'conformance/26.3/README.md', `conformance/26.3/${def.name}.json`,
        ],
        definition: n => (n === def.name ? def : null),
        baseline: () => null,
        queueNames: [],
      }
    }
    expect(checkCommitted(context(filled))).toEqual([])
    expect(checkCommitted(context(anyDef)).map(p => p.rule)).toContain('inputs')
  })

  it('撮れていない run・同じ名前の定義がある時は、何も書かずに止まる。run の計画に無い名前は引数の誤り', () => {
    const noResult = run(['--fill', makeRun([anyDef], []), fresh()])
    expect(noResult.code).toBe(1)
    expect(noResult.err[0]).toMatch(/^hand-sample: /)
    const failed = run(['--fill', makeRun([anyDef], [anyResult()], { error: 'boom' }), fresh()])
    expect(failed.code).toBe(1)
    expect(failed.err[0]).toMatch(/run が失敗している: boom/)
    const D = fresh()
    writeFileSync(join(D, 'hand-sample.json'), '手で書いた定義\n')
    const exists = run(['--fill', makeRun([anyDef], [anyResult()]), D])
    expect(exists).toMatchObject({ code: 1, err: ['hand-sample: 同じ名前の定義がもうある (書き直さない)'], written: [] })
    expect(readFileSync(join(D, 'hand-sample.json'), 'utf-8')).toBe('手で書いた定義\n')
    expect(run(['--fill', makeRun([anyDef], [anyResult()]), fresh(), 'other']).code).toBe(2)
    expect(run(['--fill', fresh(), fresh()]).code).toBe(2)
    expect(run(['--fill', makeRun([anyDef], [anyResult()])]).code).toBe(2)
    const file = join(fresh(), 'file.json')
    writeFileSync(file, '{}\n')
    expect(run(['--fill', makeRun([anyDef], [anyResult()]), file]).code).toBe(2)
  })

  it('名前を渡せば、その本だけを埋める。置き場の手で書いた定義から期待を外して撮った run を埋めると、元と同じ期待に戻る (既定の result と before は書かれる)', () => {
    const def = resolveDefinition('hand-break-lamp-source').def
    const loose: Definition = {
      ...def,
      inputs: def.inputs.map(i => (i.action === 'place' ? { ...i, block: String(i.block).split('[')[0], hand: { ...i.hand, result: 'any' } as DefinitionInput['hand'] } : i)),
    }
    // 記録は、置き場の定義の期待どおりに置けた物
    const records = def.inputs.map(i => (i.action === 'place'
      ? { tick: i.tick, action: i.action, pos: i.pos, target: i.pos, pressed: 'minecraft:stone', pressedEmpty: false, before: 'minecraft:air', result: 'Success', handEmpty: true, block: `minecraft:${String(i.block)}`, gameTime: 100 + i.tick }
      : { tick: i.tick, action: i.action, pos: i.pos, mode: 'creative', before: 'minecraft:redstone_block', result: true, block: 'minecraft:air', gameTime: 100 + i.tick }))
    const board = { tick: 0, gameTime: 100, blocks: Object.fromEntries(def.blocks.map(b => [b.pos.join(','), `minecraft:${b.block}`])) }
    const result: OracleResult = {
      name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: 92, startGameTime: 100,
      chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1, inputs: records,
      ticks: Array.from({ length: def.ticks + 2 }, (_, k) => ({ ...board, tick: k - 1, gameTime: 100 + Math.max(k - 1, 0) })),
    }
    const D = fresh()
    const r = run(['--fill', makeRun([anyDef, loose], [anyResult(), result]), D, def.name])
    expect(r).toMatchObject({ code: 0, written: [def.name] })
    const filled = readJson<Definition>(join(D, `${def.name}.json`)).inputs
    expect(filled.map(({ hand: _h, ...i }) => i)).toEqual(def.inputs.map(({ hand: _h, ...i }) => i))
    expect(filled.map(i => i.hand)).toEqual(def.inputs.map(i => (i.action === 'place' ? { ...i.hand, result: 'Success' } : i.action === 'break' ? { before: 'redstone_block' } : undefined)))
  })

  it('run の 1 本でも埋められなければ、埋められる本も書かない。名指しすれば、埋められる本だけを書く', () => {
    const ok: Definition = { ...anyDef, name: 'hand-ok' }
    const dir = makeRun([ok, handDef], [{ ...anyResult(), name: 'hand-ok' }, handResult(100)])
    const D = fresh()
    const all = run(['--fill', dir, D])
    expect(all).toMatchObject({ code: 1, written: [] })
    expect(all.err).toEqual(['hand-sample: tick 0 の place [2,1,1] が断られた (Fail)。断られた手を落としてから撮り直す'])
    expect(readdirSync(D)).toEqual([])
    expect(run(['--fill', dir, D, 'hand-ok'])).toMatchObject({ code: 0, written: ['hand-ok'] })
    expect(readdirSync(D)).toEqual(['hand-ok.json'])
  })

  it('break の before は、壊す前の状態の全部の値にする (プロパティごと)。hand の表に無い欄は捨てずに後ろへ残す', () => {
    const r = anyResult()
    const at = anyDef.inputs.findIndex(i => i.action === 'break')
    r.inputs[at] = { ...r.inputs[at], before: 'minecraft:lever[powered=true,facing=north,face=floor]' }
    const def: Definition = { ...anyDef, inputs: anyDef.inputs.map((i, k) => (k === at ? { ...i, hand: { ...i.hand, note: 'x' } as unknown as DefinitionInput['hand'] } : i)) }
    const D = fresh()
    expect(run(['--fill', makeRun([def], [r]), D]).code).toBe(0)
    const filled = readJson<Definition>(join(D, 'hand-sample.json')).inputs[at]
    expect(filled.hand).toEqual({ before: 'lever[face=floor,facing=north,powered=true]', note: 'x' })
    expect(Object.keys(filled.hand!)).toEqual(['before', 'note'])
  })

  it('result: any の place の記録が Pass でも、断られた手として何も書かずに止まる。use の戻りが Success でない時も、断られた手の理由を一緒に出す', () => {
    const at = anyDef.inputs.findIndex(i => i.action === 'place' && i.pos.join() === '2,1,1')
    const pass = anyResult()
    pass.inputs[at] = { ...pass.inputs[at], result: 'Pass', handEmpty: false, before: 'minecraft:air', block: 'minecraft:air' }
    const D = fresh()
    expect(run(['--fill', makeRun([anyDef], [pass]), D])).toMatchObject({
      code: 1, written: [], err: ['hand-sample: tick 0 の place [2,1,1] が断られた (Pass)。断られた手を落としてから撮り直す'],
    })
    expect(readdirSync(D)).toEqual([])
    const both = handResult(100)
    const use = handDef.inputs.findIndex(i => i.action === 'use')
    both.inputs[use] = { ...both.inputs[use], result: 'Pass' }
    const r = run(['--fill', makeRun([handDef], [both]), D])
    expect(r.code).toBe(1)
    expect(r.err).toHaveLength(1)
    expect(r.err[0]).toMatch(/^hand-sample: use の結果が Pass .* \/ tick 0 の place \[2,1,1\] が断られた \(Fail\)。断られた手を落としてから撮り直す$/)
  })

  it('写す道具の出した hand (yaw・sneak) は、埋めても残る (result: Success を足すだけ)', () => {
    const [P, D] = [fresh(), fresh()]
    const procInputs = [
      { tick: 0, pos: [1, 1, 1], action: 'place', block: 'redstone_block' },
      { tick: 0, pos: [2, 1, 1], action: 'place', block: 'repeater[delay=1,facing=west,locked=false,powered=false]' },
      { tick: 1, pos: [3, 1, 1], action: 'place', block: 'lever[face=floor,facing=east,powered=false]' },
      { tick: 2, pos: [3, 1, 1], action: 'use' },
      { tick: 3, pos: [1, 1, 1], action: 'break' },
    ]
    writeProcedures(P, [procedure('live-0-00009', procInputs, 4)])
    expect(copyProcedures(P, D).code).toBe(0)
    const copied = readJson<Definition>(join(D, 'live-0-00009.json'))
    const full: Record<string, string> = { '1,1,1': 'redstone_block', '2,1,1': 'repeater[delay=1,facing=west,locked=false,powered=true]', '3,1,1': 'lever[face=floor,facing=east,powered=false]' }
    const records: InputRecord[] = copied.inputs.map(i => ({
      tick: i.tick, action: i.action, pos: i.pos, gameTime: 100 + i.tick,
      ...(i.action === 'place' ? { target: i.pos, pressed: 'minecraft:stone', pressedEmpty: false, before: 'minecraft:air', result: 'Success', handEmpty: true, block: `minecraft:${full[i.pos.join()]}` }
        : i.action === 'break' ? { mode: 'creative', before: 'minecraft:redstone_block', result: true, block: 'minecraft:air' }
          : { result: 'Success', consumesAction: true }),
    }))
    const board = { blocks: Object.fromEntries(copied.blocks.map(b => [b.pos.join(','), `minecraft:${b.block}`])) }
    const result: OracleResult = {
      name: copied.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: 92, startGameTime: 100,
      chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1, inputs: records,
      ticks: Array.from({ length: copied.ticks + 2 }, (_, k) => ({ ...board, tick: k - 1, gameTime: 100 + Math.max(k - 1, 0) })),
    }
    const out = fresh()
    expect(run(['--fill', makeRun([copied], [result]), out])).toMatchObject({ code: 0, written: ['live-0-00009'] })
    const filled = readJson<Definition>(join(out, 'live-0-00009.json')).inputs
    const places = copied.inputs.flatMap((i, k) => (i.action === 'place' ? [k] : []))
    for (const k of places) {
      expect(filled[k].hand).toEqual({ ...(copied.inputs[k].hand as PlaceHand), result: 'Success' })
      expect(Object.keys(filled[k].hand!).join()).toBe('on,face,item,yaw,sneak,result')
      expect(filled[k].block).toBe(full[filled[k].pos.join()])
    }
    expect((filled[1].hand as PlaceHand).yaw).toBe(-90)
  })
})

// 命令として呼ぶ (縮める台本と束の台本は、終了コードと標準エラーの `名前: 理由` だけを読む)
describe('命令として呼ぶ', { timeout: 60_000 }, () => {
  const tool = join(repoRoot, 'tools', 'gt-oracle', 'from-engine.ts')
  const inputs = [{ tick: 0, pos: [1, 1, 1], action: 'place', block: 'redstone_block' }, { tick: 1, pos: [1, 1, 1], action: 'break' }]
  const call = (path: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', path, ...args], { cwd: repoRoot, encoding: 'utf-8' })
  const mixed = (): string => {
    const P = fresh()
    writeProcedures(P, [
      procedure('rest-0-00001', inputs),
      procedure('rest-0-00002', [{ tick: 1, pos: [4, 1, 4], action: 'place', block: 'observer[facing=north,powered=false]' }]),
    ])
    return P
  }

  it('写せない本があれば 1。標準エラーは `名前: 理由` の行だけ、標準出力は本数の行。全部写せれば 0', () => {
    const D = fresh()
    const r = call(tool, mixed(), D)
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toBe('rest-0-00002: tick 1 の place [4,1,4]: 表に無いブロック observer\n')
    expect(r.stdout.split('\n')[0]).toBe('2 本のうち、写した 1 本・写さなかった 1 本')
    expect(readdirSync(D)).toEqual(['rest-0-00001.json'])
    const P = fresh()
    writeProcedures(P, [procedure('rest-0-00003', inputs)])
    expect(call(tool, P, fresh()).status).toBe(0)
  })

  it('引数の誤りと、手順と定義のフォルダが同じ時は 2 で、何も書かない', () => {
    const D = join(fresh(), 'none')
    expect(call(tool).status).toBe(2)
    expect(call(tool, mixed()).status).toBe(2)
    expect(call(tool, '--fill', mixed()).status).toBe(2)
    expect(existsSync(D)).toBe(false)
    const P = mixed()
    const before = readdirSync(P).map(f => readFileSync(join(P, f), 'utf-8'))
    expect(call(tool, P, P).status).toBe(2)
    expect(readdirSync(P).map(f => readFileSync(join(P, f), 'utf-8'))).toEqual(before)
  })

  it('リンクを通した道筋で呼んでも、同じに動く (何もせずに 0 で終わらない)', () => {
    const link = join(fresh(), 'from-engine.ts')
    symlinkSync(tool, link)
    const [D1, D2] = [fresh(), fresh()]
    const P = mixed()
    const direct = call(tool, P, D1)
    const linked = call(link, P, D2)
    expect([linked.status, linked.stdout, linked.stderr]).toEqual([direct.status, direct.stdout, direct.stderr])
    expect(readdirSync(D2)).toEqual(readdirSync(D1))
    expect(call(link).status).toBe(2)
  })
})
