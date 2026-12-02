import { afterAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runFixtureOnSim, type Fixture } from '../../packages/sim/test/fixture-runner.js'
import { rawBoards, type RawBoard } from './compare.js'
import { checkCommitted, committedVersions, loadCommitted, TABLE_HEADER, trackedFiles } from './committed.js'
import { buildPlan, resolveDefinition, type PlanFixture } from './gen-datapack.js'
import { handBoards, handDef, handInputs, handQueue, handRecords } from './hand-sample.js'
import { GAP_TICKS, gapProblems, resultProblems, run, USE_RESULTS, type PlaceResult } from './place-fixture.js'
import { CAPTURE_PATHS, commitLabel, decideProvenance, git as gitBare, PROVENANCE_FILE, repoRoot, stampRun, type RunProvenance } from './provenance.js'
import { fixtureText, type OracleFixture, type OracleResult, type OracleRunSummary } from './to-fixture.js'

// 置く道具を、一時の git リポで本番と同じ入口 (run) から回す。実機も Docker も使わない。
// 1 本のリポを作っておき、試験ごとに写して使う

// 1 本ごとに git を何度も呼ぶので、混んだ CI でも切れないようにする
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const IMAGE = 'image@sha256:0'
const LAMP = 'lamp-off-delay'
const PRIO = 'priority-on-vs-lamp'
const HAND = handDef.name
const tmp = mkdtempSync(join(tmpdir(), 'gt-place-'))
// 手元の git の設定と共通の .gitignore を、試験の git にも道具の git にも読ませない
Object.assign(process.env, { HOME: tmp, XDG_CONFIG_HOME: tmp })
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** 名前の設定が無い CI でも、取り込みとコミットができる git。署名と共通のフックは使わない */
const git = (root: string, args: readonly string[]): string => gitBare(root, [
  '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'protocol.file.allow=always', ...args,
])
const commit = (root: string, message: string): void => { git(root, ['commit', '-q', '--allow-empty', '-m', message]) }
const commitAll = (root: string, message: string): void => {
  git(root, ['add', '-A'])
  commit(root, message)
}
const write = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}
const toDevelop = (root: string) => git(root, ['update-ref', 'refs/remotes/origin/develop', 'HEAD'])

/** 採取系。provenance.ts の CAPTURE_PATHS と別に、字で持つ (片方から落ちたら気づけるように) */
const CAPTURE = [
  'tools/gt-oracle/java',
  'tools/gt-oracle/run.sh',
  'tools/gt-oracle/fetch-jar.ts',
  'tools/gt-oracle/gen-datapack.ts',
  'tools/gt-oracle/to-fixture.ts',
  'tools/gt-oracle/hand.ts',
  'tools/mc-harness/runner/generate.ts',
  'packages/sim/src/mcstate.ts',
  'packages/sim/src/blocks/blockNames.ts',
]
const fileOf = (p: string) => (p === 'tools/gt-oracle/java' ? `${p}/gtoracle/Driver.java` : p)

const template = join(tmp, 'template')
mkdirSync(template)
for (const p of CAPTURE) write(template, fileOf(p), `// ${p}\n`)
for (const n of [LAMP, PRIO]) write(template, `tools/gt-oracle/definitions/${n}.json`, readFileSync(join(repoRoot, `tools/gt-oracle/definitions/${n}.json`), 'utf-8'))
write(template, `tools/gt-oracle/definitions/${HAND}.json`, JSON.stringify(handDef))
write(template, 'tools/mc-harness/fixtures/keep.json', '{}\n')
write(template, `packages/sim/test/fixtures/${LAMP}.json`, readFileSync(join(repoRoot, `packages/sim/test/fixtures/${LAMP}.json`), 'utf-8'))
write(template, 'packages/sim/package.json', JSON.stringify({ name: '@redstone/sim', exports: { '.': './src/index.ts' } }))
write(template, 'packages/sim/src/index.ts', 'export {}\n')
write(template, '.gitignore', 'node_modules\ntools/gt-oracle/work/\nzz-*\n*.local.*\n')
mkdirSync(join(template, 'node_modules', '@redstone'), { recursive: true })
git(template, ['init', '-q', '-b', 'develop', '--object-format=sha1', '--template='])
for (const [k, v] of [['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.fsmonitor', 'false'], ['core.excludesFile', '/dev/null'], ['merge.verifySignatures', 'false']]) git(template, ['config', k, v])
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

/** 実機の盤面の代わり。1.21.1 の生成済みがあればその盤面、無ければ TS の sim の盤面 (置く・壊すの見本は、手で書いた盤面) */
function boardsOf(name: string): RawBoard[] {
  if (name === HAND) return handBoards
  const base = join(root, 'packages', 'sim', 'test', 'fixtures', `${name}.json`)
  if (existsSync(base)) return rawBoards(readJson<Fixture>(base))
  const fx = { ...resolveDefinition(name, root).def, expect: [] } as Fixture
  return [rawBoards(fx)[0], ...runFixtureOnSim(fx)]
}

/** 26.3 で撮った予約の列 [tick, 座標, 種類, 残り遅延, 優先度, 番号] と、番号の合計 */
type Row = [tick: number, pos: [number, number, number], block: string, delay: number, priority: number, order: number]
const QUEUES: Record<string, { rows: Row[]; total: number }> = {
  [LAMP]: { rows: [10, 11, 12, 13].map((t): Row => [t, [4, 1, 0], 'redstone_lamp', 14 - t, 0, 0]), total: 14 },
  [PRIO]: {
    rows: [
      ...[3, 4, 5, 6].map((t): Row => [t, [-2, 1, -15], 'redstone_lamp', 7 - t, 0, 0]),
      ...[5, 6].map((t): Row => [t, [-1, 1, -16], 'repeater', 7 - t, -1, 2]),
      ...[7, 8, 9, 10].map((t): Row => [t, [-2, 1, -15], 'redstone_lamp', 11 - t, 0, 4]),
    ], total: 7,
  },
  [HAND]: { rows: handQueue.ticks.map((t): Row => [t, handQueue.pos, handQueue.block, 6 - t, 0, 0]), total: 1 },
}

