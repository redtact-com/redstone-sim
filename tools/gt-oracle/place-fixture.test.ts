import { afterAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runFixtureOnSim, type Fixture } from '../../packages/sim/test/fixture-runner.js'
import { rawBoards, type RawBoard } from './compare.js'
import { buildPlan, resolveDefinition, type PlanFixture } from './gen-datapack.js'
import { resultProblems, run, USE_RESULTS, type PlaceResult } from './place-fixture.js'
import { CAPTURE_PATHS, commitLabel, decideProvenance, git, PROVENANCE_FILE, repoRoot, stampRun, type RunProvenance } from './provenance.js'
import { fixtureText, type OracleFixture, type OracleResult, type OracleRunSummary } from './to-fixture.js'

// 置く道具を、一時の git リポで本番と同じ入口 (run) から回す。実機も Docker も使わない。
// 1 本のリポを作っておき、試験ごとに写して使う

// 1 本ごとに git を何度も呼ぶので、混んだ CI でも切れないようにする
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const IMAGE = 'image@sha256:0'
const LAMP = 'lamp-off-delay'
const PRIO = 'priority-on-vs-lamp'
const tmp = mkdtempSync(join(tmpdir(), 'gt-place-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const commitAll = (root: string, message: string): void => {
  git(root, ['add', '-A'])
  git(root, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', message])
}
const write = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}
const toDevelop = (root: string) => git(root, ['update-ref', 'refs/remotes/origin/develop', 'HEAD'])

const template = join(tmp, 'template')
mkdirSync(template)
for (const p of CAPTURE_PATHS) write(template, p === 'tools/gt-oracle/java' ? `${p}/gtoracle/Driver.java` : p, `// ${p}\n`)
for (const n of [LAMP, PRIO]) write(template, `tools/gt-oracle/definitions/${n}.json`, readFileSync(join(repoRoot, `tools/gt-oracle/definitions/${n}.json`), 'utf-8'))
write(template, 'tools/mc-harness/fixtures/keep.json', '{}\n')
write(template, `packages/sim/test/fixtures/${LAMP}.json`, readFileSync(join(repoRoot, `packages/sim/test/fixtures/${LAMP}.json`), 'utf-8'))
write(template, 'packages/sim/package.json', JSON.stringify({ name: '@redstone/sim', exports: { '.': './src/index.ts' } }))
write(template, 'packages/sim/src/index.ts', 'export {}\n')
write(template, '.gitignore', 'node_modules\ntools/gt-oracle/work/\nzz-*\n*.local.*\n')
mkdirSync(join(template, 'node_modules', '@redstone'), { recursive: true })
git(template, ['init', '-q', '-b', 'develop'])
commitAll(template, '採取系')
const CAPTURE_COMMIT = git(template, ['rev-parse', 'HEAD']).trim()
write(template, 'docs.md', '採取系に関係の無い変更\n')
commitAll(template, '関係の無い変更')
toDevelop(template)

let root = ''
let count = 0
const newRoot = (): string => join(tmp, `r${count++}`)
beforeEach(() => {
  root = newRoot()
  cpSync(template, root, { recursive: true })
  symlinkSync('../../packages/sim', join(root, 'node_modules', '@redstone', 'sim'))
})

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, 'utf-8')) as T
const placedPath = (name: string) => join(root, 'conformance', '26.3', `${name}.json`)
const placed = (name: string) => readJson<OracleFixture>(placedPath(name))
const dirOf = (label: string) => join(root, 'tools', 'gt-oracle', 'work', 'runs', label)

/** 実機の盤面の代わり。1.21.1 の生成済みがあればその盤面、無ければ TS の sim の盤面 */
function boardsOf(name: string): RawBoard[] {
  const base = join(root, 'packages', 'sim', 'test', 'fixtures', `${name}.json`)
  if (existsSync(base)) return rawBoards(readJson<Fixture>(base))
  const fx = { ...resolveDefinition(name, root).def, expect: [] } as Fixture
  return [rawBoards(fx)[0], ...runFixtureOnSim(fx)]
}

