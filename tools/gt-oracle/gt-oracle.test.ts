import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildDatapack, buildPlan, COMMAND_ACTIONS, definitionsDir, definitionsIn, FROZEN_RULES, harnessDefinitionsDir, resolveDefinition,
  SUPPORTED_ACTIONS, unsupported,
  type Definition,
} from './gen-datapack.js'
import { fixtureText, resultToFixture, type OracleResult } from './to-fixture.js'
import { diffAgainstBaseline, diffRuns, formatBaselineReport, rawBoards } from './compare.js'
import { extractedProblems, KNOWN_SERVER_SHA1, parseBundleList } from './fetch-jar.js'
import { handDef, handInputs, handResult } from './hand-sample.js'
import { repoRoot, type Provenance, type RunProvenance } from './provenance.js'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'

// 実機 (26.3 の jar) を使わずに確かめられる部分だけを見る。
// 撮る所は tools/gt-oracle/run.sh を手元で回して確かめる (CI では動かさない。EULA の同意が要る)

const lamp = resolveDefinition('lamp-off-delay')

/**
 * 1.21.1 の定義 (tools/mc-harness/fixtures) に相手が無い、26.3 だけの定義。ここに名指しした物のほかは、
 * 相手が無ければ落ちる (綴りの間違いと、定義でない json の持ち込みを止める)。
 * priority-* は優先度 (TickPriority) を、repeater-locked-front-update は locked だけが変わった時の前方更新 (V07 §4.12) を見張る物。
 * この 2 つの定義の出どころは #449 のコメント。
 * hand-* はプレイヤーの置く・壊すで組む 11 本 (#458)。定義の出どころは PR #460 の方針 §7
 */
const ONLY_26_3 = [
  'hand-block-then-repeater',
  'hand-break-lamp-source',
  'hand-break-restore',
  'hand-lamp-off-first-wins',
  'hand-look-sneak',
  'hand-order-lamp-first',
  'hand-order-repeater-first',
  'hand-place-order-a',
  'hand-place-order-b',
  'hand-repeater-ring',
  'hand-repeater-then-block',
  'priority-face-to-face',
  'priority-off-vs-self-off',
  'priority-on-vs-button',
  'priority-on-vs-lamp',
  'priority-on-vs-self-off-lock',
  'priority-series-vs-self-off',
  'priority-side-lock',
  'repeater-locked-front-update',
]

describe('定義 (tools/gt-oracle/definitions)', () => {
  it('26.3 だけの定義は名指しした物だけで、形が定義の欄だけ', () => {
    const harness = new Set(readdirSync(harnessDefinitionsDir))
    const alone = readdirSync(definitionsDir).filter(f => f.endsWith('.json') && !harness.has(f)).sort()
    expect(alone).toEqual(ONLY_26_3.map(n => `${n}.json`))
    for (const name of ONLY_26_3) {
      const def = JSON.parse(readFileSync(join(definitionsDir, `${name}.json`), 'utf-8')) as Definition
      expect(Object.keys(def), name).toEqual(['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs'])
      expect([def.name, def.mcVersion], name).toEqual([name, '26.3'])
      expect(unsupported(def), name).toEqual([])
    }
  })

  it('ほかは、1.21.1 の定義と player と mcVersion のほかは同じ (同じ回路で比べる)', () => {
    for (const f of readdirSync(definitionsDir).filter(f => f.endsWith('.json')).filter(n => !ONLY_26_3.includes(n.replace(/\.json$/, '')))) {
      const ours = JSON.parse(readFileSync(join(definitionsDir, f), 'utf-8')) as Definition
      const theirs = JSON.parse(readFileSync(join(harnessDefinitionsDir, f), 'utf-8')) as Definition
      const { player: _p, mcVersion: _a, ...a } = theirs
      const { mcVersion: _b, ...b } = ours
      expect(b, f).toEqual(a)
      expect(ours.mcVersion, f).toBe('26.3')
    }
  })

  it('gt-oracle の定義を先に探し、無ければ今のハーネスの定義を使う', () => {
    expect(lamp.source).toBe('tools/gt-oracle/definitions/lamp-off-delay.json')
    expect(resolveDefinition('repeater-chain-off').source).toBe('tools/mc-harness/fixtures/repeater-chain-off.json')
    expect(() => resolveDefinition('no-such-fixture')).toThrow('定義が無い')
  })
})