/** 本物と同じ形の run のフォルダを作る */
const decide = (at = '2026-12-01T00:00:00.000Z') => decideProvenance(root, { mc: '26.3', image: IMAGE, defaultImage: IMAGE, at })
function makeRun(label: string, names: readonly string[], start: number, provenance = decide()): void {
  const dir = dirOf(label)
  mkdirSync(join(dir, 'results'), { recursive: true })
  const plan = buildPlan('26.3', names.map(n => resolveDefinition(n, root)))
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan))
  // 生の番号は run ごとに違う所から始まる。1 本ごとの間は、ちょうど GAP_TICKS
  let time = start
  let counter = start * 10
  for (const def of plan.fixtures) {
    const { rows, total } = QUEUES[def.name]
    const result: OracleResult = {
      name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, placedGameTime: time - 8, startGameTime: time,
      counterStart: counter, counterEnd: counter + total + 1,
      chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1,
      inputs: def.name === HAND ? handRecords(time)
        : def.inputs.map(i => ({ tick: i.tick, action: i.action, pos: i.pos, result: 'Success', consumesAction: true, gameTime: time + i.tick })),
      ticks: boardsOf(def.name).map((b, i) => {
        const queue = rows.filter(([t]) => t === i - 1)
          .map(([, pos, block, delay, priority, order]) => ({ pos, block: `minecraft:${block}`, delay, priority, order: order + counter + 1 }))
        return {
          tick: i - 1, gameTime: time + Math.max(i - 1, 0),
          blocks: Object.fromEntries([...b].map(([k, v]) => [k, `minecraft:${v}`])),
          queue, levelTicks: queue.length, packedTicks: 0,
        }
      }),
    }
    writeFileSync(join(dir, 'results', `${def.name}.json`), JSON.stringify(result))
    time += def.ticks + GAP_TICKS + 8
    counter += total + 2
  }
  const summary: OracleRunSummary = {
    oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, bootMs: start, driveMs: 1, enabledFeatures: ['minecraft:vanilla'], gameRules: {},
    fixtures: plan.fixtures.map(f => ({ name: f.name, ok: true, wallMs: 1, chunkWaitTicks: 0, chunkWaitMs: 0 })),
  }
  writeFileSync(join(dir, 'results', '_run.json'), JSON.stringify(summary))
  stampRun(provenance, dir)
}
/** run.sh --twice と同じく、出どころは 1 回だけ決め、2 回目は逆の順で撮る */
const twice = (names: readonly string[] = [LAMP, PRIO], prefix = '', start = 100): void => {
  const provenance = decide()
  makeRun(`${prefix}a`, names, start, provenance)
  makeRun(`${prefix}b`, [...names].reverse(), start + 57, provenance)
}
/** run.sh --solo と同じく、1 本ずつ別の起動で撮る */
const solo = (names: readonly string[] = [LAMP, PRIO], prefix = '', start = 4000): string => {
  const provenance = decide()
  names.forEach((n, i) => makeRun(`${prefix}solo/${n}`, [n], start + i, provenance))
  return dirOf(`${prefix}solo`)
}
/** 一覧 (QUEUE_NAMES) の代わり。試験ごとに決める */
let queueNames: string[] = []
beforeEach(() => { queueNames = [] })
const place = (...flags: string[]) => run(['--run', dirOf('a'), '--same', dirOf('b'), ...flags], root, queueNames)
const place2 = (...flags: string[]) => run(['--run', dirOf('2a'), '--same', dirOf('2b'), ...flags], root, queueNames)

/** run の JSON を書き換える */
function edit<T>(label: string, file: string, f: (v: T) => void): void {
  const path = join(dirOf(label), file)
  const v = readJson<T>(path)
  f(v)
  writeFileSync(path, JSON.stringify(v))
}
const both = <T>(file: string, f: (v: T) => void): void => { edit('a', file, f); edit('b', file, f) }
const RESULT = `results/${LAMP}.json`
/** 計画と _run.json の 1 本分。2 回目は逆の順なので、番号でなく名前で引く */
const of = <T extends { name: string }>(v: { fixtures: T[] }, name = LAMP): T => v.fixtures.find(f => f.name === name)!
type PlanFile = { fixtures: PlanFixture[] }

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
    expect(r.lines.join('\n')).not.toContain('予約の列を足した (')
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
    makeRun('2b', [PRIO, LAMP], 950, decide('2027-01-01T00:00:00.000Z'))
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
    ['計画の定義が違う', /2 つの run の計画 \(定義\) が違う/, () => edit<PlanFile>('b', 'plan.json', p => { of(p).ticks = 17 })],
    ['2 回とも同じ順で撮った', /2 回目の計画の並びが、1 回目のちょうど逆でない/, () => edit<PlanFile>('b', 'plan.json', p => { p.fixtures.reverse() })],
    ['計画の名前が重なる', /同じ名前が 2 つ/, () => both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures.push(p.fixtures[0]) })],
    ['計画が空', /計画に 1 本も無い/, () => both<{ fixtures: PlanFixture[] }>('plan.json', p => { p.fixtures = [] })],
    ['撮った時の定義が今と違う', /撮った時の定義が、今の定義と違う/, () => both<PlanFile>('plan.json', p => { of(p).ticks = 17 })],
    ['2 回とも同じ失敗', /lamp-off-delay: 失敗している: boom/, () => both<OracleResult>(RESULT, r => { r.error = 'boom' })],
    ['_run.json で失敗', /成功になっていない/, () => both<OracleRunSummary>('results/_run.json', s => { of(s).ok = false })],
    ['run の失敗', /run が失敗している/, () => both<OracleRunSummary>('results/_run.json', s => { s.error = '掃除に失敗' })],
    ['_run.json が無い', /a: lamp-off-delay: _run\.json が無い/, () => { unlinkSync(join(dirOf('a'), 'results', '_run.json')) }],
    ['b だけ _run.json が無い', /b: lamp-off-delay: _run\.json が無い/, () => { unlinkSync(join(dirOf('b'), 'results', '_run.json')) }],
    ['b だけ run の失敗', /b: lamp-off-delay: run が失敗している: 掃除に失敗/, () => edit<OracleRunSummary>('b', 'results/_run.json', s => { s.error = '掃除に失敗' })],
    ['b だけ 1 本の失敗', /b: lamp-off-delay: _run\.json で成功になっていない/, () => edit<OracleRunSummary>('b', 'results/_run.json', s => { of(s).error = 'boom' })],
    ['b だけ _run.json に名前が無い', /b: lamp-off-delay: _run\.json で成功になっていない/, () => edit<OracleRunSummary>('b', 'results/_run.json', s => { s.fixtures = s.fixtures.filter(f => f.name !== LAMP) })],
    ['b だけ結果が無い', /b: lamp-off-delay: 結果が無い/, () => { unlinkSync(join(dirOf('b'), RESULT)) }],
    ['計画の版が違う', /計画の版 26\.2 が、撮った版 26\.3 と違う/, () => both<{ mc: string }>('plan.json', p => { p.mc = '26.2' })],
    ['撮れない入力を持つ定義', /lamp-off-delay: tick 2 の action step はまだ写していない/, () => {
      const rel = `tools/gt-oracle/definitions/${LAMP}.json`
      const def = readJson<Fixture>(join(root, rel))
      def.inputs[0].action = 'step'
      write(root, rel, JSON.stringify(def))
      both<PlanFile>('plan.json', p => { of(p).inputs[0].action = 'step' })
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
    ['入力の action が違う', /入力の数か並び/, () => both<OracleResult>(RESULT, r => { r.inputs[0].action = 'setblock' })],
    ['入力の座標が違う', /入力の数か並び/, () => both<OracleResult>(RESULT, r => { r.inputs[0].pos = [1, 1, 0] })],
    ['入力が入った gameTime が違う', /入力の gameTime/, () => both<OracleResult>(RESULT, r => { r.inputs[0].gameTime = 1 })],
    ['2 本目の、最後の入力が入った gameTime が違う', /priority-on-vs-lamp: tick 9 の入力の gameTime が 1/, () => both<OracleResult>(`results/${PRIO}.json`, r => { r.inputs[r.inputs.length - 1].gameTime = 1 })],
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
    // 予約の列は、queue を書かない物 (一覧に無い名前) でも確かめる
    ['tick -1 の列が空でない', /a: lamp-off-delay: tick -1 の列が空でない/, () => both<OracleResult>(RESULT, r => { r.ticks[0].levelTicks = 1 })],
    ['b だけ予約の列の欄が無い', /b: lamp-off-delay: tick 3 に queue の欄が無い/, () => edit<OracleResult>('b', RESULT, r => { delete r.ticks[4].queue })],
    ['b だけ背後で番号を使う物がある', /b: lamp-off-delay: 背後で予約順の番号を使う物がある/, () => edit<OracleResult>('b', RESULT, r => { r.counterStart!-- })],
    ['2 回の予約の列が違う', /lamp-off-delay: 2 回の結果が違う \(tick 10 の 予約 4,1,0 の block redstone_lamp: 残り 4・優先度 0・番号 0 \/ 残り 4・優先度 -1・番号 0\)/, () =>
      edit<OracleResult>('b', RESULT, r => { for (const t of r.ticks) for (const e of t.queue!) e.priority = -1 })],
    ['2 回の番号の合計が違う', /lamp-off-delay: 2 回の結果が違う \(tick - の 番号の合計: 14 \/ 15\)/, () => edit<OracleResult>('b', RESULT, r => { r.counterEnd!++ })],
    ['前の 1 本との間が足りない (1 回目)', /a: priority-on-vs-lamp: 前の lamp-off-delay の最後の tick から置くまでが 60 gt \(61 以上のはず\)/, () =>
      edit<OracleResult>('a', `results/${PRIO}.json`, r => { r.placedGameTime-- })],
    ['前の 1 本との間が足りない (2 回目)', /b: lamp-off-delay: 前の priority-on-vs-lamp の最後の tick から置くまでが 60 gt/, () =>
      edit<OracleResult>('b', RESULT, r => { r.placedGameTime-- })],
  ]
  for (const [what, message, f] of stops) {
    it(what, () => {
      twice()
      expectStopped(f() ?? place(), message)
    })
  }
  it('前の 1 本との間は、計画の並びで見る。1 本目には前が無い', () => {
    const plan = buildPlan('26.3', [LAMP, PRIO].map(n => resolveDefinition(n, root)))
    const at = (placedGameTime: number, startGameTime: number) => ({ placedGameTime, startGameTime }) as OracleResult
    const gaps = (second: OracleResult) => gapProblems({ plan, results: new Map([[LAMP, at(92, 100)], [PRIO, second]]) })
    expect(GAP_TICKS).toBe(61)
    expect(gaps(at(100 + 18 + 61, 200))).toEqual([])
    expect(gaps(at(100 + 18 + 60, 200))).toHaveLength(1)
    expect(gaps(at(Number.NaN, 200))).toHaveLength(1)
  })
  it('間の長さは、採取系 (Driver.java) と同じ', () => {
    const driver = readFileSync(join(repoRoot, 'tools/gt-oracle/java/gtoracle/Driver.java'), 'utf-8')
    expect(driver).toContain(`static final int GAP_TICKS = ${GAP_TICKS};`)
  })
  it('use の結果が Success でないのが正しい物は、名指しした物だけ', () => {
    for (const [name, results] of Object.entries(USE_RESULTS)) {
      const def = buildPlan('26.3', [resolveDefinition(name)]).fixtures[0]
      expect(def.inputs.filter(i => i.action === 'use'), name).toHaveLength(results.length)
      expect(results.some(r => r !== 'Success'), name).toBe(true)
    }
  })
  /** 盤面の無い結果。use は全部 Success */
  const bare = (name: string): [PlanFixture, OracleResult, OracleRunSummary] => {
    const def = buildPlan('26.3', [resolveDefinition(name)]).fixtures[0]
    const result = {
      name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, startGameTime: 10,
      inputs: def.inputs.map(i => ({ tick: i.tick, action: i.action, pos: i.pos, gameTime: 10 + i.tick, result: 'Success', command: { success: true } })),
      ticks: Array.from({ length: def.ticks + 2 }, (_, i) => ({ tick: i - 1, gameTime: 10 + Math.max(i - 1, 0), blocks: {} })),
    } as unknown as OracleResult
    const summary = { oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023, fixtures: [{ name: def.name, ok: true }] } as unknown as OracleRunSummary
    return [def, result, summary]
  }
  it.each(Object.keys(USE_RESULTS))('名指しした %s は、名指しした結果の時だけ通る (全部 Success でも止まる)', name => {
    const [def, result, summary] = bare(name)
    expect(resultProblems(def, result, summary)).toEqual([expect.stringContaining(`(${USE_RESULTS[name].join(',')} のはず`)])
    const uses = result.inputs.filter(i => i.action === 'use')
    uses.forEach((i, k) => { i.result = USE_RESULTS[name][k] })
    expect(resultProblems(def, result, summary)).toEqual([])
  })
  it('コマンドの入力は、成功していなければ止まる', () => {
    const [def, result, summary] = bare('wire-cut-conductor-power')
    expect(def.inputs.some(i => i.action === 'setblock')).toBe(true)
    expect(resultProblems(def, result, summary)).toEqual([])
    const i = result.inputs.findIndex(x => x.action === 'setblock')
    result.inputs[i] = { ...result.inputs[i], command: { success: false } }
    expect(resultProblems(def, result, summary).join()).toContain('成功していない')
  })
})