/** 本物と同じ形の run のフォルダを作る */
const decide = (at = '2026-12-01T00:00:00.000Z') => decideProvenance(root, { mc: '26.3', image: IMAGE, defaultImage: IMAGE, at })
function makeRun(label: string, names: readonly string[], start: number, provenance = decide()): void {
  const dir = dirOf(label)
  mkdirSync(join(dir, 'results'), { recursive: true })
  const plan = buildPlan('26.3', names.map(n => resolveDefinition(n, root)))
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan))
  for (const def of plan.fixtures) {
    const result: OracleResult = {
      name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: start - 8, startGameTime: start,
      chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1,
      inputs: def.inputs.map(i => ({ tick: i.tick, action: i.action, pos: i.pos, result: 'Success', consumesAction: true, gameTime: start + i.tick })),
      ticks: boardsOf(def.name).map((b, i) => ({
        tick: i - 1, gameTime: start + Math.max(i - 1, 0),
        blocks: Object.fromEntries([...b].map(([k, v]) => [k, `minecraft:${v}`])),
      })),
    }
    writeFileSync(join(dir, 'results', `${def.name}.json`), JSON.stringify(result))
  }
  const summary: OracleRunSummary = {
    oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, bootMs: start, driveMs: 1, enabledFeatures: ['minecraft:vanilla'], gameRules: {},
    fixtures: plan.fixtures.map(f => ({ name: f.name, ok: true, wallMs: 1, chunkWaitTicks: 0, chunkWaitMs: 0 })),
  }
  writeFileSync(join(dir, 'results', '_run.json'), JSON.stringify(summary))
  stampRun(provenance, dir)
}
/** run.sh --twice と同じく、出どころは 1 回だけ決める */
const twice = (names: readonly string[] = [LAMP, PRIO], prefix = '', start = 100): void => {
  const provenance = decide()
  makeRun(`${prefix}a`, names, start, provenance)
  makeRun(`${prefix}b`, names, start + 57, provenance)
}
const place = (...flags: string[]) => run(['--run', dirOf('a'), '--same', dirOf('b'), ...flags], root)
const place2 = (...flags: string[]) => run(['--run', dirOf('2a'), '--same', dirOf('2b'), ...flags], root)

/** run の JSON を書き換える */
function edit<T>(label: string, file: string, f: (v: T) => void): void {
  const path = join(dirOf(label), file)
  const v = readJson<T>(path)
  f(v)
  writeFileSync(path, JSON.stringify(v))
}
const both = <T>(file: string, f: (v: T) => void): void => { edit('a', file, f); edit('b', file, f) }
const RESULT = `results/${LAMP}.json`

const placedFiles = () => {
  const dir = join(root, 'conformance', '26.3')
  return existsSync(dir) ? Object.fromEntries(readdirSync(dir).map(f => [f, readFileSync(join(dir, f), 'utf-8')])) : {}
}
/** 止まり、理由が出て、何も書いていない */
function expectStopped(r: PlaceResult, message: RegExp, before: Record<string, string> = {}): void {
  expect(r.lines.join('\n')).toMatch(message)
  expect(r.code).toBe(1)
  expect(r.written).toEqual([])
  expect(placedFiles()).toEqual(before)
}