describe('O1 で撮れない定義を先に止める', () => {
  const base = lamp.def
  it('縦切りの 2 本は撮れる', () => {
    expect(unsupported(base)).toEqual([])
    expect(unsupported(resolveDefinition('lever-wire-lamp').def)).toEqual([])
  })
  it('step・lectern・レバーの setblock・注入は止める', () => {
    expect(unsupported({ ...base, inputs: [{ tick: 1, pos: [0, 1, 0], action: 'step' }] })[0]).toContain('step')
    expect(unsupported({
      ...base, inputs: [{ tick: 1, pos: [0, 1, 0], action: 'setblock', block: 'lever[face=floor,facing=north,powered=true]' }],
    })[0]).toContain('支えブロック')
    expect(unsupported({
      ...base, inputs: [{ tick: 1, pos: [0, 1, 0], action: 'setblock', block: 'redstone_block' }],
    })).toEqual([])
    expect(unsupported({ ...base, blocks: [{ pos: [0, 0, 0], block: 'lectern', lectern: { page: 0, pages: 3 } }] })).toHaveLength(1)
    expect(unsupported({ ...base, trustAuthored: true })).toHaveLength(1)
  })
})

describe('--dir (リポに置かない定義)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gt-dir-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ['zz-b', 'zz-a']) writeFileSync(join(dir, `${name}.json`), JSON.stringify({ ...handDef, name }))
  // リポにもある名前でも、フォルダの物を使う
  writeFileSync(join(dir, 'lamp-off-delay.json'), JSON.stringify({ ...lamp.def, ticks: 3 }))
  writeFileSync(join(dir, 'memo.txt'), 'x')

  it('フォルダの定義を、名前の順に全部読む。名前を渡せば、その順に読む', () => {
    expect(definitionsIn(dir).map(d => [d.def.name, d.source])).toEqual(
      ['lamp-off-delay', 'zz-a', 'zz-b'].map(n => [n, `--dir/${n}.json`]))
    expect(definitionsIn(dir, ['zz-b', 'lamp-off-delay']).map(d => [d.def.name, d.def.ticks])).toEqual([['zz-b', 8], ['lamp-off-delay', 3]])
  })
  it('無い名前・name の違う物・空のフォルダは止める', () => {
    // フォルダに無ければ、リポにあっても使わない
    expect(() => definitionsIn(dir, ['lever-wire-lamp'])).toThrow('定義が無い')
    const other = join(dir, 'sub')
    mkdirSync(other)
    expect(() => definitionsIn(other)).toThrow('に定義が無い')
    writeFileSync(join(other, 'zz-c.json'), JSON.stringify(handDef))
    expect(() => definitionsIn(other)).toThrow('name が hand-sample でファイル名と違う')
  })
})

describe('入力の種類', () => {
  it('コマンドと、プレイヤーの操作', () => {
    expect([...COMMAND_ACTIONS].sort()).toEqual(['item', 'kill', 'setblock', 'summon'])
    expect([...SUPPORTED_ACTIONS].filter(a => !COMMAND_ACTIONS.has(a)).sort()).toEqual(['break', 'place', 'use'])
  })
})

