import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildDatapack, buildPlan, COMMAND_ACTIONS, definitionsDir, definitionsIn, FROZEN_RULES, harnessDefinitionsDir, resolveDefinition,
  SUPPORTED_ACTIONS, unsupported,
  type Definition,
} from './gen-datapack.js'
import {
  chainIssues, columnIssues, firstQueueDiff, fixtureText, orderTotalOf, queueOf, queueProblems, resultToFixture, type OracleResult,
} from './to-fixture.js'
import { diffAgainstBaseline, diffRuns, formatBaselineReport, rawBoards } from './compare.js'
import { extractedProblems, KNOWN_SERVER_SHA1, parseBundleList } from './fetch-jar.js'
import { handDef, handInputs, handResult } from './hand-sample.js'
import { repoRoot, type Provenance, type RunProvenance } from './provenance.js'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'
import type { FixtureQueueEntry, FixtureQueueTick } from '../../packages/sim/src/fixture-driver.js'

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
  it('--twice の 2 回目は逆の順で、--solo は 1 本ずつ別の run で撮る (どちらも run_once を通る)', () => {
    expect(sh).toContain('  for (( i = ${#NAMES[@]} - 1; i >= 0; i-- )); do REVERSED+=("${NAMES[i]}"); done\n  run_once b "${REVERSED[@]}"\n')
    expect(sh).toContain('if [[ $SOLO -eq 1 ]]; then\n  for name in "${NAMES[@]}"; do run_once "solo/$name" "$name"; done\nelse\n  run_once a "${NAMES[@]}"\nfi\n')
    expect(sh).toContain('if [[ $TWICE -eq 1 && $SOLO -eq 1 ]]; then\n  echo "--twice と --solo は一緒に使えない" >&2\n  exit 1\nfi\n')
    expect([...sh.matchAll(/^ *run_once /gm)]).toHaveLength(2)
    expect(sh.split('run_once "solo/')).toHaveLength(2)
    // 1 本ごとに javac し直さない
    expect(sh.indexOf('javac --release')).toBeLessThan(sh.indexOf('run_once() {'))
  })
  it('使い方は、頭の注の「使い方」の段落を全部出す', () => {
    const [, from, to] = /sed -n '(\d+),(\d+)p'/.exec(sh)!
    const lines = sh.split('\n')
    expect(lines[Number(from) - 1]).toMatch(/^# run\.sh/)
    expect(lines.slice(Number(from) - 1, Number(to)).join('\n')).toContain('--solo は')
    expect(lines.slice(Number(from), Number(to)).filter(l => /^# *流れ/.test(l))).toEqual([])
    expect([lines[Number(to) - 1], lines[Number(to)].startsWith('# 流れ')]).toEqual(['#', true])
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

  // 身代わりの npx と docker で動かす。計画を作る呼び出しの名前の並びを、呼んだ順に返す (字を見る試験では、渡し忘れに気づけない)。
  // jar も Docker も使わないので、EULA への同意の段を外した写しを動かす (試験から同意の印を付けない)
  const dir = mkdtempSync(join(tmpdir(), 'gt-run-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const defs = join(dir, 'defs')
  for (const d of [defs, join(dir, 'empty')]) mkdirSync(d)
  for (const n of ['b', 'a', 'c']) writeFileSync(join(defs, `${n}.json`), '{}')
  const noEula = sh.replace(/^if \[\[ "\$\{GT_ORACLE_ACCEPT_EULA:-\}" != "true" \]\]; then\n[\s\S]*?\nfi\n/m, '')
  const runSh = (args: string[], fails = '', text = noEula): { status: number | null; plans: string[]; out: string } => {
    const [bin, gt, log] = [join(dir, 'bin'), join(dir, 'repo', 'tools', 'gt-oracle'), join(dir, 'log')]
    for (const d of [join(dir, 'repo'), bin]) rmSync(d, { recursive: true, force: true })
    for (const d of [bin, gt]) mkdirSync(d, { recursive: true })
    writeFileSync(join(gt, 'run.sh'), text)
    writeFileSync(log, '')
    // fails は「失敗させる呼び出し 引数」の形 (* が使える)
    writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\n[[ "docker $*" != $STUB_FAILS ]]\n', { mode: 0o755 })
    // npx --no-install tsx <ファイル> <引数 ...>
    writeFileSync(join(bin, 'npx'), [
      '#!/usr/bin/env bash', 'shift 2', 'file="$(basename "$1")"; shift',
      'case "$file" in',
      '  gen-datapack.ts) echo "$*" >> "$STUB_LOG" ;;',
      '  compare.ts) if [[ "$1" == --same ]]; then echo "same ${2##*/} ${3##*/}" >> "$STUB_LOG"; fi ;;',
      'esac', '[[ "$file $*" != $STUB_FAILS ]]', '',
    ].join('\n'), { mode: 0o755 })
    const r = spawnSync('bash', [join(gt, 'run.sh'), ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GT_ORACLE_ACCEPT_EULA: '', STUB_LOG: log, STUB_FAILS: fails },
    })
    const plans = readFileSync(log, 'utf-8').split('\n').filter(Boolean).map(l => l.replace(/^--run \S+\/runs\/(\S+) --version \S+/, '$1').replace(/\b\d{8}-\d{6}-/g, '').replace(defs, 'D'))
    return { status: r.status, plans, out: r.stdout + r.stderr }
  }
  it.each<[string[], string[]]>([
    [[], ['a lever-wire-lamp lamp-off-delay']],
    [['x', 'y', 'z'], ['a x y z']],
    [['--twice', 'x', 'y', 'z'], ['a x y z', 'b z y x', 'same a b']],
    [['x', '--twice', 'y'], ['a x y', 'b y x', 'same a b']],
    [['--solo', 'x', 'y', 'z'], ['solo/x x', 'solo/y y', 'solo/z z']],
    // --dir で名前を省いたら、フォルダの定義を名前の順に全部
    [['--dir', defs], ['a --dir D a b c']],
    [['--dir', defs, '--twice'], ['a --dir D a b c', 'b --dir D c b a', 'same a b']],
    [['--solo', '--dir', defs], ['solo/a --dir D a', 'solo/b --dir D b', 'solo/c --dir D c']],
    [['--dir', defs, '--twice', 'c', 'a'], ['a --dir D c a', 'b --dir D a c', 'same a b']],
  ])('%j で作る計画は %j', (args, plans) => {
    const r = runSh(args)
    expect([r.status, r.plans], r.out).toEqual([0, plans])
  })
  it.each<[string[], string]>([
    ...['to-fixture.ts *-a', 'to-fixture.ts *-b', 'docker *-a/server *', 'docker *-b/server *', 'compare.ts --same *'].map((f): [string[], string] => [['x', '--twice', 'y'], f]),
    ...['to-fixture.ts *-solo/x', 'to-fixture.ts *-solo/z', 'docker *-solo/x/server *', 'docker *-solo/z/server *'].map((f): [string[], string] => [['--solo', 'x', 'y', 'z'], f]),
  ])('%j の「%s」が失敗したら、最後まで撮ってから、終了コード 1', (args, fails) => {
    const r = runSh(args, fails)
    expect([r.status, r.plans], r.out).toEqual([1, runSh(args).plans])
  })
  it('EULA への同意が無ければ、何もせずに終了コード 2', () => {
    expect(runSh(['x'], '', sh)).toMatchObject({ status: 2, plans: [] })
    expect(existsSync(join(dir, 'repo', 'tools', 'gt-oracle', 'work'))).toBe(false)
  })
  it('--twice と --solo は一緒に使えず、知らない引数では撮らない', () => {
    for (const args of [['--twice', '--solo', 'x'], ['--solo', '--twice', 'x'], ['--sole', 'x'], ['--dir'], ['--dir', join(dir, 'empty')], ['--dir', join(dir, 'none')]]) expect(runSh(args), args.join(' ')).toMatchObject({ status: 1, plans: [] })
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
  it('to-fixture.ts は、予約の列を書いた fixture を出す。列が使えない結果は書かずに、終了コード 1', () => {
    const plan = buildPlan('26.3', [lamp])
    const good = fakeResult()
    const bad = { ...fakeResult(), counterStart: 339 }
    for (const [i, result] of [good, bad].entries()) {
      mkdirSync(join(runs[i], 'results'), { recursive: true })
      writeFileSync(join(runs[i], 'plan.json'), JSON.stringify(plan))
      writeFileSync(join(runs[i], 'results', 'lamp-off-delay.json'), JSON.stringify(result))
    }
    const [a, b] = runs.map(run => main('to-fixture.ts', '--run', run))
    expect(a.status, a.stderr).toBe(0)
    const fx = readJson<Fixture>(join(runs[0], 'fixtures', 'lamp-off-delay.json'))
    expect([fx.queue?.length, fx.orderTotal]).toEqual([4, 14])
    expect([b.status, b.stderr]).toEqual([1, expect.stringContaining('lamp-off-delay: 背後で予約順の番号を使う物がある')])
    expect(existsSync(join(runs[1], 'fixtures', 'lamp-off-delay.json'))).toBe(false)
    // 失敗した結果は、列の話より先に、失敗として出す
    writeFileSync(join(runs[1], 'results', 'lamp-off-delay.json'), JSON.stringify({ ...bad, error: 'boom' }))
    expect(main('to-fixture.ts', '--run', runs[1]).stderr).toMatch(/^lamp-off-delay: オラクルが失敗している: boom\n$/)
  })
  it('compare.ts --same は、予約の列の違いを最初の tick と鍵で出して、終了コード 1', () => {
    const late = fakeResult()
    for (const t of late.ticks) for (const e of t.queue!) e.priority = -1
    writeFileSync(join(runs[1], 'results', 'lamp-off-delay.json'), JSON.stringify(late))
    const r = main('compare.ts', '--same', runs[0], runs[1])
    expect([r.status, r.stdout]).toEqual([1, expect.stringContaining('| lamp-off-delay | 10 | 予約 4,1,0 の block redstone_lamp | 残り 4・優先度 0・番号 0 | 残り 4・優先度 -1・番号 0 |')])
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
    // t10 に信号が切れて消灯を予約し、t14 に走る (26.3 で撮った列。生の番号は 341 から)
    const queue: FixtureQueueEntry[] = t >= 10 && t <= 13 ? [{ pos: [4, 1, 0], block: 'minecraft:redstone_lamp', delay: 14 - t, priority: 0, order: 341 }] : []
    ticks.push({ tick: t, gameTime: 1000 + t, blocks, queue, levelTicks: queue.length, packedTicks: 0 })
  }
  return {
    name: def.name, oracle: 'gt-oracle', mc: '26.3', dataVersion: 5023,
    placedGameTime: 991, startGameTime: 999, counterStart: 340, counterEnd: 355, chunkWaitTicks: 0, chunkWaitMs: 0, wallMs: 1,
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
      ['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'queue', 'orderTotal', 'startGameTime', 'generated'])
    const { queue: _q, orderTotal: _t, ...rest } = fixture
    expect(fixtureText(rest as Fixture)).toBe(JSON.stringify(rest, null, 2) + '\n')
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
  it('予約の列と番号の合計を、いつも書く (列の無い結果は、空の列と取り違えずに断る)', () => {
    const { fixture } = resultToFixture(def, fakeResult(), meta)
    expect(fixture.queue).toEqual([10, 11, 12, 13].map(t => (
      { tick: t, entries: [{ pos: [4, 1, 0], block: 'redstone_lamp', delay: 14 - t, priority: 0, order: 0 }] })))
    expect(fixture.orderTotal).toBe(14)
    const without = (f: (r: OracleResult) => void) => { const r = fakeResult(); f(r); return () => resultToFixture(def, r, meta) }
    expect(without(r => { delete r.ticks[3].queue })).toThrow('tick 2 の予約の列が結果に無い')
    expect(without(r => { delete r.counterEnd })).toThrow('カウンターの読みが結果に無い')
    expect(without(r => { delete r.counterStart })).toThrow('カウンターの読みが結果に無い')
  })
})

// ─── 予約の列 ───────────────────────────────────────────────────────

const entry = (order: number, o: Partial<FixtureQueueEntry> = {}): FixtureQueueEntry => ({ pos: [4, 1, 0], block: 'redstone_lamp', delay: 4, priority: 0, order, ...o })
const fluid = (order: number, name: string, o: Partial<FixtureQueueEntry> = {}): FixtureQueueEntry => {
  const { block: _b, ...rest } = entry(order, o)
  return { ...rest, fluid: name }
}

describe('予約の列を写す', () => {
  const withQueues = (queues: Record<number, FixtureQueueEntry[]>): OracleResult => {
    const r = fakeResult()
    for (const t of r.ticks) { t.queue = queues[t.tick] ?? []; t.levelTicks = t.queue.length }
    return r
  }
  it('番号は、初めて空でなくなった列の最小の番号 (ブロックと流体を合わせる) を引いた物', () => {
    const r = withQueues({ 3: [entry(107), fluid(105, 'minecraft:water')], 4: [entry(107, { delay: 3 }), entry(109, { pos: [0, 1, 0] })] })
    expect(queueOf(r).map(t => [t.tick, t.entries.map(e => e.order)])).toEqual([[3, [2, 0]], [4, [2, 4]]])
  })
  it('0 件の tick と tick -1 は書かない', () => {
    expect(queueOf(withQueues({ [-1]: [entry(1)], 5: [entry(9)] }))).toEqual([{ tick: 5, entries: [entry(0)] }])
    expect(queueOf(withQueues({}))).toEqual([])
  })
  it('並びは発火の順 (残り遅延 → ブロックが先で流体が後 → 優先度 → 番号)。名前空間は外す', () => {
    const sorted = [
      entry(6, { pos: [0, 0, 0], delay: 1, block: 'comparator' }),
      entry(5, { pos: [1, 0, 0], delay: 2, priority: -3, block: 'repeater' }),
      entry(3, { pos: [2, 0, 0], delay: 2, priority: -1, block: 'repeater' }),
      entry(4, { pos: [3, 0, 0], delay: 2, priority: -1, block: 'repeater' }),
      fluid(0, 'water', { delay: 2, priority: -3 }),
      fluid(2, 'flowing_water', { delay: 2 }),
    ]
    const raw = [...sorted].reverse().map(e => ({ ...e, order: e.order + 50, ...(e.block ? { block: `minecraft:${e.block}` } : { fluid: `minecraft:${e.fluid}` }) }))
    expect(queueOf(withQueues({ 2: raw }))[0].entries).toEqual(sorted)
  })
  it('番号の合計は、2 回の読みの差から、1 回目の読みが使った 1 つを引いた物', () => {
    expect(orderTotalOf({ ...fakeResult(), counterStart: 10, counterEnd: 11 })).toBe(0)
    expect(orderTotalOf({ ...fakeResult(), counterStart: 10, counterEnd: 18 })).toBe(7)
  })
})

describe('予約の列の字', () => {
  const base = resultToFixture(buildPlan('26.3', [lamp]).fixtures[0], fakeResult(), { at: '2026-12-01T00:00:00.000Z', commit: 'x' }).fixture
  const lines = (fx: unknown) => fixtureText(fx as Fixture).split('\n')
  it('1 件 1 行で、キーの並びは決まっている。読むと元に戻り、ほかの字は整形のまま', () => {
    const queue: FixtureQueueTick[] = [{ tick: 2, entries: [entry(0, { pos: [-1, 2, -3] }), fluid(1, 'water')] }, { tick: 4, entries: [entry(2)] }]
    const shuffled = [{ entries: queue[0].entries.map(({ pos, ...e }) => ({ ...e, pos })), tick: 2 }, queue[1]]
    const text = lines({ ...base, queue: shuffled })
    const at = text.indexOf('  "queue": [')
    expect(text.slice(at, at + 9)).toEqual([
      '  "queue": [',
      '    {"tick": 2, "entries": [',
      '      {"pos": [-1, 2, -3], "block": "redstone_lamp", "delay": 4, "priority": 0, "order": 0},',
      '      {"pos": [4, 1, 0], "fluid": "water", "delay": 4, "priority": 0, "order": 1}',
      '    ]},',
      '    {"tick": 4, "entries": [',
      '      {"pos": [4, 1, 0], "block": "redstone_lamp", "delay": 4, "priority": 0, "order": 2}',
      '    ]}',
      '  ],',
    ])
    expect(JSON.parse(text.join('\n'))).toEqual({ ...base, queue })
    const { queue: _q, ...rest } = base
    expect([...text.slice(0, at), ...text.slice(at + 9)].join('\n')).toBe(JSON.stringify(rest, null, 2) + '\n')
  })
  it('空の列は [] と書く', () => {
    expect(lines({ ...base, queue: [], orderTotal: 0 })).toContain('  "queue": [],')
  })
  it('description に似た字があっても、列の所だけを替える', () => {
    const fx = { ...base, description: '\n  "queue": 0' }
    expect(JSON.parse(fixtureText(fx))).toEqual(fx)
  })
  it.each([
    [1], [null], [{}], ['x'], [[null]], [[1]], [[{}]], [[{ tick: 2 }]], [[{ tick: 2, entries: null }]], [[{ tick: 2, entries: [] }]], [[{ tick: '2', entries: [entry(0)] }]],
    [[{ tick: 2, entries: [entry(0)], note: 1 }]], [[{ tick: 2, entries: [null] }]], [[{ tick: 2, entries: [{}] }]], [[{ tick: 2, entries: [{ ...entry(0), fluid: 'water' }] }]],
    [[{ tick: 2, entries: [{ ...entry(0), pos: [0, 0] }] }]], [[{ tick: 2, entries: [{ ...entry(0), pos: 1 }] }]], [[{ tick: 2, entries: [{ ...entry(0), delay: '4' }] }]],
    [[{ tick: 2, entries: [{ ...entry(0), block: 1 }] }]], [[{ tick: 2, entries: [{ pos: [0, 0, 0], delay: 1, priority: 0, order: 0 }] }]],
  ])('形の崩れた列 %j は、例外にせず整形のまま返す', queue => {
    const fx = { ...base, queue } as unknown as Fixture
    expect(fixtureText(fx)).toBe(JSON.stringify(fx, null, 2) + '\n')
  })
})

describe('列の崩れ', () => {
  const messages = (issues: { tick: number; message: string }[]) => issues.map(i => `${i.tick}: ${i.message}`)
  it('値の上限 (残り遅延は 2^31 − 1、番号は 2^53 − 1) は崩れではない', () => {
    expect(columnIssues([{ tick: 2, entries: [entry(Number.MAX_SAFE_INTEGER, { delay: 2 ** 31 - 1 })] }])).toEqual([])
  })
  it('同じ位置でも、block と fluid・名前の違う物は別の予約', () => {
    expect(columnIssues([{ tick: 2, entries: [entry(0, { block: 'water' }), fluid(1, 'water')] }])).toEqual([])
    expect(columnIssues([{ tick: 2, entries: [fluid(0, 'water'), fluid(1, 'flowing_water')] }])).toEqual([])
    expect(messages(columnIssues([{ tick: 2, entries: [fluid(0, 'water'), fluid(1, 'water')] }]))).toEqual(['2: 4,1,0 の fluid water の予約が 2 つある'])
  })
  const chain = (...columns: FixtureQueueEntry[][]) => messages(chainIssues(columns.map((entries, tick) => ({ tick, entries })).filter(t => t.entries.length > 0), columns.length - 1))
  it('残り 1 が走って、同じ tick に積み直すのは崩れではない', () => {
    expect(chain([entry(0, { delay: 2 })], [entry(0, { delay: 1 })], [entry(3, { delay: 2 })], [entry(3, { delay: 1 })], [])).toEqual([])
  })
  it('最後の tick の残り 2 以上は、続きが無くてよい', () => {
    expect(chain([], [entry(0)])).toEqual([])
  })
  it.each<[string, FixtureQueueEntry[][], RegExp]>([
    ['残り 2 以上が消える', [[entry(0)], []], /^1: .*1 減って続いていない$/],
    ['残りが減らない', [[entry(0)], [entry(0)]], /^1: .*1 減って続いていない$/],
    ['優先度が変わる', [[entry(0)], [entry(0, { delay: 3, priority: -1 })]], /^1: .*1 減って続いていない$/],
    ['番号が変わる', [[entry(0)], [entry(1, { delay: 3 })]], /^1: .*1 減って続いていない$/],
    ['残り 1 が残る', [[entry(0, { delay: 1 })], [entry(0, { delay: 1 })]], /^1: .*走ったはずの tick に残っている$/],
    ['新しい予約の番号が小さい', [[entry(5)], [entry(5, { delay: 3 }), entry(4, { pos: [0, 0, 0] })]], /^1: 0,0,0 .*番号 4 が前に出た 5 より大きくない$/],
    ['新しい予約の番号が、前に消えた物と同じ', [[entry(5, { delay: 1 })], [], [entry(5, { pos: [0, 0, 0] })]], /^2: 0,0,0 .*番号 5 が前に出た 5 より大きくない$/],
  ])('%s', (_what, columns, message) => {
    expect(chain(...columns)).toEqual([expect.stringMatching(message)])
  })
})

describe('結果の予約の列が正解として使えるか (queueProblems)', () => {
  const def = buildPlan('26.3', [lamp]).fixtures[0]
  const problems = (f: (r: OracleResult, at: (t: number) => OracleResult['ticks'][number]) => void) => {
    const r = fakeResult()
    f(r, t => r.ticks[t + 1])
    return queueProblems(def, r)
  }
  const empty = (r: OracleResult) => { for (const t of r.ticks) { t.queue = []; t.levelTicks = 0 } }
  it('そのままなら何も出ない', () => {
    expect(problems(() => {})).toEqual([])
  })
  it('予約が 1 件も無い結果も使える (両端の差は 1)', () => {
    expect(problems(r => { empty(r); r.counterEnd = r.counterStart! + 1 })).toEqual([])
  })
  it.each<[string, RegExp, Parameters<typeof problems>[0]]>([
    ['queue の欄が無い', /^lamp-off-delay: tick 5 に queue の欄が無い$/, (_r, at) => { delete at(5).queue }],
    ['全体の件数の欄が無い', /^lamp-off-delay: tick -1 に levelTicks の欄が無い$/, (_r, at) => { delete at(-1).levelTicks }],
    ['展開していない件数の欄が無い', /^lamp-off-delay: tick 18 に packedTicks の欄が無い$/, (_r, at) => { delete at(18).packedTicks }],
    ['カウンターの 1 回目の読みが無い', /カウンターの読み counterStart が無い$/, r => { delete r.counterStart }],
    ['カウンターの 2 回目の読みが無い', /カウンターの読み counterEnd が無い$/, r => { delete r.counterEnd }],
    ['tick -1 に予約が残る', /tick -1 の列が空でない \(前の 1 本の残りか、settle が積んだ物\): 全体で 1 件・読んだ物 4,1,0 の fluid minecraft:lava \(残り 22\)$/,
      (_r, at) => { at(-1).queue = [fluid(341, 'minecraft:lava', { delay: 22 })]; at(-1).levelTicks = 1 }],
    ['tick -1 に予約が残るのに、全体の件数が 0', /tick -1 の列が空でない .*: 全体で 0 件・読んだ物 4,1,0 の block minecraft:redstone_lamp \(残り 3\)$/,
      (_r, at) => { at(-1).queue = [entry(341, { block: 'minecraft:redstone_lamp', delay: 3 })] }],
    ['読んでいない所に、tick -1 の予約が残る', /tick -1 の列が空でない .*: 全体で 2 件・読んだ物 なし$/, (_r, at) => { at(-1).levelTicks = 2 }],
    ['全体の件数が読んだ件数より多い', /ディメンション全体の予約の件数が、読んだ件数と違う \(最初は tick 3: 全体 1・読んだ 0\)$/, (_r, at) => { at(3).levelTicks = 1; at(4).levelTicks = 1 }],
    ['全体の件数が読んだ件数より少ない', /ディメンション全体の予約の件数が、読んだ件数と違う \(最初は tick 12: 全体 0・読んだ 1\)$/, (_r, at) => { at(12).levelTicks = 0 }],
    ['展開していない予約がある', /展開していない予約がある \(最初は tick 7: 2 件\)$/, (_r, at) => { at(7).packedTicks = 2 }],
    ['範囲の上限の外の予約', /範囲の外の予約がある \(最初は tick 10: 9,1,0 の block minecraft:redstone_lamp \(残り 4\)\)$/,
      (_r, at) => { for (const t of [10, 11, 12, 13]) at(t).queue![0].pos = [9, 1, 0] }],
    ['範囲の下限の外の予約', /範囲の外の予約がある \(最初は tick 10: 4,-1,0 /, (_r, at) => { for (const t of [10, 11, 12, 13]) at(t).queue![0].pos = [4, -1, 0] }],
    ...([0, 1, 2] as const).flatMap(axis => ([['下限', 'from', -1], ['上限', 'to', 1]] as const).map(([what, end, step]): [string, RegExp, Parameters<typeof problems>[0]] => {
      const pos: [number, number, number] = [...def.region.from]
      pos[axis] = def.region[end][axis] + step
      return [`${'xyz'[axis]} の${what}の 1 つ外の予約`, new RegExp(`範囲の外の予約がある \\(最初は tick 10: ${pos.join(',')} `), (_r, at) => { for (const t of [10, 11, 12, 13]) at(t).queue![0].pos = pos }]
    })),
    ['鍵が重なる', /予約の列が崩れている \(tick 13\): 4,1,0 の block redstone_lamp の予約が 2 つある$/,
      (_r, at) => { at(13).queue!.push({ ...at(13).queue![0], order: 342 }); at(13).levelTicks = 2 }],
    ['番号が重なる', /予約の列が崩れている \(tick 13\): 0,1,0 の block redstone_lamp の番号 0 が重なる$/,
      (_r, at) => { at(13).queue!.push({ ...at(13).queue![0], pos: [0, 1, 0] }); at(13).levelTicks = 2 }],
    ['残り遅延が 0', /予約の列が崩れている \(tick 13\): .*残り遅延が 0/, (_r, at) => { at(13).queue![0].delay = 0 }],
    ['残り遅延が 32 ビットを超える', /残り遅延が 2147483648/, (_r, at) => { at(13).queue![0].delay = 2 ** 31 }],
    ['優先度が 4', /優先度が 4/, (_r, at) => { at(13).queue![0].priority = 4 }],
    ['番号が基準より小さい', /番号が -1/, (_r, at) => { at(13).queue![0].order = 340 }],
    ['tick -1 が無い', /tick -1 の列が空でない .*: 全体で - 件・読んだ物 なし$/, r => { r.ticks.shift() }],
    ['優先度が整数でない', /優先度が 0\.5 \(-3〜3 のはず\)/, (_r, at) => { at(13).queue![0].priority = 0.5 }],
    ['番号が整数でない', /番号が 0\.5 \(0 以上の整数のはず\)/, (_r, at) => { at(13).queue![0].order = 341.5 }],
    ['番号が 2^53 以上', /番号が 90071992547\d+ \(0 以上の整数のはず\)/, (_r, at) => { at(13).queue![0].order = 2 ** 53 + 1000 }],
    ['種類の名前が読めない', /予約の列を写せない: .*Block\{minecraft:redstone_lamp\}/, (_r, at) => { at(13).queue![0].block = 'Block{minecraft:redstone_lamp}' }],
    ['最後の tick だけ続きが切れる', /予約の列が崩れている \(tick 18\): .*続いていない$/,
      (r, at) => { at(17).queue = [entry(350, { block: 'minecraft:redstone_lamp' })]; at(17).levelTicks = 1; r.counterEnd = 360 }],
    ['続き方が崩れる', /予約の列が崩れている \(tick 12\): .*続いていない \(ほか 1 件\)$/, (_r, at) => { at(12).queue = []; at(12).levelTicks = 0 }],
    ['最初の予約の前に番号を使った物がある', /背後で予約順の番号を使う物がある \(カウンターは 339 から 355・最初の予約の番号は 341\)$/, r => { r.counterStart = 339 }],
    ['最初の予約の番号が、1 回目の読みより小さい', /背後で予約順の番号を使う物がある \(カウンターは 341 から 355・最初の予約の番号は 341\)$/, r => { r.counterStart = 341 }],
    ['予約が無いのに番号が進んだ', /背後で予約順の番号を使う物がある \(カウンターは 340 から 355・最初の予約の番号は なし\)$/, r => { empty(r) }],
  ])('%s', (_what, message, f) => {
    const out = problems(f)
    expect(out.filter(m => message.test(m)), out.join('\n')).toHaveLength(1)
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
  it('予約の列は、番号の基準が違っても同じ。違えば、最初の tick と鍵だけを出す', () => {
    const shift = (r: OracleResult, n: number) => {
      r.counterStart! += n
      r.counterEnd! += n
      for (const t of r.ticks) for (const e of t.queue!) e.order += n
      return r
    }
    expect(diffRuns('x', fakeResult(), shift(fakeResult(), 100))).toEqual([])
    const late = fakeResult()
    for (const t of late.ticks) if (t.tick >= 11) for (const e of t.queue!) e.priority = -1
    expect(diffRuns('x', fakeResult(), late)).toEqual([
      { name: 'x', tick: 11, what: '予約 4,1,0 の block redstone_lamp', a: '残り 3・優先度 0・番号 0', b: '残り 3・優先度 -1・番号 0' },
    ])
    const gone = fakeResult()
    gone.ticks[14].queue = []
    expect(diffRuns('x', fakeResult(), gone)).toEqual([{ name: 'x', tick: 13, what: '予約 4,1,0 の block redstone_lamp', a: '残り 1・優先度 0・番号 0', b: 'なし' }])
  })
  it('番号の合計の違いと、列や読みの無い結果を出す', () => {
    expect(diffRuns('x', fakeResult(), { ...fakeResult(), counterEnd: 356 })).toEqual([{ name: 'x', tick: null, what: '番号の合計', a: '14', b: '15' }])
    const old = fakeResult()
    for (const t of old.ticks) delete t.queue
    delete old.counterEnd
    expect(diffRuns('x', fakeResult(), old).map(r => [r.what, r.a, r.b])).toEqual([['予約の列', 'あり', 'なし'], ['番号の合計', '14', 'なし']])
    expect(diffRuns('x', old, structuredClone(old))).toEqual([])
  })
  it('列の並びは比べない', () => {
    const [x, y] = [entry(0), entry(1, { pos: [0, 0, 0] })]
    expect(firstQueueDiff([{ tick: 1, entries: [x, y] }], [{ tick: 1, entries: [y, x] }])).toBeNull()
    expect(firstQueueDiff([], [{ tick: 1, entries: [x] }])).toMatchObject({ tick: 1, a: 'なし' })
    // 出すのは、最初の tick の、鍵の順で最初の物 (どちらの列にあっても)
    expect(firstQueueDiff([{ tick: 5, entries: [x] }], [{ tick: 2, entries: [x] }])).toMatchObject({ tick: 2 })
    expect(firstQueueDiff([{ tick: 1, entries: [x, y] }], [])).toMatchObject({ key: '0,0,0 の block redstone_lamp' })
    expect(firstQueueDiff([{ tick: 1, entries: [x] }], [{ tick: 1, entries: [{ ...x, order: 1 }] }])).toMatchObject({ a: '残り 4・優先度 0・番号 0', b: '残り 4・優先度 0・番号 1' })
  })
})