describe('置く', () => {
  it('2 回が一致すれば、結果と計画から作り直して書く', () => {
    twice()
    const r = place()
    expect(r.lines.join('\n')).toContain('書いた 2 本')
    expect(r.code).toBe(0)
    expect(r.written).toEqual([LAMP, PRIO])
    expect(Object.keys(placedFiles())).toEqual([`${LAMP}.json`, `${PRIO}.json`])
    expect(readFileSync(placedPath(LAMP), 'utf-8')).toBe(fixtureText(placed(LAMP)))
    expect(placed(LAMP).expect).toEqual(readJson<Fixture>(join(root, `packages/sim/test/fixtures/${LAMP}.json`)).expect)
    expect(placed(LAMP).startGameTime).toBe(100)
    // 表に足す行も出す
    expect(r.lines).toContain(`| ${LAMP}.json | (群) | 0 | 同じ | — | — |`)
    expect(r.lines).toContain(`| ${PRIO}.json | (群) | — | 相手なし | (定義の出どころ #番号) | 一致 |`)
  })
  it('採取系の commit は、HEAD でなく、develop で採取系を最後に変えた commit を書く', () => {
    twice()
    place()
    expect(placed(LAMP).generated.oracle).toEqual({ name: 'gt-oracle', commit: CAPTURE_COMMIT, dataVersion: 5023 })
    expect(placed(LAMP).generated.at).toBe('2026-12-01T00:00:00.000Z')
    expect(git(root, ['rev-parse', 'HEAD']).trim()).not.toBe(CAPTURE_COMMIT)
  })
  it('置き場 (conformance/26.3) と、採取系に触らない枝の commit は、止める理由にならない', () => {
    write(root, 'conformance/26.3/README.md', '# 書きかけの表\n')
    commitAll(root, '枝の commit')
    write(root, 'conformance/26.3/README.md', '# 書きかけの表 2\n')
    twice()
    expect(place().code).toBe(0)
    expect(placed(LAMP).generated.oracle.commit).toBe(CAPTURE_COMMIT)
  })
  it('前に写した物 (fixtures/) が残っていても、それは置かない', () => {
    twice()
    for (const l of ['a', 'b']) write(dirOf(l), `fixtures/${LAMP}.json`, fixtureText({ name: LAMP } as Fixture))
    place()
    expect(placed(LAMP).ticks).toBe(18)
  })
  it('撮り直しても同じなら、日時・gameTime が違っても書き換えない。新しい物だけを書く', () => {
    makeRun('a', [LAMP], 100)
    makeRun('b', [LAMP], 157)
    expect(place().written).toEqual([LAMP])
    const before = readFileSync(placedPath(LAMP), 'utf-8')
    makeRun('2a', [LAMP, PRIO], 900, decide('2027-01-01T00:00:00.000Z'))
    makeRun('2b', [LAMP, PRIO], 950, decide('2027-01-01T00:00:00.000Z'))
    const r = place2()
    expect(r.code).toBe(0)
    expect(r.written).toEqual([PRIO])
    expect(readFileSync(placedPath(LAMP), 'utf-8')).toBe(before)
  })
  it('採取系の commit だけが変わっても書き換えない', () => {
    twice()
    place()
    const before = placedFiles()
    write(root, 'tools/gt-oracle/run.sh', '# 直した\n')
    commitAll(root, '採取系を直した')
    toDevelop(root)
    twice([LAMP, PRIO], '2', 300)
    expect(place2().code).toBe(0)
    expect(readJson<RunProvenance>(join(dirOf('2a'), PROVENANCE_FILE)).commit).not.toBe(CAPTURE_COMMIT)
    expect(placedFiles()).toEqual(before)
  })
})