describe('予約の列', () => {
  const placedText = (name: string) => readFileSync(placedPath(name), 'utf-8')
  const queueOfPlaced = (name: string) => placed(name).queue
  const without = (fx: OracleFixture) => { const { queue: _q, orderTotal: _t, startGameTime: _s, generated: _g, ...rest } = fx; return rest }
  /** 2 回と 1 本だけを撮り、一覧に載せた物を置く */
  const placeWithQueue = (names: string[], prefix = '') => {
    queueNames = names
    twice([LAMP, PRIO], prefix, prefix ? 300 : 100)
    return (prefix ? place2 : place)('--solo', solo(names, prefix, prefix ? 6000 : 4000))
  }

  it('一覧に無い名前は、撮った列を捨てる', () => {
    twice()
    expect(place().code).toBe(0)
    for (const n of [LAMP, PRIO]) expect([placed(n).queue, placed(n).orderTotal]).toEqual([undefined, undefined])
  })
  it('一覧の名前は、新しい物でも初めから持つ。書くのは基準を引いた番号', () => {
    const r = placeWithQueue([PRIO])
    expect(r.code, r.lines.join('\n')).toBe(0)
    expect(r.written).toEqual([LAMP, PRIO])
    expect([placed(LAMP).queue, placed(PRIO).orderTotal]).toEqual([undefined, 7])
    expect(queueOfPlaced(PRIO)!.map(t => [t.tick, t.entries.map(e => [e.block, e.delay, e.priority, e.order])])).toEqual([
      [3, [['redstone_lamp', 4, 0, 0]]], [4, [['redstone_lamp', 3, 0, 0]]],
      [5, [['repeater', 2, -1, 2], ['redstone_lamp', 2, 0, 0]]], [6, [['repeater', 1, -1, 2], ['redstone_lamp', 1, 0, 0]]],
      [7, [['redstone_lamp', 4, 0, 4]]], [8, [['redstone_lamp', 3, 0, 4]]], [9, [['redstone_lamp', 2, 0, 4]]], [10, [['redstone_lamp', 1, 0, 4]]],
    ])
    expect(placedText(PRIO)).toBe(fixtureText(placed(PRIO)))
    expect(r.lines.join('\n')).not.toContain('予約の列を足した (')
  })
  it('予約の無い物は [] と 0 で持つ', () => {
    queueNames = [LAMP]
    twice()
    solo([LAMP])
    const none = (label: string) => edit<OracleResult>(label, RESULT, r => {
      r.counterEnd = r.counterStart! + 1
      for (const t of r.ticks) { t.queue = []; t.levelTicks = 0; if (t.tick >= 14) t.blocks['4,1,0'] = 'minecraft:redstone_lamp[lit=true]' }
    })
    for (const l of ['a', 'b', `solo/${LAMP}`]) none(l)
    const r = place('--solo', dirOf('solo'))
    expect(r.code, r.lines.join('\n')).toBe(0)
    expect([placed(LAMP).queue, placed(LAMP).orderTotal]).toEqual([[], 0])
  })

  describe('置いてある物に足す', () => {
    beforeEach(() => {
      twice()
      expect(place().code).toBe(0)
    })
    it('ほかの「比べる」欄が全部同じなら、列だけが増える。一覧に無い物は書き換えない', () => {
      const [lamp, prio] = [placedText(LAMP), placed(PRIO)]
      const r = placeWithQueue([PRIO], '2')
      expect(r.code, r.lines.join('\n')).toBe(0)
      expect(r.written).toEqual([PRIO])
      expect(placedText(LAMP)).toBe(lamp)
      expect(without(placed(PRIO))).toEqual(without(prio))
      expect(placed(PRIO).orderTotal).toBe(7)
      expect(Object.keys(placed(PRIO))).toEqual(['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'queue', 'orderTotal', 'startGameTime', 'generated'])
      expect(r.lines).toContain('予約の列を足した (ほかの「比べる」欄は同じ) 1 本: priority-on-vs-lamp')
      // 日時や開始の gameTime は、列を撮った時の物に替わる
      expect(placed(PRIO).startGameTime).not.toBe(prio.startGameTime)
    })
    it('仕分けの表の行も出す (置く・壊すを持つ物は、字の変わる欄がある)', () => {
      expect(placeWithQueue([PRIO], '2').lines).toContain(`| ${PRIO}.json | (群) | — | 相手なし | (定義の出どころ #番号) | 一致 |`)
    })
    it('足した後は、撮り直しても書き換えない', () => {
      placeWithQueue([PRIO], '2')
      const before = placedFiles()
      twice([LAMP, PRIO], '3', 900)
      const again = (...flags: string[]) => run(['--run', dirOf('3a'), '--same', dirOf('3b'), ...flags], root, queueNames)
      expect(again('--check').code).toBe(0)
      // 書き換える物が無いので、1 本だけの run は要らない
      expect(again().written).toEqual([])
      expect(placedFiles()).toEqual(before)
    })
    it('ほかの「比べる」欄が違えば、足さずに止まる (expect)', () => {
      const before = placedFiles()
      queueNames = [LAMP]
      twice([LAMP, PRIO], '2', 300)
      solo([LAMP], '2', 6000)
      const lamp = (r: OracleResult) => { for (const t of r.ticks) if (t.tick >= 16) t.blocks['3,1,0'] = 'minecraft:glass' }
      for (const l of ['2a', '2b', `2solo/${LAMP}`]) edit<OracleResult>(l, RESULT, lamp)
      const r = place2('--solo', dirOf('2solo'))
      expectStopped(r, /lamp-off-delay: expect が違う/, before)
      expect(r.lines.join('\n')).toContain('lamp-off-delay: queue が違う')
    })
    it('置いてある物の description が違っても、足さずに止まる。--replace で上書きした物は、足したとは言わない', () => {
      const fx = placed(PRIO)
      writeFileSync(placedPath(PRIO), fixtureText({ ...fx, description: fx.description + '。' }))
      expectStopped(placeWithQueue([PRIO], '2'), /priority-on-vs-lamp: description が違う/, placedFiles())
      const r = place2('--replace', '--solo', dirOf('2solo'))
      expect(r.written).toEqual([PRIO])
      expect(r.lines.join('\n')).not.toContain('予約の列を足した (')
    })
    it('一覧の綴りを間違えたら、列なしのまま終わらずに止まる', () => {
      const before = placedFiles()
      queueNames = [PRIO, 'priority-on-vs-lanp']
      twice([LAMP, PRIO], '2', 300)
      expectStopped(place2('--solo', solo([PRIO], '2', 6000)), /QUEUE_NAMES\) にあるのに、撮っていない物がある: priority-on-vs-lanp$/m, before)
      expectStopped(place2('--check'), /撮っていない物がある: priority-on-vs-lanp$/m, before)
    })
    it('1 本だけの run が無ければ止まる (足す)', () => {
      const before = placedFiles()
      queueNames = [PRIO]
      twice([LAMP, PRIO], '2', 300)
      expectStopped(place2(), /1 本だけで撮った結果が無い .*: priority-on-vs-lamp$/m, before)
    })
    it('--check は、一覧の名前に列が無ければ終了コード 1 で、何も書かない', () => {
      const before = placedFiles()
      queueNames = [PRIO]
      twice([LAMP, PRIO], '2', 300)
      expectStopped(place2('--check'), /priority-on-vs-lamp: queue が違う\npriority-on-vs-lamp: orderTotal が違う/, before)
    })
  })

  describe('置いてある列との比べ', () => {
    beforeEach(() => { expect(placeWithQueue([PRIO]).code).toBe(0) })
    const retake = (f?: (r: OracleResult) => void) => {
      twice([LAMP, PRIO], '2', 300)
      if (f) for (const l of ['2a', '2b']) edit<OracleResult>(l, `results/${PRIO}.json`, f)
    }
    const other = (r: OracleResult) => { for (const t of r.ticks) for (const e of t.queue!) if (e.block === 'minecraft:repeater') e.order++ }
    it('--check は、列の違いを最初の tick と鍵で出す', () => {
      retake(other)
      expectStopped(place2('--check'), /priority-on-vs-lamp: tick 5 の予約 -1,1,-16 の block repeater: 置いてある物 残り 2・優先度 -1・番号 2・撮った物 残り 2・優先度 -1・番号 3/, placedFiles())
    })
    it('--check は、番号の合計の違いも出す', () => {
      retake(r => { r.counterEnd!++ })
      expectStopped(place2('--check'), /priority-on-vs-lamp: orderTotal が違う/, placedFiles())
    })
    it('違えば、--replace が無ければ上書きせず、あっても 1 本だけの run を求める', () => {
      retake(other)
      const before = placedFiles()
      expectStopped(place2(), /--replace を付ける/, before)
      expectStopped(place2('--replace'), /1 本だけで撮った結果が無い .*: priority-on-vs-lamp$/m, before)
      solo([PRIO], '2', 6000)
      edit<OracleResult>(`2solo/${PRIO}`, `results/${PRIO}.json`, other)
      const r = place2('--replace', '--solo', dirOf('2solo'))
      expect(r.code, r.lines.join('\n')).toBe(0)
      expect(queueOfPlaced(PRIO)![2].entries[0]).toMatchObject({ block: 'repeater', order: 3 })
    })
    it('一覧から外すと、列を消すことになるので、--replace が無ければ止まる', () => {
      retake()
      queueNames = []
      expectStopped(place2(), /priority-on-vs-lamp: queue が違う/, placedFiles())
      expect(place2('--replace').written).toEqual([PRIO])
      expect(placed(PRIO).queue).toBeUndefined()
    })
    it('列を消したファイルを、黙って列なしで置き直さない', () => {
      writeFileSync(placedPath(PRIO), fixtureText(without(placed(PRIO)) as Fixture))
      retake()
      expectStopped(place2('--check'), /priority-on-vs-lamp: queue が違う/, placedFiles())
      unlinkSync(placedPath(PRIO))
      expectStopped(place2(), /1 本だけで撮った結果が無い/, placedFiles())
    })
    it('--sync-text は、列を持つ物でも description だけを変える', () => {
      const path = join(root, `tools/gt-oracle/definitions/${PRIO}.json`)
      const before = placed(PRIO)
      writeFileSync(path, JSON.stringify({ ...readJson<Fixture>(path), description: '直した文' }))
      expect(run(['--sync-text'], root).written).toEqual([PRIO])
      expect(placed(PRIO)).toEqual({ ...before, description: '直した文' })
      expect(placedText(PRIO)).toBe(fixtureText(placed(PRIO)))
    })
    it('--sync-text は、列の形が崩れた物でも例外にしない', () => {
      writeFileSync(placedPath(PRIO), JSON.stringify({ ...placed(PRIO), queue: [null] }, null, 2) + '\n')
      expect(run(['--sync-text'], root).code).toBe(0)
    })
    it('見張りの入口は、渡した一覧で見る', () => {
      write(root, 'conformance/26.3/README.md', [
        '# 表', '', TABLE_HEADER, '|---|---|---|---|---|---|',
        `| ${LAMP}.json | A1 | 0 | 同じ | — | — |`, `| ${PRIO}.json | 優先度 | — | 相手なし | #449 | 一致 |`, '',
      ].join('\n'))
      commitAll(root, '置いた')
      expect(checkCommitted(loadCommitted(root, '26.3', [PRIO]))).toEqual([])
      expect(checkCommitted(loadCommitted(root, '26.3', [])).map(p => [p.rule, p.at])).toEqual([['queueNames', `${PRIO}.json`]])
      expect(checkCommitted(loadCommitted(root, '26.3', [PRIO, LAMP])).map(p => [p.rule, p.at])).toEqual([['queueNames', `${LAMP}.json`]])
    })
  })

  describe('1 本だけの run が、まとめて撮った物と同じでなければ止まる', () => {
    const SOLO = `solo/${LAMP}`
    const stops: [what: string, message: RegExp, f: () => void][] = [
      ['フォルダの中にまとめて撮った run がある', /1 本だけの all: 計画が 1 本でない \(2 本\)/, () => { cpSync(dirOf('a'), dirOf('solo/all'), { recursive: true }) }],
      ['--run の写し', /1 本だけの lamp-off-delay: ほかの run と同じ起動/, () => edit<RunProvenance>(SOLO, PROVENANCE_FILE, p => { p.runId = readJson<RunProvenance>(join(dirOf('a'), PROVENANCE_FILE)).runId })],
      ['--same の写し', /1 本だけの lamp-off-delay: ほかの run と同じ起動/, () => edit<RunProvenance>(SOLO, PROVENANCE_FILE, p => { p.runId = readJson<RunProvenance>(join(dirOf('b'), PROVENANCE_FILE)).runId })],
      ['ほかの 1 本だけの run の写し', /1 本だけの lamp-off-delay: ほかの run と同じ起動/, () => edit<RunProvenance>(SOLO, PROVENANCE_FILE, p => { p.runId = readJson<RunProvenance>(join(dirOf(`solo/${PRIO}`), PROVENANCE_FILE)).runId })],
      ...(['commit', 'captureHash', 'image', 'mc'] as const).map((k): [string, RegExp, () => void] =>
        [`${k} が違う`, new RegExp(`1 本だけの lamp-off-delay: ${k} が --run と違う`), () => edit<RunProvenance>(SOLO, PROVENANCE_FILE, p => { p[k] = 'x' })]),
      ['撮った時に置けない理由がある', /1 本だけの lamp-off-delay: 撮った時に 未コミットの変更がある/, () => edit<RunProvenance>(SOLO, PROVENANCE_FILE, p => { p.problems = ['未コミットの変更がある'] })],
      ['定義が違う', /1 本だけの lamp-off-delay: lamp-off-delay の計画 \(定義\) が --run と違う/, () => edit<PlanFile>(SOLO, 'plan.json', p => { of(p).description = 'x' })],
      ['計画の版が違う', /1 本だけの lamp-off-delay: lamp-off-delay の計画 \(定義\) が --run と違う/, () => edit<{ mc: string }>(SOLO, 'plan.json', p => { p.mc = '26.2' })],
      ['まとめて撮っていない物', /計画 \(定義\) が --run と違う/, () => edit<PlanFile>(SOLO, 'plan.json', p => { of(p).name = 'x' })],
      ['失敗している', /1 本だけの lamp-off-delay: lamp-off-delay: _run\.json で成功になっていない/, () => edit<OracleRunSummary>(SOLO, 'results/_run.json', s => { of(s).ok = false })],
      ['結果が無い', /1 本だけの lamp-off-delay: lamp-off-delay: 結果が無い/, () => unlinkSync(join(dirOf(SOLO), RESULT))],
      ['tick が足りない', /1 本だけの lamp-off-delay: lamp-off-delay: tick の並び/, () => edit<OracleResult>(SOLO, RESULT, r => { r.ticks.pop() })],
      ['tick -1 の列が空でない', /1 本だけの lamp-off-delay: lamp-off-delay: tick -1 の列が空でない/, () => edit<OracleResult>(SOLO, RESULT, r => { r.ticks[0].levelTicks = 1 })],
      ['盤面が違う', /1 本だけの lamp-off-delay: lamp-off-delay の結果が --run と違う \(tick 3 の 0,0,0: minecraft:stone \/ minecraft:glass\)/, () => edit<OracleResult>(SOLO, RESULT, r => { r.ticks[4].blocks['0,0,0'] = 'minecraft:glass' })],
      ['入力の効き方が違う', /の結果が --run と違う \(tick - の 入力の効き方/, () => edit<OracleResult>(SOLO, RESULT, r => { r.inputs[0].consumesAction = false })],
      ['列が違う', /の結果が --run と違う \(tick 10 の 予約 4,1,0 の block redstone_lamp: 残り 4・優先度 0・番号 0 \/ 残り 4・優先度 1・番号 0\)/, () =>
        edit<OracleResult>(SOLO, RESULT, r => { for (const t of r.ticks) for (const e of t.queue!) e.priority = 1 })],
      ['番号の合計が違う', /の結果が --run と違う \(tick - の 番号の合計: 14 \/ 13\)/, () => edit<OracleResult>(SOLO, RESULT, r => { r.counterEnd!-- })],
      ['出どころが無い', /provenance\.json が無い/, () => unlinkSync(join(dirOf(SOLO), PROVENANCE_FILE))],
      ['足りない', /1 本だけで撮った結果が無い .*: lamp-off-delay$/m, () => rmSync(dirOf(SOLO), { recursive: true })],
    ]
    beforeEach(() => {
      queueNames = [LAMP, PRIO]
      twice()
      solo()
    })
    it('そろっていれば書く', () => {
      write(root, 'tools/gt-oracle/work/runs/solo/.DS_Store', 'x')
      expect(place('--solo', dirOf('solo')).written).toEqual([LAMP, PRIO])
    })
    for (const [what, message, f] of stops) {
      it(what, () => {
        f()
        expectStopped(place('--solo', dirOf('solo')), message)
      })
    }
    it('--solo が無い・フォルダが無い', () => {
      expectStopped(place(), /1 本だけで撮った結果が無い .*: lamp-off-delay・priority-on-vs-lamp$/m)
      expectStopped(place('--solo', dirOf('none')), /ENOENT/)
    })
    it('1 本だけの run は、置く物を全部撮っていなくてもよい (列を書く物だけ)', () => {
      queueNames = [PRIO]
      rmSync(dirOf(SOLO), { recursive: true })
      expect(place('--solo', dirOf('solo')).written).toEqual([LAMP, PRIO])
    })
    it('3 つが同じでも、見張りに落ちる列は書かない', () => {
      for (const l of ['a', 'b', SOLO]) edit<OracleResult>(l, RESULT, r => { for (const t of r.ticks) for (const e of t.queue!) e.priority = 1 })
      expectStopped(place('--solo', dirOf('solo')), /lamp-off-delay: 見張り \(queueBoard\) で落ちる/)
    })
  })

  // 2 本では、逆順・間・1 本だけの検査が端だけを見ていても気づけないので、4 本で見る (3 本でも、逆順の端が合えば真ん中も合う)
  describe('予約の無い物を足した 4 本', () => {
    const THIRD = 'lever-wire-lamp'
    const FOURTH = 'torch-chain-2'
    const ALL = [LAMP, PRIO, THIRD, FOURTH]
    for (const n of [THIRD, FOURTH]) QUEUES[n] = { rows: [], total: 0 }
    beforeEach(() => {
      for (const n of [THIRD, FOURTH]) for (const rel of [`tools/mc-harness/fixtures/${n}.json`, `packages/sim/test/fixtures/${n}.json`]) write(root, rel, readFileSync(join(repoRoot, rel), 'utf-8'))
      commitAll(root, '足した 2 本')
    })
    it.each([
      ['同じ順', [0, 1, 2, 3]], ['端の 2 本だけが逆', [3, 1, 2, 0]], ['真ん中の 2 本だけが逆', [0, 2, 1, 3]], ['前の半分だけが逆', [3, 2, 0, 1]],
      ['後ろの半分だけが逆', [2, 3, 1, 0]], ['ずらしただけ', [1, 2, 3, 0]], ['隣どうしを替えた', [1, 0, 3, 2]],
    ])('2 回目は、全部がちょうど逆の順でなければ止まる (%s)', (_what, order) => {
      const provenance = decide()
      makeRun('a', ALL, 100, provenance)
      makeRun('b', order.map(i => ALL[i]), 157, provenance)
      expectStopped(place(), /2 回目の計画の並びが、1 回目のちょうど逆でない/)
    })
    it('2 回目がちょうど逆の順なら、4 本とも書く', () => {
      twice(ALL)
      expect(place().written).toEqual(ALL)
    })
    it.each([['a', PRIO], ['a', THIRD], ['a', FOURTH], ['b', THIRD], ['b', PRIO], ['b', LAMP]])('前の 1 本との間は、どの 1 本でも見る (%s の %s)', (label, name) => {
      twice(ALL)
      edit<OracleResult>(label, `results/${name}.json`, r => { r.placedGameTime-- })
      expectStopped(place(), new RegExp(`${label}: ${name}: 前の \\S+ の最後の tick から置くまでが 60 gt`))
    })
    it.each(ALL)('2 回の結果は、どれも比べる (%s)', name => {
      twice(ALL)
      edit<OracleResult>('b', `results/${name}.json`, r => { r.ticks[3].blocks['0,0,0'] = 'minecraft:glass' })
      expectStopped(place(), new RegExp(`^${name}: 2 回の結果が違う \\(tick 2 の 0,0,0: `, 'm'))
    })
    it.each(ALL)('1 本だけの run は、どれも確かめる (%s)', name => {
      queueNames = ALL
      twice(ALL)
      const dir = solo(ALL)
      edit<OracleResult>(`solo/${name}`, `results/${name}.json`, r => { r.ticks[3].blocks['0,0,0'] = 'minecraft:glass' })
      expectStopped(place('--solo', dir), new RegExp(`1 本だけの ${name}: ${name} の結果が --run と違う`))
    })
    it('予約の無い物 ([] を書く) にも、1 本だけの run を求める', () => {
      queueNames = [THIRD]
      twice(ALL)
      expectStopped(place(), /1 本だけで撮った結果が無い .*: lever-wire-lamp$/m)
      expect(place('--solo', solo([THIRD])).written).toEqual(ALL)
      expect([placed(THIRD).queue, placed(THIRD).orderTotal]).toEqual([[], 0])
    })
    it('予約の無い物 ([] を書く) も、置いてある物に足すだけで書ける', () => {
      twice(ALL)
      expect(place().code).toBe(0)
      queueNames = [THIRD]
      twice(ALL, '2', 600)
      const r = place2('--solo', solo([THIRD], '2', 6000))
      expect(r.lines).toContain('予約の列を足した (ほかの「比べる」欄は同じ) 1 本: lever-wire-lamp')
      expect(r.written).toEqual([THIRD])
      expect([placed(THIRD).queue, placed(THIRD).orderTotal]).toEqual([[], 0])
    })
  })
})

describe('置く・壊す', () => {
  const HAND_RESULT = `results/${HAND}.json`
  type Loose = Record<string, any>
  const [RB, LAMP_AT, REFUSED, LEVER, , BREAK, BREAK_AIR] = handDef.inputs.keys()
  const record = (k: number, f: (r: Loose) => void) => both<OracleResult>(HAND_RESULT, r => f(r.inputs[k]))
  beforeEach(() => twice([HAND, LAMP]))

  it('撮る側の欄と断られた place を外して書き、表には、sim に当てずに要約を出す', () => {
    const r = place()
    expect(r.lines.join('\n')).toContain('書いた 2 本')
    expect(placed(HAND).inputs).toEqual(handInputs)
    expect(readFileSync(placedPath(HAND), 'utf-8')).toBe(fixtureText(placed(HAND)))
    expect(r.lines).toContain(`| ${HAND}.json | (群) | — | 相手なし | (定義の出どころ #番号) | 対象外 (place・break) a23a619ae6cf |`)
    // 置いて、表を書いて、コミットすれば、見張りの入口も通る
    write(root, 'conformance/26.3/README.md', [
      '# 表', '', TABLE_HEADER, '|---|---|---|---|---|---|', ...r.lines.filter(l => l.startsWith('| ')).map(l => l.replace('(群)', 'A1').replace('#番号', '#458')), '',
    ].join('\n'))
    commitAll(root, '置いた')
    expect(checkCommitted(loadCommitted(root, '26.3', queueNames))).toEqual([])
  })
  it('撮り直しても同じなら書き換えず、--check も通る', () => {
    place()
    const before = placedFiles()
    twice([HAND, LAMP], '2', 700)
    expect(place2('--check').code).toBe(0)
    expect(place2().written).toEqual([])
    expect(placedFiles()).toEqual(before)
  })
  it('--sync-text は、置く・壊すを持つ物でも、description だけを合わせる', () => {
    place()
    const before = placed(HAND)
    write(root, `tools/gt-oracle/definitions/${HAND}.json`, JSON.stringify({ ...handDef, description: '直した文' }))
    expect(run(['--sync-text'], root).written).toEqual([HAND])
    expect(placed(HAND)).toEqual({ ...before, description: '直した文' })
  })
  // 撮る時に失敗にする条件 (PR #460 の本文 §3 の 12 個) を 1 つずつ。2 回とも同じに崩すので、2 回の比べでは止まらない
  const stops: [what: string, message: RegExp, f: () => void][] = [
    ['1 戻りの種類', /hand-sample: tick 0 の place \[1,1,1\]: 戻りが Pass \(Success のはず\)/, () => record(RB, r => { r.result = 'Pass' })],
    ['2 手が空でない', /hand-sample: tick 0 の place \[2,1,1\]: .*手の物が減っていない/, () => record(LAMP_AT, r => { r.handEmpty = false })],
    ['3 置いた先の前と後が同じ', /hand-sample: .*置いた先が minecraft:redstone_lamp\[lit=true\] のまま/, () => record(LAMP_AT, r => { r.before = r.block })],
    ['4 置いた先のマス', /hand-sample: .*置いた先のマスが \[4,0,1\]/, () => record(LEVER, r => { r.target = [4, 0, 1] })],
    ['5 読み直した状態', /hand-sample: .*読み直した状態が lever\[face=floor,facing=east,/, () => record(LEVER, r => { r.block = 'minecraft:lever[face=floor,facing=east,powered=false]' })],
    ['6 断られたのに変わった', /hand-sample: .*断られたのに、置いた先が/, () => record(REFUSED, r => { r.block = 'minecraft:stone' })],
    ['7 押したマスの輪郭の形が空', /hand-sample: .*押したマス minecraft:water\[level=0\] の輪郭の形が空/, () => record(RB, r => { r.pressed = 'minecraft:water[level=0]'; r.pressedEmpty = true })],
    ['8 壊すの戻りが偽', /hand-sample: .*壊すの戻りが false/, () => record(BREAK, r => { r.result = false })],
    ['9 壊す前が before と違う', /hand-sample: .*壊す前が stone \(air のはず\)/, () => record(BREAK_AIR, r => { r.before = 'minecraft:stone' })],
    ['9 空気を壊した', /hand-sample: .*壊す前が air \(空気を壊すなら/, () => record(BREAK, r => { r.before = 'minecraft:air' })],
    ['記録が足りない', /hand-sample: 入力の数か並びが、定義と違う/, () => both<OracleResult>(HAND_RESULT, r => { r.inputs.splice(1, 1) })],
    ['use が Pass', /hand-sample: use の結果が Pass/, () => record(4, r => { r.result = 'Pass' })],
    ['10 place の前の記録が無い', /hand-sample: .*前か後の状態の記録が無い/, () => record(LAMP_AT, r => { delete r.before })],
    ['10 break の前の記録が無い', /hand-sample: .*前か後の状態の記録が無い/, () => record(BREAK, r => { delete r.before })],
    ['11 壊した人のモードが違う', /hand-sample: .*壊した人のモードが survival/, () => record(BREAK, r => { r.mode = 'survival' })],
    ['12 壊しても変わらない', /hand-sample: .*壊した後も water\[level=0\] のまま/, () => record(BREAK, r => { r.before = r.block = 'minecraft:water[level=0]' })],
    ['place が入った gameTime が違う', /hand-sample: tick 0 の入力の gameTime が 1/, () => record(LEVER, r => { r.gameTime = 1 })],
    ['break が入った gameTime が違う', /hand-sample: tick 2 の入力の gameTime が 1/, () => record(BREAK, r => { r.gameTime = 1 })],
    ['畳まれる替わり方 (石 → 白い羊毛)', /hand-sample: .*盤面が 1 マス違う \(最初は tick 8 の 0,0,1: 実機 white_wool・fixture stone\)/, () =>
      both<OracleResult>(HAND_RESULT, r => { for (const t of r.ticks) if (t.tick >= 8) t.blocks['0,0,1'] = 'minecraft:white_wool' })],
    ['置いた先が片方だけ違う', /入力の効き方/, () => edit<OracleResult>('b', HAND_RESULT, r => { r.inputs[LEVER].pressed = 'minecraft:dirt' })],
  ]
  it.each(stops)('%s で止まる', (_what, message, f) => {
    f()
    expectStopped(place(), message)
  })
  /** 定義を変えて撮り直した形にする */
  const redefine = (f: (def: Loose) => void) => {
    const def = structuredClone(handDef)
    f(def)
    write(root, `tools/gt-oracle/definitions/${HAND}.json`, JSON.stringify(def))
    commitAll(root, '定義')
    toDevelop(root)
    for (const l of ['a', 'b']) rmSync(dirOf(l), { recursive: true })
    twice([HAND, LAMP])
  }
  it.each<[string, RegExp, (def: Loose) => void]>([
    ['result が any', /見張り \(inputs\) で落ちる: .*result が any/, d => { d.inputs[RB].hand.result = 'any' }],
    ['before が any', /見張り \(inputs\) で落ちる: .*before が any/, d => { d.inputs[BREAK].hand = { before: 'any' } }],
    ['block が一部だけ', /見張り \(definition\) で落ちる: inputs が定義と違う/, d => { d.inputs[LEVER].block = 'lever[facing=north]' }],
    ['hand の形が違う', /hand-sample: .*hand\.face が 6 方向の名前でない/, d => { d.inputs[RB].hand.face = 'top' }],
  ])('定義の %s は、撮れても置けない', (_what, message, f) => {
    redefine(f)
    expectStopped(place(), message)
  })
  it('定義の mode が survival は、survival で撮れても置けない', () => {
    redefine(d => { d.inputs[BREAK].hand = { mode: 'survival' } })
    record(BREAK, r => { r.mode = 'survival' })
    expectStopped(place(), /見張り \(inputs\) で落ちる: .*mode が survival/)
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
    // 短い名前の origin/develop は、手元の同じ名前の枝とタグを先に読む
    ['枝で直した採取系を、手元の origin/develop という枝とタグが指している', /origin\/develop と違う/, () => {
      write(root, 'tools/gt-oracle/run.sh', '# 直した\n')
      commitAll(root, '枝で直した')
      for (const ref of ['refs/heads/origin/develop', 'refs/tags/origin/develop']) git(root, ['update-ref', ref, 'HEAD'])
      twice()
      expect(decide().commit).toBe(CAPTURE_COMMIT)
    }],
    ...CAPTURE.map((p): [string, RegExp, () => void] => [`採取系 ${p} が違う`, /origin\/develop と違う/, () => {
      write(root, fileOf(p), '// 直した\n')
      commitAll(root, '枝で直した')
      twice()
    }]),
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
    ['.gitignore に当たる 1.21.1 の定義', /!! tools\/mc-harness\/fixtures\/zz-x\.json/, () => { write(root, 'tools/mc-harness/fixtures/zz-x.json', '{}\n'); twice() }],
    ['.gitignore に当たる java', /!! tools\/gt-oracle\/java\/gtoracle\/A\.local\.java/, () => { write(root, 'tools/gt-oracle/java/gtoracle/A.local.java', '//\n'); twice() }],
    ['origin/develop が無い', /origin\/develop が無い/, () => { git(root, ['update-ref', '-d', 'refs/remotes/origin/develop']); twice() }],
    // rev-parse --verify は、完全な名前でも、その ref が無ければ refs/heads/ の下の同じ名前の枝を読む
    ['origin/develop が無く、refs/remotes/origin/develop という名前の枝がある', /origin\/develop が無い/, () => {
      git(root, ['update-ref', '-d', 'refs/remotes/origin/develop'])
      git(root, ['update-ref', 'refs/heads/refs/remotes/origin/develop', 'HEAD'])
      twice()
    }],
    ['develop に採取系が無い', /採取系の commit が無い/, () => {
      git(root, ['checkout', '-q', '--orphan', 'empty'])
      git(root, ['rm', '-rqf', '--cached', '.'])
      commit(root, '空')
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
    // 定義も採取系も本番と同じ字でも、--dir で撮った物は置けない
    ['--dir で撮った', /a: 撮った時に --dir で撮った/, () => {
      const provenance = decideProvenance(root, { mc: '26.3', image: IMAGE, defaultImage: IMAGE, dir: '/somewhere' })
      expect(commitLabel(provenance)).toBe(`${CAPTURE_COMMIT}-dirty`)
      makeRun('a', [LAMP, PRIO], 100, provenance)
      makeRun('b', [LAMP, PRIO], 157, provenance)
    }],
    ['2 回の採取系が違う', /2 つの run の captureHash が違う/, () => { twice(); edit<RunProvenance>('b', PROVENANCE_FILE, p => { p.captureHash = 'x' }) }],
  ]
  for (const [what, message, f] of stops) {
    it(what, () => {
      f()
      expectStopped(place(), message)
    })
  }
  it('採取系の一覧', () => {
    expect([...CAPTURE_PATHS]).toEqual(CAPTURE)
  })
  it.each(['取り込まない枝', '取り込む枝'])('squash でマージした採取系は、その commit を書く (%s)', kind => {
    const before = git(root, ['rev-parse', 'HEAD']).trim()
    for (const text of ['# 直した 1\n', '# 直した 2\n']) {
      write(root, 'tools/gt-oracle/run.sh', text)
      commitAll(root, '枝で直した')
    }
    const branch = git(root, ['rev-parse', 'HEAD']).trim()
    git(root, ['checkout', '-q', '--detach', before])
    write(root, 'tools/gt-oracle/run.sh', '# 直した 2\n')
    commitAll(root, 'squash')
    const squash = git(root, ['rev-parse', 'HEAD']).trim()
    toDevelop(root)
    git(root, ['checkout', '-q', '--detach', branch])
    if (kind === '取り込む枝') {
      git(root, ['merge', '-q', '--no-commit', '--no-ff', squash])
      commit(root, 'develop を取り込む')
    }
    twice()
    expect(place().code).toBe(0)
    expect(placed(LAMP).generated.oracle.commit).toBe(squash)
  })
  it('git は、フックの中から呼ばれた時の GIT_DIR や GIT_INDEX_FILE を引き継がない', () => {
    // 引き継ぐと、pre-commit の中で試験を回した時に、本物の索引に書いてしまう
    const other = join(tmp, 'other.git')
    vi.stubEnv('GIT_DIR', other)
    vi.stubEnv('GIT_INDEX_FILE', join(tmp, 'other-index'))
    vi.stubEnv('GIT_WORK_TREE', tmp)
    try {
      expect(gitBare(root, ['rev-parse', '--git-dir']).trim()).toBe('.git')
      commitAll(root, '何か')
      expect(decide().problems).toEqual([])
      git(tmp, ['clone', '-q', pathToFileURL(root).href, newRoot()])
    } finally {
      vi.unstubAllEnvs()
    }
    expect([existsSync(other), existsSync(join(tmp, 'other-index'))]).toEqual([false, false])
    // git を呼ぶのは provenance.ts の git() だけ
    const callers = trackedFiles(repoRoot).filter(f => /^tools\/gt-oracle\/[^/]+\.ts$/.test(f) && /(exec|spawn)\w*\(\s*['"`]git\b/.test(readFileSync(join(repoRoot, f), 'utf-8')))
    expect(callers).toEqual(['tools/gt-oracle/provenance.ts'])
  })
  it('浅い clone', () => {
    const origin = root
    root = newRoot()
    git(tmp, ['clone', '-q', '--depth', '1', '-b', 'develop', pathToFileURL(origin).href, root])
    mkdirSync(join(root, 'node_modules', '@redstone'), { recursive: true })
    symlinkSync('../../packages/sim', join(root, 'node_modules', '@redstone', 'sim'))
    twice()
    expectStopped(place(), /浅い clone/)
  })
  it('git のリポでない所では、何も言えないので置けない', () => {
    rmSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, '.git'), '')
    expect(decide().problems.join()).toMatch(/浅い clone.*git status を読めない/)
    twice()
    expectStopped(place(), /git ls-files を読めない/)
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
    expect(r.lines.join('\n')).toContain('| lamp-off-delay.json | (群) | 5 (最初は tick 14 の 4,1,0・印 c44f19e0) | (判定) | (理由) | — |')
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
    writeFileSync(placedPath(LAMP), fixtureText({ ...fx, description: fx.description + '。' }))
    expectStopped(place2('--check'), /lamp-off-delay: description が違う/, placedFiles())
  })
  it('コミットした物を手元で消していたら、残りだけを見て「同じ」と言わず、書き直しもしない', () => {
    commitAll(root, '置いた')
    unlinkSync(placedPath(PRIO))
    const before = placedFiles()
    second([LAMP])
    expectStopped(place2('--check'), /撮っていない物がある \(全部を撮る\): priority-on-vs-lamp/, before)
    expectStopped(place2(), /撮っていない物がある/, before)
    for (const l of ['2a', '2b']) rmSync(dirOf(l), { recursive: true })
    second()
    expectStopped(place2('--check'), /コミットした物が手元に無い .*: priority-on-vs-lamp/, before)
    expectStopped(place2(), /コミットした物が手元に無い/, before)
    // やめる時は、索引からも消す
    git(root, ['rm', '-q', '--cached', `conformance/26.3/${PRIO}.json`])
    expect(place2().written).toEqual([PRIO])
  })
  it('手元の隠しファイルは、置いてある物に数えない', () => {
    write(root, 'conformance/26.3/._lamp-off-delay.json', 'x')
    second()
    expect(place2('--check').code).toBe(0)
    expect(run(['--sync-text'], root).code).toBe(0)
    // 追跡していれば見張り (tracked) が落とす。「手元に無い」とは言わない
    git(root, ['add', '-f', 'conformance/26.3/._lamp-off-delay.json'])
    expect(place2('--check').code).toBe(0)
  })
  it('ほかの版の置き場と、置き場の下のフォルダは、顔ぶれに数えない', () => {
    for (const rel of ['conformance/26.4/a.json', 'conformance/26.3/raw/a.json']) write(root, rel, '{}\n')
    commitAll(root, 'ほかの版')
    second()
    expect(place2('--check').code).toBe(0)
  })

  describe('見張りの入口 (置いて、表を書いて、コミットする)', () => {
    beforeEach(() => {
      const rows = run(['--run', dirOf('a'), '--same', dirOf('b'), '--replace'], root, queueNames)
      expect(rows.code).toBe(0)
      write(root, 'conformance/26.3/README.md', [
        '# 表', '', TABLE_HEADER, '|---|---|---|---|---|---|',
        `| ${LAMP}.json | A1 | 0 | 同じ | — | — |`, `| ${PRIO}.json | 優先度 | — | 相手なし | #449 | 一致 |`, '',
      ].join('\n'))
      commitAll(root, '置いた')
    })
    const check = () => checkCommitted(loadCommitted(root, '26.3', queueNames))
    it('通る', () => {
      expect(check()).toEqual([])
    })
    it('追跡しているファイルを読む', () => {
      for (const rel of ['tools/gt-oracle/server.jar', 'conformance/blocks.json']) write(root, rel, 'x\n')
      expect(check()).toEqual([])
      git(root, ['add', 'tools/gt-oracle/server.jar', 'conformance/blocks.json'])
      expect(check().map(p => [p.rule, p.at])).toEqual([['tracked', 'conformance/blocks.json'], ['tracked', 'tools/gt-oracle/server.jar']])
    })
    it('追跡していない隠しファイルでは落ちず、追跡したら落ちる', () => {
      for (const f of ['.DS_Store', '._lamp-off-delay.json']) write(root, `conformance/26.3/${f}`, 'x')
      expect(check()).toEqual([])
      git(root, ['add', '-f', 'conformance/26.3/.DS_Store'])
      expect(check().map(p => [p.rule, p.at])).toEqual([['tracked', 'conformance/26.3/.DS_Store']])
    })
    it('版に数えるのは、隠しフォルダでないフォルダだけ', () => {
      for (const d of ['.idea', '26.4']) mkdirSync(join(root, 'conformance', d))
      write(root, 'conformance/memo.txt', 'x')
      expect(committedVersions(root)).toEqual(['26.3', '26.4'])
    })
    it('手で書き換えた物・置いただけの物で落ちる', () => {
      const text = readFileSync(placedPath(LAMP), 'utf-8')
      writeFileSync(placedPath(LAMP), text.replace('"tick": 14', '"tick": 15'))
      expect(check().map(p => p.rule)).toContain('diff')
      writeFileSync(placedPath(LAMP), text)
      write(root, 'conformance/26.3/x.json', text)
      expect(check().map(p => p.rule)).toContain('tableNames')
    })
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
      expect(r.lines).toEqual(['2 本のうち 1 本の description を定義に合わせた: lamp-off-delay'])
      expect(sync().written).toEqual([])
      expect(sync().lines).toEqual(['2 本: description は全部、定義と同じ'])
    })
    it('無い版・空の置き場では、「同じ」と言わずに止まる', () => {
      expectStopped(run(['--sync-text', '--version', '26.4'], root), /conformance\/26\.4 に、置いてある物が無い/, placedFiles())
      for (const n of [LAMP, PRIO]) unlinkSync(placedPath(n))
      expectStopped(sync(), /conformance\/26\.3 に、置いてある物が無い/)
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
    [['--run', 'x', '--same', 'y', '--version', '26.3']], [['--solo', 'x']], [['--run', 'x', '--same', 'y', '--solo']],
    [['--run', 'x', '--same', 'y', '--solo', 'z', '--check']], [['--sync-text', '--solo', 'z']],
  ])('%j は使い方を出して終了コード 2', args => {
    const r = run(args, root)
    expect(r.code).toBe(2)
    expect(r.lines.join('\n')).toContain('使い方')
  })
  it('run のフォルダが無ければ止まる', () => {
    expectStopped(run(['--run', join(root, 'x'), '--same', join(root, 'y')], root), /./)
  })
})