describe('起動コード (java)', () => {
  const dir = join(definitionsDir, '..', 'java', 'gtoracle')
  const java = readdirSync(dir).map(f => readFileSync(join(dir, f), 'utf-8')).join('\n')
  // GameTestHelper の置く・壊すの手助けは、実機のプレイヤーの経路と違う (docs/vanilla の 04 §8)
  it('GameTestHelper の置く・壊すの手助けを呼ばない', () => {
    expect(java.match(/\bhelper\s*\.\s*(placeAt|placeBlock|destroyBlock|useBlock)\b/g)).toBeNull()
    // 形が変わって、上の式が何も見なくなったら気づけるように
    expect(java.match(/\bhelper\s*\.\s*makeMockServerPlayer\b/g)).toHaveLength(3)
  })
  it('置くのは use と同じ入口、壊すのは破壊の入口を、偽プレイヤーの gameMode から呼ぶ', () => {
    expect(java.match(/\.gameMode\.useItemOn\(/g)).toHaveLength(2)
    expect(java.match(/\.gameMode\.destroyBlock\(/g)).toHaveLength(1)
  })
})

describe('データパック', () => {
  const plan = buildPlan('26.3', [lamp])
  const pack = buildDatapack(121, plan.maxTicks)

  it('pack.mcmeta は min_format と max_format で書く', () => {
    expect(pack['pack.mcmeta']).toMatchObject({ pack: { min_format: 121, max_format: 121 } })
  })
  it('テスト環境で時刻・天気・湧き・ランダム tick・延焼を止める', () => {
    expect(pack['data/gt_oracle/test_environment/frozen.json']).toEqual({ type: 'minecraft:game_rules', rules: FROZEN_RULES })
    expect(FROZEN_RULES['minecraft:random_tick_speed']).toBe(0)
  })
  it('テストは Java の関数を 1 本呼び、時間切れは Driver の予算より後に来る', () => {
    const inst = pack['data/gt_oracle/test_instance/drive.json'] as Record<string, unknown>
    expect(inst).toMatchObject({ type: 'minecraft:function', function: 'gt_oracle:drive', structure: 'minecraft:empty', required: true })
    expect(inst.max_ticks as number).toBeGreaterThan(plan.budgetTicks)
  })
  it('計画は定義から player を外し、どこから読んだかを持つ', () => {
    expect(plan.fixtures[0]).not.toHaveProperty('player')
    expect(plan.fixtures[0].source).toBe(lamp.source)
    expect(plan.wallLimitMs).toBeGreaterThan(0)
  })
})

describe('bundler の一覧', () => {
  it('sha256・ID・パスのタブ区切りを読む', () => {
    expect(parseBundleList('aa\tcom.example:x:1\tcom/example/x-1.jar\n')).toEqual([
      { sha256: 'aa', id: 'com.example:x:1', path: 'com/example/x-1.jar' },
    ])
    expect(() => parseBundleList('aa com.example:x:1')).toThrow()
  })
})

describe('展開した jar の確かめ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gt-jar-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  mkdirSync(join(dir, 'libs'))
  writeFileSync(join(dir, 'server-26.3.jar'), 'inner')
  writeFileSync(join(dir, 'libs', 'a-1.jar'), 'a')
  const lists = {
    inner: { sha256: sha('inner'), id: '26.3', path: '26.3/server-26.3.jar' },
    libs: [{ sha256: sha('a'), id: 'com.example:a:1', path: 'com/example/a-1.jar' }],
  }

  it('一覧の sha256 と合えば何も出ない', () => {
    expect(extractedProblems(dir, lists)).toEqual([])
  })
  it('中身が変わった物・無い物・一覧に無い物を出す', () => {
    writeFileSync(join(dir, 'libs', 'a-1.jar'), 'b')
    writeFileSync(join(dir, 'libs', 'extra.jar'), 'x')
    rmSync(join(dir, 'server-26.3.jar'))
    expect(extractedProblems(dir, lists)).toEqual(['26.3 が無い', 'com.example:a:1 の sha256 が違う', '一覧に無い物がある: libs/extra.jar'])
  })
  it('撮る版の sha1 を定数で持つ', () => {
    expect(KNOWN_SERVER_SHA1['26.3']).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe('run.sh', () => {
  const sh = readFileSync(join(definitionsDir, '..', 'run.sh'), 'utf-8')
  it('既定のイメージは digest で固定する', () => {
    expect(sh).toMatch(/^DEFAULT_IMAGE="[^"@]+@sha256:[0-9a-f]{64}"$/m)
  })
  it('使うイメージと既定のイメージを provenance.ts に渡し、docker run は 2 つとも、渡したイメージで動かす', () => {
    expect(sh).toMatch(/^IMAGE="\$\{GT_ORACLE_IMAGE:-\$DEFAULT_IMAGE\}"$/m)
    expect(sh.split(/^(?:DEFAULT_)?IMAGE=/m)).toHaveLength(3)
    expect(/^.*\/provenance\.ts" decide .*$/m.exec(sh)![0]).toContain(' --image "$IMAGE" --default-image "$DEFAULT_IMAGE" ')
    const runs = [...sh.matchAll(/^ *docker run .*\\\n/gm)].map(m => m[0])
    expect(runs).toHaveLength(2)
    expect(sh.split('docker run')).toHaveLength(3)
    for (const r of runs) expect(r).toMatch(/^ *docker run "\$\{DOCKER_ARGS\[@\]\}" -w \S+ "\$IMAGE" \\\n$/)
  })
  it('--dir は、出どころと定義の両方に渡す', () => {
    const dir = '${DIR_ARGS[@]+"${DIR_ARGS[@]}"}'
    expect(/^.*\/provenance\.ts" decide .*$/m.exec(sh)![0]).toContain(` ${dir} --out "$PROVENANCE"`)
    expect(/^.*\/gen-datapack\.ts" .*$/m.exec(sh)![0]).toContain(` ${dir} `)
    expect(sh.split(dir)).toHaveLength(3)
  })
  it('採取系の commit と日時は、jar を取る前に 1 回だけ決め、run ごとに書く', () => {
    const at = (s: string) => { expect(sh.split(s), s).toHaveLength(2); return sh.indexOf(s) }
    expect(at('/provenance.ts" decide')).toBeLessThan(at('/fetch-jar.ts"'))
    expect(at('/provenance.ts" stamp')).toBeLessThan(at('/gen-datapack.ts"'))
  })
})

// 画面からの入口 (main) を、子プロセスとして呼ぶ。引数の取り違えは、関数を呼ぶ試験では見えない
describe('画面からの入口', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gt-main-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const main = (file: string, ...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', join('tools', 'gt-oracle', file), ...args], { cwd: repoRoot, encoding: 'utf-8' })
  const readJson = <T>(path: string) => JSON.parse(readFileSync(path, 'utf-8')) as T
  const out = join(dir, 'decided.json')
  const runs = [join(dir, 'a'), join(dir, 'b')]

  it('provenance.ts decide は、渡した版とイメージで決め、替えたイメージを problems に書く', () => {
    const r = main('provenance.ts', 'decide', '--version', '26.3', '--image', 'x', '--default-image', 'y', '--out', out)
    expect(r.status, r.stderr).toBe(0)
    const p = readJson<Provenance>(out)
    expect([p.mc, p.image]).toEqual(['26.3', 'x'])
    expect(p.problems).toContain('Java のイメージを替えている: x')
    expect(r.stdout).toContain('    この run は conformance に置けない: Java のイメージを替えている: x\n')
  })
  it('provenance.ts decide は、--dir があれば problems に書く (フォルダの場所は書かない)', () => {
    const path = join(dir, 'decided-dir.json')
    const r = main('provenance.ts', 'decide', '--version', '26.3', '--image', 'x', '--default-image', 'x', '--dir', dir, '--out', path)
    expect(r.status, r.stderr).toBe(0)
    expect(readJson<Provenance>(path).problems).toContain('--dir で撮った (定義がリポの物でない)')
    expect(readFileSync(path, 'utf-8')).not.toContain(dir)
    expect(readJson<Provenance>(out).problems.join()).not.toContain('--dir')
    expect(main('provenance.ts', 'decide', '--version', '26.3', '--image', 'x', '--default-image', 'x', '--out', path, '--dir')).toMatchObject({
      status: 1, stderr: expect.stringContaining('--dir が無い'),
    })
  })
  it('provenance.ts stamp は、決めた物をそのまま写し、起動ごとの番号を足す', () => {
    for (const run of runs) {
      mkdirSync(join(run, 'results'), { recursive: true })
      expect(main('provenance.ts', 'stamp', '--from', out, '--run', run).status).toBe(0)
    }
    const [a, b] = runs.map(run => readJson<RunProvenance>(join(run, 'provenance.json')))
    const { runId, ...rest } = a
    expect(rest).toEqual(readJson<Provenance>(out))
    expect(runId).not.toBe(b.runId)
    const again = main('provenance.ts', 'stamp', '--from', out, '--run', runs[0])
    expect([again.status, again.stderr]).toEqual([1, expect.stringContaining('既にある')])
  })
  it('provenance.ts は、引数が足りなければ終了コード 1', () => {
    expect(main('provenance.ts', 'decide', '--version', '26.3')).toMatchObject({ status: 1, stderr: expect.stringContaining('--image が無い') })
    expect(main('provenance.ts', 'other')).toMatchObject({ status: 1, stderr: expect.stringContaining('使い方') })
  })
  it('gen-datapack.ts は、--dir のフォルダの定義だけを使い、名前も --dir も無ければ止まる', () => {
    const defs = join(dir, 'defs')
    mkdirSync(defs)
    for (const name of ['zz-a', 'zz-b']) {
      writeFileSync(join(defs, `${name}.json`), JSON.stringify({ ...handDef, name, inputs: [{ ...handDef.inputs[0], hand: { ...handDef.inputs[0].hand, face: name } }] }))
    }
    const run = (...args: string[]) => main('gen-datapack.ts', '--run', join(dir, 'gen'), ...args)
    const bad = (name: string) => `  ${name}: tick 0 の place [1,1,1]: hand.face が 6 方向の名前でない\n`
    // jar の無い CI でも、定義を読んで形を見る所までは動く
    expect(run('--dir', defs)).toMatchObject({ status: 1, stderr: `O1 で撮れない定義がある:\n${bad('zz-a')}${bad('zz-b')}` })
    expect(run('--dir', defs, 'zz-b')).toMatchObject({ status: 1, stderr: `O1 で撮れない定義がある:\n${bad('zz-b')}` })
    expect(run('--dir', defs, 'lever-wire-lamp').stderr).toContain('定義が無い')
    expect(run('zz-a').stderr).toContain('定義が無い: zz-a')
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('使い方') })
  })
  it('place-fixture.ts は、引数なしなら終了コード 2、置けない run なら 1', () => {
    expect(main('place-fixture.ts')).toMatchObject({ status: 2, stdout: '', stderr: expect.stringContaining('使い方') })
    // 計画が空なので、ほかの確かめが効かなくなっても、本物の置き場に書く物が無い
    for (const run of runs) writeFileSync(join(run, 'plan.json'), JSON.stringify({ mc: '26.3', fixtures: [] }))
    const r = main('place-fixture.ts', '--run', runs[0], '--same', runs[1])
    expect([r.status, r.stdout]).toEqual([1, ''])
    expect(r.stderr).toContain('a: 撮った時に Java のイメージを替えている: x\n')
    expect(r.stderr).toContain('何も書いていない')
  })
})

// lamp-off-delay の実機の結果を模した物。文字列は Driver が書く形 (名前空間つき・キーは状態の定義の順)
function fakeResult(overrides: { tick14Lamp?: string } = {}): OracleResult {
  const plan = buildPlan('26.3', [lamp])
  const def = plan.fixtures[0]
  const base: Record<string, string> = {}
  for (const b of def.blocks) base[b.pos.join(',')] = `minecraft:${b.block}`
  const wire = (p: number) => `minecraft:redstone_wire[east=side,north=none,power=${p},south=none,west=side]`
  const on = {
    ...base,
    '0,1,0': 'minecraft:lever[face=floor,facing=north,powered=true]',
    '1,1,0': wire(15), '2,1,0': wire(14), '3,1,0': wire(13),
    '4,1,0': 'minecraft:redstone_lamp[lit=true]',
  }
  const off = { ...on, '0,1,0': base['0,1,0'], '1,1,0': wire(0), '2,1,0': wire(0), '3,1,0': wire(0) }
  const ticks = []
  for (let t = -1; t <= def.ticks; t++) {
    let blocks: Record<string, string> = t < 2 ? base : t < 10 ? on : off
    if (t >= 14) blocks = { ...blocks, '4,1,0': overrides.tick14Lamp ?? 'minecraft:redstone_lamp[lit=false]' }
    ticks.push({ tick: t, gameTime: 1000 + t, blocks })
  }
  return {
    name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023,
    placedGameTime: 991, startGameTime: 999, chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1,
    inputs: [{ tick: 2, action: 'use', result: 'Success', gameTime: 1002 }], ticks,
  }
}

const baseline121 = JSON.parse(readFileSync(
  join(definitionsDir, '..', '..', '..', 'packages', 'sim', 'test', 'fixtures', 'lamp-off-delay.json'), 'utf-8')) as Fixture

describe('結果を fixture の形に写す', () => {
  const def = buildPlan('26.3', [lamp]).fixtures[0]
  const meta = { at: '2026-11-27T00:00:00.000Z', commit: 'abc1234' }

  it('expect は名前空間を外した書く形で、1.21.1 の expect と同じ形になる', () => {
    const { fixture, settle } = resultToFixture(def, fakeResult(), meta)
    expect(settle).toEqual([])
    expect(fixture.expect).toEqual(baseline121.expect)
    expect(fixture.blocks).toEqual(baseline121.blocks)
  })
  it('版と採取系と startGameTime を書く', () => {
    const { fixture } = resultToFixture(def, fakeResult(), meta)
    expect(fixture.mcVersion).toBe('26.3')
    expect(fixture.generated).toEqual({
      at: meta.at, mc: '26.3', carpet: 'none', oracle: { name: 'gt-oracle', commit: 'abc1234', dataVersion: 5023 },
    })
    expect(fixture.startGameTime).toBe(999)
    expect(Object.keys(fixture)).toEqual(
      ['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'startGameTime', 'generated'])
    expect(fixtureText(fixture)).toBe(JSON.stringify(fixture, null, 2) + '\n')
  })
  it('skipUntil・skipReason・定義の空の expect は写さず、知らない欄は断る', () => {
    const { fixture } = resultToFixture({ ...def, skipUntil: 'x', skipReason: 'y', expect: [] } as typeof def, fakeResult(), meta)
    expect(fixture).not.toHaveProperty('skipUntil')
    expect(fixture).not.toHaveProperty('skipReason')
    expect(fixture.expect).toEqual(baseline121.expect)
    expect(() => resultToFixture({ ...def, scheduled: [] } as typeof def, fakeResult(), meta)).toThrow('知らない欄')
  })
  it('置く・壊すは、撮る側の欄と断られた place を外して写す', () => {
    const plan = buildPlan('26.3', [{ def: handDef, source: 'x' }]).fixtures[0]
    const { fixture, settle } = resultToFixture(plan, handResult(1000), meta)
    expect(settle).toEqual([])
    expect(fixture.inputs).toEqual(handInputs)
    expect(fixtureText(fixture)).not.toMatch(/"(hand|on|face|hit|item|yaw|pitch|sneak|result|before|mode)":/)
  })
  it('置く・壊すの記録が期待と違えば、写さない', () => {
    const plan = buildPlan('26.3', [{ def: handDef, source: 'x' }]).fixtures[0]
    const result = handResult(1000)
    result.inputs[0] = { ...result.inputs[0], handEmpty: false }
    expect(() => resultToFixture(plan, result, meta)).toThrow('hand-sample: 置く・壊すの記録が、定義の期待と違う:\n  tick 0 の place [1,1,1]: 戻りは Success だが、手の物が減っていない')
    const broken = handResult(1000)
    broken.inputs[5] = { ...broken.inputs[5], before: 'minecraft:air' }
    expect(() => resultToFixture(plan, broken, meta)).toThrow('hand-sample: 置く・壊すの記録が、定義の期待と違う:\n  tick 2 の break [1,1,1]: 壊す前が air')
  })
  it('settle 後が定義と違えば座標つきで返す', () => {
    const r = fakeResult()
    r.ticks[0] = { ...r.ticks[0], blocks: { ...r.ticks[0].blocks, '4,1,0': 'minecraft:redstone_lamp[lit=true]' } }
    expect(resultToFixture(def, r, meta).settle).toEqual([
      { pos: '4,1,0', authored: 'redstone_lamp[lit=false]', settled: 'redstone_lamp[lit=true]' },
    ])
  })
  it('オラクルが失敗した結果は写さない', () => {
    expect(() => resultToFixture(def, { ...fakeResult(), error: 'boom' }, meta)).toThrow('失敗')
    expect(() => resultToFixture(def, { ...fakeResult(), name: 'x' }, meta)).toThrow('結果の name が x')
    expect(() => resultToFixture(def, { ...fakeResult(), ticks: fakeResult().ticks.slice(1) }, meta)).toThrow('tick -1')
  })
})

describe('1.21.1 の expect と比べる', () => {
  const def = buildPlan('26.3', [lamp]).fixtures[0]
  const meta = { at: '2026-11-27T00:00:00.000Z', commit: 'abc1234' }

  it('差が無ければ「無い」と出る', () => {
    const { fixture } = resultToFixture(def, fakeResult(), meta)
    const rows = diffAgainstBaseline(baseline121, fixture as unknown as Fixture)
    expect(rows).toEqual([])
    expect(formatBaselineReport('lamp-off-delay', '1.21.1', '26.3', rows)).toContain('差は無い')
  })
  it('材質だけの替わりも、畳まずに差に数える', () => {
    const fx = structuredClone(baseline121)
    fx.expect = [...fx.expect, { tick: 15, changes: [{ pos: [0, 0, 0], block: 'white_wool' }] }]
    expect(diffAgainstBaseline(baseline121, fx).map(r => [r.tick, r.pos, r.expected, r.actual])).toEqual(
      [15, 16, 17, 18].map(t => [t, '0,0,0', 'stone', 'white_wool']))
    // 先頭が tick -1 (blocks)、tick t は t + 1 番目
    expect(rawBoards(fx)).toHaveLength(fx.ticks + 2)
  })
  it('差は tick・座標・期待・実際で出る', () => {
    const { fixture } = resultToFixture(def, fakeResult({ tick14Lamp: 'minecraft:redstone_lamp[lit=true]' }), meta)
    const rows = diffAgainstBaseline(baseline121, fixture as unknown as Fixture)
    expect(rows[0]).toEqual({ tick: 14, pos: '4,1,0', expected: 'redstone_lamp[lit=false]', actual: 'redstone_lamp[lit=true]' })
    expect(rows).toHaveLength(def.ticks - 14 + 1)
    const text = formatBaselineReport('lamp-off-delay', '1.21.1', '26.3', rows)
    expect(text).toContain('| tick | 座標 | 期待 (1.21.1) | 実際 (26.3) |')
    expect(text).toContain('| 14 | 4,1,0 | redstone_lamp[lit=false] | redstone_lamp[lit=true] |')
  })
})

describe('2 回の結果を比べる', () => {
  it('ブロックと入力の効き方が同じなら一致。gameTime と所要時間は見ない', () => {
    const a = fakeResult()
    const b = { ...fakeResult(), wallMs: 99, startGameTime: 5, ticks: fakeResult().ticks.map(t => ({ ...t, gameTime: t.gameTime + 7 })) }
    b.inputs = b.inputs.map(i => ({ ...i, gameTime: 42 }))
    expect(diffRuns('lamp-off-delay', a, b)).toEqual([])
  })
  it('違う所を tick と座標で出す', () => {
    const rows = diffRuns('lamp-off-delay', fakeResult(), fakeResult({ tick14Lamp: 'minecraft:redstone_lamp[lit=true]' }))
    expect(rows[0]).toMatchObject({ tick: 14, what: '4,1,0' })
    expect(diffRuns('x', fakeResult(), undefined)[0].what).toBe('結果')
  })
})