describe('撮った 2 回を確かめて、合わなければ止まる', () => {
  const stops: [what: string, message: RegExp, f: () => PlaceResult | void][] = [
    ['同じフォルダを 2 つ渡した', /同じフォルダ/, () => run(['--run', dirOf('a'), '--same', dirOf('a')], root)],
    ['フォルダを写して 2 つにした', /同じ起動 \(runId/, () => {
      cpSync(dirOf('a'), dirOf('c'), { recursive: true })
      return run(['--run', dirOf('a'), '--same', dirOf('c')], root)
    }],
    ['結果だけを写した', /同じ起動の写し/, () => {
      cpSync(join(dirOf('a'), 'results'), join(dirOf('b'), 'results'), { recursive: true })
    }],
    ['provenance.json が無い', /provenance\.json が無い/, () => unlinkSync(join(dirOf('b'), PROVENANCE_FILE))],
    ['計画の定義が違う', /計画 \(定義\) が違う/, () => edit<{ fixtures: PlanFixture[] }>('b', 'plan.json', p => { p.fixtures.reverse() })],
    ['計画の名前が重なる', /同じ名前が 2 つ/, () => both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures.push(p.fixtures[0]) })],
    ['計画が空', /計画に 1 本も無い/, () => both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures = [] })],
    ['撮った時の定義が今と違う', /撮った時の定義が、今の定義と違う/, () => both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures[0].ticks = 17 })],
    ['2 回とも同じ失敗', /lamp-off-delay: 失敗している: boom/, () => both<OracleResult>(RESULT, r => { r.error = 'boom' })],
    ['_run.json で失敗', /成功になっていない/, () => both<OracleRunSummary>('results/_run.json', s => { s.fixtures[0].ok = false })],
    ['run の失敗', /run が失敗している/, () => both<OracleRunSummary>('results/_run.json', s => { s.error = '掃除に失敗' })],
    ['_run.json が無い', /最後まで走っていない/, () => { unlinkSync(join(dirOf('a'), 'results', '_run.json')) }],
    ['計画の版が違う', /計画の版 26\.2 が、撮った版 26\.3 と違う/, () => both<{ mc: string }>('plan.json', p => { p.mc = '26.2' })],
    ['撮れない入力を持つ定義', /lamp-off-delay: tick 2 の action step はまだ写していない/, () => {
      const rel = `tools/gt-oracle/definitions/${LAMP}.json`
      const def = readJson<Fixture>(join(root, rel))
      def.inputs[0].action = 'step'
      write(root, rel, JSON.stringify(def))
      both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures[0].inputs[0].action = 'step' })
    }],
    ['定義に知らない欄がある', /lamp-off-delay: 定義に知らない欄がある: note/, () => {
      const rel = `tools/gt-oracle/definitions/${LAMP}.json`
      write(root, rel, JSON.stringify({ ...readJson<Fixture>(join(root, rel)), note: 'x' }))
      commitAll(root, '定義')
      for (const l of ['a', 'b']) rmSync(dirOf(l), { recursive: true })
      twice()
    }],
    ['定義が消えた', /定義が無い: lamp-off-delay/, () => unlinkSync(join(root, `tools/gt-oracle/definitions/${LAMP}.json`))],
    ['結果の名前が違う', /結果の名前か版が、計画や _run\.json と違う/, () => both<OracleResult>(RESULT, r => { r.name = 'x' })],
    ['結果の版が違う', /結果の名前か版が、計画や _run\.json と違う/, () => both<OracleResult>(RESULT, r => { r.mc = '26.2' })],
    ['結果のデータの版が違う', /結果の名前か版が、計画や _run\.json と違う/, () => both<OracleResult>(RESULT, r => { r.dataVersion = 1 })],
    ['結果が無い', /結果が無い/, () => { for (const l of ['a', 'b']) unlinkSync(join(dirOf(l), RESULT)) }],
    ['入力が足りない', /入力の数か並び/, () => both<OracleResult>(RESULT, r => { r.inputs.pop() })],
    ['入力の並びが違う', /入力の数か並び/, () => both<OracleResult>(RESULT, r => { r.inputs.reverse() })],
    ['入力の座標が違う', /入力の数か並び/, () => both<OracleResult>(RESULT, r => { r.inputs[0].pos = [1, 1, 0] })],
    ['入力が入った gameTime が違う', /入力の gameTime/, () => both<OracleResult>(RESULT, r => { r.inputs[0].gameTime = 1 })],
    ['use が Pass', /use の結果が Pass,Success/, () => both<OracleResult>(RESULT, r => { r.inputs[0].result = 'Pass' })],
    ['use の結果が片方だけ違う', /入力の効き方/, () => edit<OracleResult>('b', RESULT, r => { r.inputs[0].result = 'Pass' })],
    ['tick が足りない', /tick の並び/, () => both<OracleResult>(RESULT, r => { r.ticks.pop() })],
    ['tick が 2 つある', /tick の並び/, () => both<OracleResult>(RESULT, r => { r.ticks.push(r.ticks[3]) })],
    ['gameTime が飛ぶ', /tick 5 の gameTime/, () => both<OracleResult>(RESULT, r => { for (const t of r.ticks) if (t.tick >= 5) t.gameTime++ })],
    ['tick -1 の gameTime が tick 0 と違う', /tick -1 の gameTime/, () => both<OracleResult>(RESULT, r => { r.ticks[0].gameTime-- })],
    ['2 回の盤面が違う', /2 回の結果が違う/, () => edit<OracleResult>('b', RESULT, r => { r.ticks[4].blocks['0,0,0'] = 'minecraft:glass' })],
    ['settle で動いた', /settle 照合/, () => both<OracleResult>(RESULT, r => { r.ticks[0].blocks['4,1,0'] = 'minecraft:redstone_lamp[lit=true]' })],
    // 材質を畳んで差を取るので expect には載らない。畳まずに比べて、ここで止める
    ['畳まれる替わり方 (石 → 白い羊毛)', /盤面が 2 マス違う \(最初は tick 17 の 0,0,0: 実機 white_wool・fixture stone\)/, () =>
      both<OracleResult>(RESULT, r => { for (const t of r.ticks) if (t.tick >= 17) t.blocks['0,0,0'] = 'minecraft:white_wool' })],
    ['settle で畳まれる替わり方', /盤面が 1 マス違う \(最初は tick -1 の 0,0,0/, () =>
      both<OracleResult>(RESULT, r => { r.ticks[0].blocks['0,0,0'] = 'minecraft:white_wool' })],
    ['範囲の外に出た', /見張り \(region\)/, () =>
      both<OracleResult>(RESULT, r => { for (const t of r.ticks) if (t.tick >= 17) t.blocks['99,0,0'] = 'minecraft:glass' })],
  ]
  for (const [what, message, f] of stops) {
    it(what, () => {
      twice()
      expectStopped(f() ?? place(), message)
    })
  }
  it('use の結果が Success でないのが正しい物は、名指しした物だけ', () => {
    for (const [name, results] of Object.entries(USE_RESULTS)) {
      const def = buildPlan('26.3', [resolveDefinition(name)]).fixtures[0]
      expect(def.inputs.filter(i => i.action === 'use'), name).toHaveLength(results.length)
      expect(results.some(r => r !== 'Success'), name).toBe(true)
    }
  })
  it('コマンドの入力は、成功していなければ止まる', () => {
    const def = buildPlan('26.3', [resolveDefinition('wire-cut-conductor-power')]).fixtures[0]
    const result = {
      name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, startGameTime: 10,
      inputs: def.inputs.map(i => ({ tick: i.tick, action: i.action, pos: i.pos, gameTime: 10 + i.tick, result: 'Success', command: { success: true } })),
      ticks: Array.from({ length: def.ticks + 2 }, (_, i) => ({ tick: i - 1, gameTime: 10 + Math.max(i - 1, 0), blocks: {} })),
    } as unknown as OracleResult
    const summary = { oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, fixtures: [{ name: def.name, ok: true }] } as unknown as OracleRunSummary
    expect(def.inputs.some(i => i.action === 'setblock')).toBe(true)
    expect(resultProblems(def, result, summary)).toEqual([])
    const i = result.inputs.findIndex(x => x.action === 'setblock')
    result.inputs[i] = { ...result.inputs[i], command: { success: false } }
    expect(resultProblems(def, result, summary).join()).toContain('成功していない')
  })
})

describe('採取系が develop の物でなければ止まる', () => {
  const stops: [what: string, message: RegExp, f: () => void][] = [
    ['採取系を直して、まだ develop に入っていない', /origin\/develop と違う/, () => {
      write(root, 'tools/gt-oracle/to-fixture.ts', '// 直した\n')
      commitAll(root, '枝で直した')
      twice()
    }],
    ['採取系を直す前の古い枝 (祖先ではある)', /origin\/develop と違う/, () => {
      const old = git(root, ['rev-parse', 'HEAD']).trim()
      write(root, 'tools/gt-oracle/java/gtoracle/Driver.java', '// 直した\n')
      commitAll(root, 'develop で直した')
      toDevelop(root)
      git(root, ['checkout', '-q', '--detach', old])
      twice()
    }],
    ['畳み方の本体 (blockNames.ts) が違う', /origin\/develop と違う/, () => {
      write(root, 'packages/sim/src/blocks/blockNames.ts', '// 直した\n')
      commitAll(root, '枝で直した')
      twice()
    }],
    ['撮った後に採取系が変わった (develop に入った)', /撮った後に採取系の中身が変わっている/, () => {
      twice()
      write(root, 'tools/gt-oracle/run.sh', '# 直した\n')
      commitAll(root, '採取系を直した')
      toDevelop(root)
    }],
    ['撮った後に採取系を変えて戻した (中身は同じ)', /採取系の commit が、撮った時 [0-9a-f]{40} と今 [0-9a-f]{40} で違う/, () => {
      twice()
      const before = readFileSync(join(root, 'tools/gt-oracle/run.sh'), 'utf-8')
      write(root, 'tools/gt-oracle/run.sh', '# 直した\n')
      commitAll(root, '直した')
      write(root, 'tools/gt-oracle/run.sh', before)
      commitAll(root, '戻した')
      toDevelop(root)
    }],
    ['採取系でない物の、未コミットの変更', /未コミットの変更がある:  M docs\.md/, () => { write(root, 'docs.md', '書きかけ\n'); twice() }],
    ['追跡していないファイル', /未コミットの変更がある: \?\? notes\/a\.md/, () => { write(root, 'notes/a.md', 'x\n'); twice() }],
    ['撮った後の未コミットの変更', /今の作業ツリー: 未コミットの変更/, () => { twice(); write(root, 'docs.md', '書きかけ\n') }],
    ['ほかの版の置き場', /未コミットの変更がある: \?\? conformance\/26\.4\//, () => { write(root, 'conformance/26.4/README.md', 'x\n'); twice() }],
    ['.gitignore に当たる定義', /!! tools\/gt-oracle\/definitions\/zz-x\.json/, () => { write(root, 'tools/gt-oracle/definitions/zz-x.json', '{}\n'); twice() }],
    ['.gitignore に当たる java', /!! tools\/gt-oracle\/java\/gtoracle\/A\.local\.java/, () => { write(root, 'tools/gt-oracle/java/gtoracle/A.local.java', '//\n'); twice() }],
    ['origin/develop が無い', /origin\/develop が無い/, () => { git(root, ['update-ref', '-d', 'refs/remotes/origin/develop']); twice() }],
    ['develop に採取系が無い', /採取系の commit が無い/, () => {
      git(root, ['checkout', '-q', '--orphan', 'empty'])
      git(root, ['rm', '-rqf', '--cached', '.'])
      git(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', '空'])
      toDevelop(root)
      twice()
    }],
    ['採取系のファイルが無い', /採取系のファイルが無い: tools\/gt-oracle\/run\.sh/, () => {
      unlinkSync(join(root, 'tools/gt-oracle/run.sh'))
      commitAll(root, '消した')
      toDevelop(root)
      twice()
    }],
    ['@redstone/sim が別の checkout を指す', /この checkout の packages\/sim に解決されない/, () => {
      unlinkSync(join(root, 'node_modules/@redstone/sim'))
      symlinkSync(join(template, 'packages/sim'), join(root, 'node_modules/@redstone/sim'))
      twice()
    }],
    ['Java のイメージを替えた', /Java のイメージを替えている/, () => {
      twice()
      for (const l of ['a', 'b']) {
        unlinkSync(join(dirOf(l), PROVENANCE_FILE))
        stampRun(decideProvenance(root, { mc: '26.3', image: 'other', defaultImage: IMAGE }), dirOf(l))
      }
    }],
    ['2 回の採取系が違う', /2 つの run の captureHash が違う/, () => { twice(); edit<RunProvenance>('b', PROVENANCE_FILE, p => { p.captureHash = 'x' }) }],
  ]
  for (const [what, message, f] of stops) {
    it(what, () => {
      f()
      expectStopped(place(), message)
    })
  }
  it('浅い clone', () => {
    const origin = root
    root = newRoot()
    execFileSync('git', ['clone', '-q', '--depth', '1', '-b', 'develop', `file://${origin}`, root], { stdio: 'ignore' })
    mkdirSync(join(root, 'node_modules', '@redstone'), { recursive: true })
    symlinkSync('../../packages/sim', join(root, 'node_modules', '@redstone', 'sim'))
    twice()
    expectStopped(place(), /浅い clone/)
  })
  it('git のリポでない所では、何も言えないので置けない', () => {
    rmSync(join(root, '.git'), { recursive: true })
    expect(decide().problems.join()).toMatch(/浅い clone.*git status を読めない/)
  })
  it('sha1 の定数が無い版', () => {
    expect(decideProvenance(root, { mc: '26.4', image: IMAGE, defaultImage: IMAGE }).problems.join()).toContain('sha1')
  })
  it('置けない run の commit には、見張りが断る字を書く', () => {
    const ok = decide()
    expect(ok.problems).toEqual([])
    expect(commitLabel(ok)).toBe(CAPTURE_COMMIT)
    write(root, 'docs.md', '書きかけ\n')
    expect(commitLabel(decide())).toBe(`${CAPTURE_COMMIT}-dirty`)
  })
  it('run のフォルダに、出どころを 2 度は書けない', () => {
    makeRun('a', [LAMP], 1)
    expect(() => stampRun(decide(), dirOf('a'))).toThrow('既にある')
  })
})

describe('置いてある物との比べ', () => {
  beforeEach(() => {
    twice()
    expect(place().code).toBe(0)
  })
  /** 2 回とも、tick 14 のランプが消えない */
  const late = (r: OracleResult): void => { for (const t of r.ticks) if (t.tick >= 14) t.blocks['4,1,0'] = 'minecraft:redstone_lamp[lit=true]' }
  const second = (names: readonly string[] = [LAMP, PRIO]): void => twice(names, '2', 700)
  const lateTwice = (): void => {
    second()
    for (const l of ['2a', '2b']) edit<OracleResult>(l, RESULT, late)
  }

  it('--check: 同じなら「同じ」と出て、何も書かない', () => {
    second()
    const before = placedFiles()
    const r = place2('--check')
    expect(r.code).toBe(0)
    expect(r.written).toEqual([])
    expect(r.lines.join('\n')).toContain('2 本: 同じ (書き換えない) 2 本')
    expect(placedFiles()).toEqual(before)
  })
  it('--check: 違えば差を出して終了コード 1 で、何も書かない', () => {
    lateTwice()
    expectStopped(place2('--check'), /lamp-off-delay: tick 14 の 4,1,0: 置いてある物 redstone_lamp\[lit=false\]・撮った物 redstone_lamp\[lit=true\]/, placedFiles())
  })
  it('--check なしでも、明示の引数が無ければ上書きしない', () => {
    lateTwice()
    expectStopped(place2(), /--replace/, placedFiles())
  })
  it('--replace で、違う物だけを上書きする', () => {
    lateTwice()
    const before = placedFiles()
    const r = place2('--replace')
    expect(r.code).toBe(0)
    expect(r.written).toEqual([LAMP])
    expect(placed(LAMP).startGameTime).toBe(700)
    expect(placedFiles()[`${PRIO}.json`]).toBe(before[`${PRIO}.json`])
    expect(r.lines.join('\n')).toContain('| lamp-off-delay.json | (群) | 5 (最初は tick 14 の 4,1,0) | (判定) | (理由) | — |')
  })
  it('違う物が 1 本でもあれば、新しい物も書かない', () => {
    unlinkSync(placedPath(PRIO))
    lateTwice()
    expectStopped(place2(), /--replace/, placedFiles())
  })
  it('一部だけを撮ったら、--check でもそうでなくても止まる', () => {
    second([LAMP])
    const before = placedFiles()
    expectStopped(place2('--check'), /撮っていない物がある \(全部を撮る\): priority-on-vs-lamp/, before)
    expectStopped(place2(), /撮っていない物がある/, before)
  })
  it('--check で、置いていない物を撮っていたら止まる', () => {
    unlinkSync(placedPath(PRIO))
    second()
    expectStopped(place2('--check'), /置いていない物を撮っている: priority-on-vs-lamp/, placedFiles())
  })
  it('置き場が空なら、--check は「同じ」と言わない', () => {
    for (const n of [LAMP, PRIO]) unlinkSync(placedPath(n))
    second()
    expectStopped(place2('--check'), /置いてある物が無い/)
  })
  it('--check: 置いてある物の見張られない欄 (データの版・入力) の違いも出す', () => {
    second()
    const fx = placed(LAMP)
    writeFileSync(placedPath(LAMP), fixtureText({ ...fx, generated: { ...fx.generated, oracle: { ...fx.generated.oracle, dataVersion: 1 } } }))
    expectStopped(place2('--check'), /lamp-off-delay: generated が違う/, placedFiles())
    writeFileSync(placedPath(LAMP), fixtureText({ ...fx, inputs: [] }))
    expectStopped(place2('--check'), /lamp-off-delay: inputs が違う/, placedFiles())
  })

  describe('--sync-text', () => {
    const defPath = () => join(root, `tools/gt-oracle/definitions/${LAMP}.json`)
    const sync = () => run(['--sync-text'], root)
    it('撮らずに、description だけを定義に合わせる', () => {
      const before = placed(LAMP)
      const other = readFileSync(placedPath(PRIO), 'utf-8')
      writeFileSync(defPath(), JSON.stringify({ ...readJson<Fixture>(defPath()), description: '直した文' }))
      const r = sync()
      expect(r.code).toBe(0)
      expect(r.written).toEqual([LAMP])
      expect(placed(LAMP)).toEqual({ ...before, description: '直した文' })
      expect(Object.keys(placed(LAMP))).toEqual(Object.keys(before))
      expect(readFileSync(placedPath(LAMP), 'utf-8')).toBe(fixtureText(placed(LAMP)))
      expect(readFileSync(placedPath(PRIO), 'utf-8')).toBe(other)
      expect(sync().written).toEqual([])
    })
    it('ほかの欄が定義と違えば、撮り直しが要るので何も書かない', () => {
      writeFileSync(defPath(), JSON.stringify({ ...readJson<Fixture>(defPath()), description: '直した文', ticks: 17 }))
      expectStopped(sync(), /ticks が定義と違う \(撮り直しが要る\)/, placedFiles())
    })
    it('手で書き換えられた物・定義の無い物があれば、何も書かない', () => {
      writeFileSync(placedPath(LAMP), readFileSync(placedPath(LAMP), 'utf-8') + '\n')
      expectStopped(sync(), /字が整形した JSON と違う/, placedFiles())
      writeFileSync(placedPath(LAMP), '{')
      expectStopped(sync(), /JSON として読めない/, placedFiles())
      unlinkSync(defPath())
      writeFileSync(placedPath(LAMP), readFileSync(placedPath(PRIO), 'utf-8'))
      expectStopped(sync(), /定義が無い/, placedFiles())
    })
  })
})

describe('引数', () => {
  it.each([
    [[]], [['--run', 'x']], [['--run', 'x', '--same']], [['--run', 'x', '--same', 'y', '--force']],
    [['--run', 'x', '--same', 'y', '--check', '--replace']], [['--run', 'x', '--same', 'y', '--sync-text']], [['--sync-text', '--check']],
    [['--run', 'x', '--same', 'y', '--version', '26.3']],
  ])('%j は使い方を出して終了コード 2', args => {
    const r = run(args, root)
    expect(r.code).toBe(2)
    expect(r.lines.join('\n')).toContain('使い方')
  })
  it('run のフォルダが無ければ止まる', () => {
    expectStopped(run(['--run', join(root, 'x'), '--same', join(root, 'y')], root), /./)
  })
})
