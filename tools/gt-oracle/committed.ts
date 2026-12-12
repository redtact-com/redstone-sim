// ============================================================
// コミットした 26.3 の fixture (conformance/<版>/) の見張り (#449)。
//
// 実機は動かさず、コミットされたファイルだけを見る。規則は RULES に 1 つずつ名前を持ち、
// committed.test.ts が、見本に規則ごとの壊し方を当てて、その規則で落ちることを確かめる
// (置き場が空でも、見張りが働いていることが分かるように)。
//
// 仕分けの表 (conformance/<版>/README.md):
//   | fixture | 群 | 1.21.1 との差 | 判定 | 理由 | TS の sim |
// の 1 行が fixture 1 本。「1.21.1 との差」と「TS の sim」は、ここで毎回数え直して照らす。
// ============================================================

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { VERBATIM } from '../ip-hygiene-patterns.js'
import { buildExpect, fixtureBlocks, normalizeState } from '../mc-harness/runner/generate.js'
import { diffFixtureAgainstSim, type Fixture } from '../../packages/sim/test/fixture-runner.js'
import type { FixtureQueueEntry } from '../../packages/sim/src/fixture-driver.js'
import { baselineMismatch, diffAgainstBaseline, rawBoards, type DiffRow } from './compare.js'
import { COMMAND_ACTIONS, resolveDefinition, SUPPORTED_ACTIONS, unsupported, type Definition } from './gen-datapack.js'
import { engineInputs, localOnly, outOfSim } from './hand.js'
import { git } from './provenance.js'
import { byFiring, chainIssues, columnIssues, fixtureText, queueKey } from './to-fixture.js'

/** 見張りの規則。壊し方の試験は committed.test.ts にあり、ここに足したら試験も足す (足さないと落ちる) */
export const RULES = {
  text: 'ファイルの字が「整形した JSON + 改行 1 つ」と同じ (LF・キーの重なりなし)',
  size: '1 本 512 KB まで (redstone-engine の conformance と同じ上限)',
  name: 'ファイル名と name が同じ',
  keys: 'キーの顔ぶれ (skipUntil・skipReason・player ほかは持たない) と、最上位・generated・generated.oracle の並び',
  version: 'mcVersion・generated.mc・フォルダの名前が同じ',
  generated: 'generated の値 (carpet は none・commit は 40 桁の 16 進・at は ISO の日時)',
  uniform: '採取系の名前とデータの版が、フォルダの中でそろっている',
  startGameTime: 'startGameTime は 0 以上の整数',
  queue: '予約の列の値と並び (tick は昇順で 0〜ticks・鍵と番号が重ならない・発火の順・最初の列の最小の番号は 0) と、orderTotal との釣り合い',
  queueChain: '予約は、消えるまで同じ番号・同じ優先度で残り遅延が 1 ずつ減り、新しい予約の番号は前に出た全部より大きい',
  queueBoard: '予約の列が盤面と種類に合う (予約した種類がその位置にあった・点滅の 1 つ前の列に残り 1 の予約がある・初めの残り遅延と優先度が種類の値で、ダイオードの優先度は前のマスと点灯にも合う)',
  queueNames: 'queue を持つのは QUEUE_NAMES の名前だけで、その名前は必ず持つ',
  state: 'blockstate が書く形 (名前空間なし・キー昇順)',
  region: '座標が範囲の中で、blocks に重なりが無い',
  expect: 'expect の tick が昇順で 0〜ticks。変化は座標の順で、どれも本当に変わっている',
  rebuild: 'expect を盤面に広げて作り直しても、同じ expect になる',
  inputs: '入力は撮れる種類で、tick が 0〜ticks。定義も撮れる物で (レバーの setblock・trustAuthored ほかが無い)、手元だけの物 (any・survival ほか) でない',
  inputOrder: '同じ tick では、コマンド (setblock ほか) を use・place・break より先に書く',
  placed: 'その tick の最後の入力が place なら、その tick の盤面のそのマスが block と同じ',
  definition: '定義と、name・description・ticks・region・blocks が同じで、inputs は定義から写した形 (撮る側の欄と断られた place を除いた物) と同じ',
  verbatim: 'description に Java の字面が無い',
  tableFormat: '仕分けの表の形 (6 列・重なりなし・群が書いてある)',
  tableNames: '仕分けの表の 1 列目と、置いてあるファイルの顔ぶれが同じ',
  baseline: '1.21.1 の生成済みがあれば同じ回路 (ticks・region・blocks・inputs) で、「相手なし」は生成済みが無い時だけ',
  diff: '「1.21.1 との差」が、数え直した数と同じ (差があれば最初の tick と座標と、差の列の印も)',
  judge: '判定が差と合う。採取系 (26.3 の側) の物は、直して撮り直すまで置かない',
  reason: '理由の欄 (版差は docs/vanilla の節、採取系と不明は issue、相手なしは定義の出どころ)',
  sim: 'TS の sim に当てるのは「相手なし」の行だけで、結果が欄と同じ (違えば、違うマスの数・最初の tick と座標・違いの列の印も数え直す)。置く・壊すを持つ行は当てずに「対象外」と書き、定義と中身の要約を数え直す',
  tracked: '追跡しているのは決めた場所のファイルだけ (jar・class・ゲームのデータが無い)',
} as const

export type Rule = keyof typeof RULES

export interface Problem {
  rule: Rule
  /** ファイル名か、表の行 */
  at: string
  message: string
}

export const MAX_BYTES = 512 * 1024

/**
 * 予約の列 (queue と orderTotal) を持つ fixture の名前。置く道具も見張りも、この一覧だけを見る。
 * 名前を足す PR は「一覧を直して commit → 撮る → 置く」の順 (README「撮ってコミットする手順」)
 */
export const QUEUE_NAMES: readonly string[] = [
  // B1: 優先度の 8 本 (#456)
  'priority-face-to-face',
  'priority-off-vs-self-off',
  'priority-on-vs-button',
  'priority-on-vs-lamp',
  'priority-on-vs-self-off-lock',
  'priority-series-vs-self-off',
  'priority-side-lock',
  'repeater-locked-front-update',
  // B2: redstone-engine の conformance/fixtures にある 20 本 (A1 の 18 本と dust-cross-powering・redstone-block-static。#456)
  'attenuation-15-16',
  'dust-block-repeater',
  'dust-cross-powering',
  'dust-line-powering',
  'instant-wire',
  'lamp-off-delay',
  'lever-wire-lamp',
  'pulse-2gt-repeater-d2',
  'redstone-block-static',
  'repeater-chain-off',
  'repeater-delay-1',
  'repeater-delay-2',
  'repeater-delay-3',
  'repeater-delay-4',
  'repeater-lock-memory',
  'repeater-lock',
  'repeater-nc-own-tick',
  'repeater-pulse-train-101',
  'short-pulse-repeater',
  'stone-button',
  // B3: A1 の残りの 9 本 (コンパレーター・トーチ・ダストの混ざった物。#456)
  'comparator-compare',
  'comparator-nc-own-tick',
  'comparator-side-redstone-block',
  'comparator-side-reject',
  'comparator-side-retime',
  'comparator-subtract',
  'dust-weak-source-mix',
  'pulse-gen',
  'torch-chain-2',
  // B4: 手で組む 11 本 (置く・壊すを持つ物。#456)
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
]
const ROOT_KEYS = ['name', 'description', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'startGameTime', 'generated']
/** 1 組で持ってよい欄。expect の次に並べる */
const QUEUE_KEYS = ['queue', 'orderTotal']
const GENERATED_KEYS = ['at', 'mc', 'carpet', 'oracle']
const ORACLE_KEYS = ['name', 'commit', 'dataVersion']
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

// ─── 仕分けの表 ───────────────────────────────────────────────────

export const TABLE_HEADER = '| fixture | 群 | 1.21.1 との差 | 判定 | 理由 | TS の sim |'

export interface TableRow {
  /** 1 列目 (`<名前>.json`) */
  file: string
  group: string
  diff: string
  judge: string
  reason: string
  sim: string
}

export const JUDGES = ['同じ', '版差', '採取系 (1.21.1 の側)', '採取系 (26.3 の側)', '不明', '相手なし'] as const

export function parseTable(readme: string): { rows: TableRow[]; problems: Problem[] } {
  const problems: Problem[] = []
  const bad = (message: string) => problems.push({ rule: 'tableFormat', at: 'README.md', message })
  const lines = readme.split(/\r?\n/)
  const heads = lines.flatMap((l, i) => l.trim() === TABLE_HEADER ? [i] : [])
  if (heads.length !== 1) {
    bad(`仕分けの表の見出しが ${heads.length} 個ある (1 個のはず): ${TABLE_HEADER}`)
    return { rows: [], problems }
  }
  const rows: TableRow[] = []
  if (!/^\|(\s*:?-+:?\s*\|){6}$/.test((lines[heads[0] + 1] ?? '').trim())) bad('見出しの次の行が、6 列の区切りでない')
  for (const line of lines.slice(heads[0] + 2)) {
    if (!line.trim().startsWith('|')) break
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
    if (cells.length !== 6 || cells.some(c => c === '')) {
      bad(`6 列でないか、空の欄がある: ${line.trim()}`)
      continue
    }
    const [file, group, diff, judge, reason, sim] = cells
    if (rows.some(r => r.file === file)) bad(`同じ行が 2 つある: ${file}`)
    if (group === DRAFT_GROUP) bad(`群が下書きのまま: ${file}`)
    rows.push({ file, group, diff, judge, reason, sim })
  }
  return { rows, problems }
}

/** 違いの列の印。数と最初の所が同じまま中身だけが替わっても、表と合わなくなるように */
const markOf = (rows: readonly DiffRow[]): string =>
  createHash('sha256').update(JSON.stringify(rows.map(r => [r.tick, r.pos, r.expected, r.actual]))).digest('hex').slice(0, 8)

/** sim の例外 (座標が「-」) には印を付けない。付けると、表が例外の文の字に縛られる */
const countCell = (rows: readonly DiffRow[]): string =>
  `${rows.length} (最初は tick ${rows[0].tick} の ${rows[0].pos}${rows[0].pos === '-' ? '' : `・印 ${markOf(rows)}`})`

/** 「1.21.1 との差」の欄に書く字。差があれば、最初の tick と座標と、差の列の印も書く */
export function diffCell(rows: readonly DiffRow[]): string {
  return rows.length === 0 ? '0' : countCell(rows)
}

/**
 * 「TS の sim」の欄に書く字 (違う時は、この後に「: 理由」が続く)。1.21.1 の生成済みが無い物は、expect の値を見張る物が
 * TS の sim しか無い。「違う」とだけ書かせると、expect を空にしても通るので、違うマスの数・最初の tick と座標・違いの列の印も書く
 */
export function simCell(rows: readonly DiffRow[]): string {
  return rows.length === 0 ? '一致' : `違う ${countCell(rows)}`
}

/** 「比べる」欄だけにする。撮るたびに変わる欄 (日時・開始の gameTime) と、採取系を変えた時だけ変わる commit を除く */
export function comparable(fx: Fixture): Record<string, unknown> {
  const { startGameTime: _s, generated, ...rest } = fx
  const { at: _a, oracle, ...g } = generated ?? { at: '', mc: '', carpet: '' }
  const { commit: _c, ...o } = oracle ?? { commit: '' }
  return { ...rest, generated: { ...g, oracle: o } }
}

/**
 * 置く・壊すを持つ行の「TS の sim」の欄に書く字。sim に当てられないので、expect と定義の hand を見張る物が無い。
 * 代わりに、定義と「比べる」欄の要約を持ち、片方だけを書き換えたら表と合わなくなるようにする。
 * description は除く (入れると、--sync-text のたびに表が変わる)
 */
export function outOfSimCell(def: Definition, fx: Fixture): string {
  const { description: _d, ...shot } = def
  const { description: _f, ...placed } = comparable(fx)
  const digest = createHash('sha256').update(JSON.stringify([shot, placed])).digest('hex').slice(0, 12)
  return `対象外 (place・break) ${digest}`
}

/** 下書きの群の欄。人が書き直す */
const DRAFT_GROUP = '(群)'

/** 置く道具が出す行の下書き。群と理由は人が書く */
export function draftRow(name: string, fixture: Fixture, baseline: Fixture | null, def: Definition | null): string {
  const out = !baseline && def !== null && outOfSim(def.inputs)
  const diffs = baseline ? diffAgainstBaseline(baseline, fixture) : out ? [] : simDiffs(fixture)
  const cells = baseline
    ? [diffCell(diffs), diffs.length === 0 ? '同じ' : '(判定)', diffs.length === 0 ? '—' : '(理由)', '—']
    : ['—', '相手なし', '(定義の出どころ #番号)', out ? outOfSimCell(def, fixture) : simCell(diffs) + (diffs.length === 0 ? '' : ': (理由)')]
  return `| ${name}.json | ${DRAFT_GROUP} | ${cells.join(' | ')} |`
}

// ─── 読む ─────────────────────────────────────────────────────────

export interface CommittedContext {
  version: string
  /** 名前 (拡張子なし) → ファイルの字 */
  files: Map<string, string>
  /** README.md の字 */
  readme: string
  /** 置き場のフォルダの中身 (ファイル名) */
  entries: string[]
  /** git が追跡している tools/gt-oracle と conformance のファイル (リポ相対) */
  tracked: string[]
  definition: (name: string) => Definition | null
  /** 1.21.1 の生成済み */
  baseline: (name: string) => Fixture | null
  /** 予約の列を持つ名前 */
  queueNames: readonly string[]
}

export const conformanceDir = (root: string, version: string) => join(root, 'conformance', version)

export function readBaseline(root: string, name: string): Fixture | null {
  const path = join(root, 'packages', 'sim', 'test', 'fixtures', `${name}.json`)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) as Fixture : null
}

export function readDefinition(root: string, name: string): Definition | null {
  try { return resolveDefinition(name, root).def } catch { return null }
}

/** 追跡しているファイル。読めなければ例外にする (空と区別しないと、見張りが黙って通る) */
export function trackedFiles(root: string): string[] {
  return git(root, ['-c', 'core.quotepath=off', 'ls-files', 'tools/gt-oracle', 'conformance']).split('\n').filter(Boolean)
}

export function loadCommitted(root: string, version: string, queueNames: readonly string[] = QUEUE_NAMES): CommittedContext {
  const dir = conformanceDir(root, version)
  const entries = readdirSync(dir).filter(isVisible).sort()
  return {
    version,
    entries,
    files: new Map(entries.filter(f => f.endsWith('.json'))
      .map(f => [f.slice(0, -'.json'.length), readFileSync(join(dir, f), 'utf-8')])),
    readme: readFileSync(join(dir, 'README.md'), 'utf-8'),
    tracked: trackedFiles(root),
    definition: name => readDefinition(root, name),
    baseline: name => readBaseline(root, name),
    queueNames,
  }
}

/** 手元の隠しファイル (.DS_Store ほか) を除く。追跡していれば、規則 tracked が落とす */
export const isVisible = (file: string): boolean => !file.startsWith('.')

/** 置き場にある版 (conformance の下のフォルダ) */
export function committedVersions(root: string): string[] {
  const dir = join(root, 'conformance')
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && isVisible(e.name)).map(e => e.name).sort() : []
}

// ─── fixture 1 本 ──────────────────────────────────────────────────

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min
const isPos = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** fixture 1 本だけで決まる規則。形 (keys) が崩れていたら、そこで止まる */
export function checkFixture(
  name: string, text: string, ctx: Pick<CommittedContext, 'version' | 'definition'>,
): { problems: Problem[]; fixture: Fixture | null } {
  const problems: Problem[] = []
  const at = `${name}.json`
  const bad = (rule: Rule, message: string) => { problems.push({ rule, at, message }) }

  if (Buffer.byteLength(text) > MAX_BYTES) bad('size', `${Buffer.byteLength(text)} バイト`)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (e) {
    bad('text', `JSON として読めない: ${e instanceof Error ? e.message : String(e)}`)
    return { problems, fixture: null }
  }
  if (!isObject(parsed)) {
    bad('keys', '中身がオブジェクトでない')
    return { problems, fixture: null }
  }
  if (text !== fixtureText(parsed as unknown as Fixture)) bad('text', '整形した JSON + 改行 1 つと、字が違う (手で書かない。置く道具を使う)')

  const shape = shapeProblems(parsed)
  for (const m of shape) bad('keys', m)
  if (shape.length > 0) return { problems, fixture: null }
  const fx = parsed as unknown as Fixture & Required<Pick<Fixture, 'generated' | 'startGameTime'>>

  if (fx.name !== name || !NAME.test(name)) bad('name', `name が ${fx.name}`)
  if (fx.mcVersion !== ctx.version || fx.generated.mc !== ctx.version) {
    bad('version', `mcVersion ${fx.mcVersion}・generated.mc ${fx.generated.mc}・フォルダ ${ctx.version}`)
  }
  const g = fx.generated
  const oracle = g.oracle!
  if (g.carpet !== 'none') bad('generated', `carpet が ${g.carpet}`)
  if (oracle.name !== 'gt-oracle') bad('generated', `oracle.name が ${oracle.name}`)
  if (!/^[0-9a-f]{40}$/.test(oracle.commit)) bad('generated', `oracle.commit が 40 桁の 16 進でない: ${oracle.commit}`)
  if (!isInt(oracle.dataVersion, 1)) bad('generated', `oracle.dataVersion が ${oracle.dataVersion}`)
  if (Number.isNaN(Date.parse(g.at)) || new Date(g.at).toISOString() !== g.at) bad('generated', `at が ISO の日時でない: ${g.at}`)
  if (!isInt(fx.startGameTime, 0)) bad('startGameTime', `startGameTime が ${fx.startGameTime}`)

  // 文字列と座標
  const { from, to } = fx.region
  const inside = (p: readonly number[]) => p.every((v, i) => v >= from[i] && v <= to[i])
  const state = (s: string, where: string, air: boolean) => {
    let norm: string | null = null
    try { norm = normalizeState(s) } catch { /* 下で断る */ }
    if (norm !== s || (!air && s === 'air')) bad('state', `${where} の ${s}`)
  }
  if (from.some((v, i) => v > to[i])) bad('region', `region の from が to より大きい`)
  const seen = new Set<string>()
  for (const b of fx.blocks) {
    const p = b.pos.join(',')
    state(b.block, `blocks の ${p}`, false)
    if (!inside(b.pos)) bad('region', `blocks の ${p} が範囲の外`)
    if (seen.has(p)) bad('region', `blocks の ${p} が 2 つある`)
    seen.add(p)
  }
  for (const i of fx.inputs) if (!inside(i.pos)) bad('region', `inputs の ${i.pos.join(',')} が範囲の外`)
  for (const i of fx.inputs) if (i.action === 'place') state(i.block!, `tick ${i.tick} の place ${i.pos.join(',')}`, false)

  // expect
  let last = -1
  for (const e of fx.expect) {
    if (!isInt(e.tick, 0) || e.tick > fx.ticks || e.tick <= last) bad('expect', `tick ${e.tick} (前は ${last}・ticks は ${fx.ticks})`)
    last = e.tick
    const keys = e.changes.map(c => c.pos.join(','))
    if (keys.length === 0) bad('expect', `tick ${e.tick} に変化が無い`)
    if (!same(keys, [...new Set(keys)].sort())) bad('expect', `tick ${e.tick} の座標が、重なりなしの順に並んでいない`)
    for (const c of e.changes) {
      state(c.block, `tick ${e.tick} の ${c.pos.join(',')}`, true)
      if (!inside(c.pos)) bad('region', `tick ${e.tick} の ${c.pos.join(',')} が範囲の外`)
    }
  }
  if (!problems.some(p => p.rule === 'state' || p.rule === 'expect')) {
    const boards = rawBoards(fx)
    for (const e of fx.expect) {
      for (const c of e.changes) {
        const k = c.pos.join(',')
        if ((boards[e.tick].get(k) ?? 'air') === (boards[e.tick + 1].get(k) ?? 'air')) bad('expect', `tick ${e.tick} の ${k} は変わっていない`)
      }
    }
    const ticks = boards.slice(1).map((b, t) => ({ tick: t, blocks: Object.fromEntries(b) }))
    if (!same(buildExpect(fx.blocks, ticks, fx.ticks), fx.expect)) bad('rebuild', '盤面に広げて作り直すと、expect が変わる')
    // 盤面は入力の直後に撮る。最後の入力より前の place は、後の入力で変わりうるので見ない
    for (const [t, i] of new Map(fx.inputs.map(i => [i.tick, i]))) {
      const got = boards[t + 1]?.get(i.pos.join(',')) ?? 'air'
      if (i.action === 'place' && got !== i.block) bad('placed', `tick ${t} の ${i.pos.join(',')} の盤面は ${got}、place の block は ${i.block}`)
    }
  }

  // 予約の列
  if (fx.queue) {
    let before = -1
    for (const t of fx.queue) {
      if (!isInt(t.tick, 0) || t.tick > fx.ticks || t.tick <= before) bad('queue', `tick ${t.tick} (前は ${before}・ticks は ${fx.ticks})`)
      before = t.tick
      if (t.entries.length === 0) bad('queue', `tick ${t.tick} の列が空 (0 件の tick は書かない)`)
      if (!same(t.entries, [...t.entries].sort(byFiring))) bad('queue', `tick ${t.tick} の列が、発火の順に並んでいない`)
      for (const e of t.entries) {
        if (!inside(e.pos)) bad('region', `queue の tick ${t.tick} の ${e.pos.join(',')} が範囲の外`)
        if (!/^[a-z0-9_]+$/.test(e.block ?? e.fluid!)) bad('queue', `tick ${t.tick} の名前が、書く形 (名前空間・プロパティなし) でない: ${e.block ?? e.fluid}`)
      }
    }
    for (const i of columnIssues(fx.queue)) bad('queue', `tick ${i.tick}: ${i.message}`)
    const orders = fx.queue.flatMap(t => t.entries.map(e => e.order))
    const first = Math.min(...(fx.queue[0]?.entries ?? []).map(e => e.order), Infinity)
    if (fx.queue.length > 0 && first !== 0) bad('queue', `最初の列の最小の番号が ${first} (基準なので 0 のはず)`)
    const total = fx.orderTotal!
    const least = Math.max(-1, ...orders) + 1
    if (!isInt(total, 0) || (least === 0 ? total !== 0 : total < least)) bad('queue', `orderTotal が ${total} (${least === 0 ? '列が空なら 0' : `最大の番号 + 1 の ${least} 以上`} のはず)`)
    if (!problems.some(p => p.rule === 'queue')) {
      for (const i of chainIssues(fx.queue, fx.ticks)) bad('queueChain', `tick ${i.tick}: ${i.message}`)
      if (!problems.some(p => p.rule === 'state' || p.rule === 'expect')) for (const m of queueBoardIssues(fx)) bad('queueBoard', m)
    }
  }

  // 入力
  const commandAfterUse = new Set<number>()
  const used = new Set<number>()
  for (const i of fx.inputs) {
    if (!SUPPORTED_ACTIONS.has(i.action)) bad('inputs', `tick ${i.tick} の action ${i.action} は撮れない`)
    if (!isInt(i.tick, 0) || i.tick > fx.ticks) bad('inputs', `tick ${i.tick} の入力が ticks (${fx.ticks}) の外`)
    if (!COMMAND_ACTIONS.has(i.action)) used.add(i.tick)
    else if (used.has(i.tick)) commandAfterUse.add(i.tick)
  }
  for (const t of commandAfterUse) bad('inputOrder', `tick ${t} で、コマンドが use・place・break の後にある`)

  // 定義
  const def = ctx.definition(name)
  if (!def) {
    bad('definition', '定義が無い (tools/gt-oracle/definitions か tools/mc-harness/fixtures)')
  } else {
    for (const k of definitionMismatch(def, fx)) bad('definition', `${k} が定義と違う`)
    for (const u of [...unsupported(def), ...localOnly(def.inputs)]) bad('inputs', u)
  }
  for (const p of VERBATIM) if (p.re.test(fx.description ?? '')) bad('verbatim', p.name)
  // 読めない blockstate があれば盤面に広げられないので、表とは照らさない (もう落ちている)
  return { problems, fixture: problems.some(p => p.rule === 'state') ? null : fx }
}

/**
 * 種類ごとの、積む時の遅延 (docs/vanilla/02 §4.9 の表 A・B)。リピーターは状態の delay で決まるので別に見る。
 * ここに無い種類は見ない
 */
const SCHEDULE_DELAYS: Readonly<Record<string, readonly number[]>> = {
  comparator: [2], observer: [2], redstone_torch: [2, 160], redstone_wall_torch: [2, 160], redstone_lamp: [4],
  stone_button: [20], polished_blackstone_button: [20], dispenser: [4], dropper: [4], crafter: [4], detector_rail: [20], bubble_column: [5],
}

/**
 * 種類ごとの優先度 (docs/vanilla/02 §3.2)。優先度を名指しして積むのはダイオードだけで、ほかの全部のブロックと流体は 0、
 * 1〜3 は使われていない。リピーターの 0 は、置いた直後の 1 gt の予約だけなので (07 §4.13)、境目で見る残りはいつも 1。
 * コンパレーターの 0 は通常の 2 gt の予約でも出るので、残りを見ない
 */
const PRIORITIES: Readonly<Record<string, readonly number[]>> = { repeater: [-3, -2, -1, 0], comparator: [-1, 0] }

/** 予約が走らないと起きない状態の変化。プロパティの名前と、変わる前の値 (どちら向きでも予約が要るなら null) */
function scheduledChange(block: string): [property: string, from: string | null] | null {
  if (block === 'repeater' || block === 'comparator' || block === 'observer') return ['powered', null]
  if (block === 'redstone_torch' || block === 'redstone_wall_torch') return ['lit', null]
  // ランプの点灯とボタンの押下は、その場で起きる
  if (block === 'redstone_lamp') return ['lit', 'true']
  return block.endsWith('_button') ? ['powered', 'true'] : null
}

const blockName = (state: string): string => state.replace(/^minecraft:/, '').replace(/[[{].*$/, '')
const property = (state: string, key: string): string | undefined => new RegExp(`[[,]${key}=([^,\\]]+)`).exec(state)?.[1]

/** ダイオードの facing は入力の側。前のマス (facing の逆の隣) への向きと、x と z の差 */
const AHEAD: Readonly<Record<string, readonly [toward: string, dx: number, dz: number]>> = {
  north: ['south', 0, 1], south: ['north', 0, -1], west: ['east', 1, 0], east: ['west', -1, 0],
}

/**
 * 新しく積まれたダイオードの予約が持ちうる優先度 (docs/vanilla/07 §4.7・§4.8・§4.10)。前のマスに、自分の出力の向きと違う facing の
 * ダイオードがあれば、リピーターは -3、コンパレーターは -1。無ければ、リピーターは点いていれば -2 で消えていれば -1、コンパレーターは 0。
 * その tick に点いたリピーターは、自分の予約 tick で積む -2 もある。前のマスは tick の中で壊れうるので、2 つの境目のどちらの値でもよい。
 * 盤面から決まらなければ null (入力の触れたマス・種類か facing が替わったマス)
 */
function diodePriorities(e: FixtureQueueEntry, before: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>, touched: ReadonlySet<string>): number[] | null {
  const pos = e.pos.join(',')
  const [old, state] = [before.get(pos) ?? 'air', now.get(pos) ?? 'air']
  const facing = property(state, 'facing')
  if ((e.block !== 'repeater' && e.block !== 'comparator') || blockName(state) !== e.block || property(old, 'facing') !== facing || !AHEAD[facing ?? '']) return null
  const [toward, dx, dz] = AHEAD[facing!]
  const front = [e.pos[0] + dx, e.pos[1], e.pos[2] + dz].join(',')
  if (touched.has(pos) || touched.has(front)) return null
  const on = property(state, 'powered') === 'true'
  const out = [before, now].map(board => {
    const f = board.get(front) ?? 'air'
    const first = (blockName(f) === 'repeater' || blockName(f) === 'comparator') && property(f, 'facing') !== toward
    if (e.block === 'comparator') return first ? -1 : 0
    return first ? -3 : on ? -2 : -1
  })
  if (e.block === 'repeater' && on && property(old, 'powered') === 'false') out.push(-2)
  return [...new Set(out)]
}

/** 予約の列を盤面と照らす。盤面は expect を積んだ物で、入力の触れたマスは (b)・(c) と、(d) の盤面で決まる値では見ない */
function queueBoardIssues(fx: Fixture): string[] {
  const out: string[] = []
  const boards = rawBoards(fx)
  const columns = new Map(fx.queue!.map(t => [t.tick, t.entries]))
  const been = new Map<string, Set<string>>()
  const see = (pos: string, state: string) => { been.set(pos, (been.get(pos) ?? new Set()).add(blockName(state))) }
  for (const [pos, state] of boards[0]) see(pos, state)
  for (let t = 0; t <= fx.ticks; t++) {
    const [before, now] = [boards[t], boards[t + 1]]
    const inputs = fx.inputs.filter(i => i.tick === t)
    const touched = new Set(inputs.map(i => i.pos.join(',')))
    for (const i of inputs) if (i.block) see(i.pos.join(','), i.block)
    for (const [pos, state] of now) see(pos, state)
    const column = columns.get(t) ?? []
    const last = columns.get(t - 1) ?? []

    // (a) 予約した種類が、その tick までに、その位置にあった (同じ tick に置いて壊した物は、入力にだけ出る)
    // tick の中だけに居た素子 (0 tick のピストンが下ろして運び去った物・水へ落ちて固まった物・焼き切れの空気) は落ちる。それを一覧に足す段で直す
    for (const e of column) {
      if (e.block !== undefined && !been.get(e.pos.join(','))?.has(e.block)) out.push(`tick ${t}: ${queueKey(e)} の予約があるのに、そこに ${e.block} があったことが無い`)
    }
    // (b) 予約が走らないと起きない変化の 1 つ前の列に、残り 1 の予約がある
    for (const [pos, state] of now) {
      const old = before.get(pos)
      const change = old !== undefined && blockName(old) === blockName(state) && !touched.has(pos) ? scheduledChange(blockName(state)) : null
      if (!change) continue
      const [from, to] = [property(old!, change[0]), property(state, change[0])]
      if (from === to || (change[1] !== null && from !== change[1])) continue
      const due = (e: FixtureQueueEntry) => e.block === blockName(state) && e.pos.join(',') === pos && e.delay === 1
      if (!last.some(due)) out.push(`tick ${t}: ${pos} の ${blockName(state)} の ${change[0]} が ${from} から ${to} に変わったのに、1 つ前の列に残り 1 の予約が無い`)
    }
    // (c) 初めて現れた時の残り遅延が、その種類の遅延と同じ
    for (const e of column) {
      const pos = e.pos.join(',')
      if (e.block === undefined || touched.has(pos) || last.some(x => x.order === e.order)) continue
      const state = [now.get(pos), before.get(pos)].find(s => s !== undefined && blockName(s) === e.block)
      const delays = e.block === 'repeater'
        ? (state ? [2 * Number(property(state, 'delay'))] : undefined)
        : SCHEDULE_DELAYS[e.block] ?? (e.block.endsWith('_button') ? [30] : undefined)
      if (delays && !delays.includes(e.delay)) out.push(`tick ${t}: ${queueKey(e)} が残り ${e.delay} で現れた (${delays.join(' か ')} のはず)`)
    }
    // (d) 優先度が、その種類の値。新しく積まれたダイオードは、盤面から決まる値
    for (const e of column) {
      const priorities = PRIORITIES[e.block ?? ''] ?? [0]
      const board = last.some(x => x.order === e.order) ? null : diodePriorities(e, before, now, touched)
      if (!priorities.includes(e.priority)) out.push(`tick ${t}: ${queueKey(e)} の優先度が ${e.priority} (${priorities.join(' か ')} のはず)`)
      else if (e.block === 'repeater' && e.priority === 0 && e.delay !== 1) out.push(`tick ${t}: ${queueKey(e)} が優先度 0 で残り ${e.delay} (リピーターの 0 は残り 1 の時だけ)`)
      else if (board && !board.includes(e.priority)) out.push(`tick ${t}: ${queueKey(e)} の優先度が ${e.priority} (盤面からは ${board.join(' か ')} のはず)`)
    }
  }
  return out
}

/** queue を持つ名前の一覧と、ファイルの照らし */
function queueNameProblems(ctx: CommittedContext): Problem[] {
  const out: Problem[] = []
  const bad = (at: string, message: string) => { out.push({ rule: 'queueNames', at, message }) }
  const dup = ctx.queueNames.find((n, i) => ctx.queueNames.indexOf(n) !== i)
  if (dup !== undefined) bad(`${dup}.json`, '一覧 (QUEUE_NAMES) に名前が 2 つある')
  for (const name of new Set(ctx.queueNames)) if (!ctx.files.has(name)) bad(`${name}.json`, '一覧 (QUEUE_NAMES) にあるが、ファイルが無い')
  for (const [name, text] of ctx.files) {
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { continue }
    const has = isObject(parsed) && QUEUE_KEYS.some(k => k in parsed)
    if (has && !ctx.queueNames.includes(name)) bad(`${name}.json`, '一覧 (QUEUE_NAMES) に無いのに、予約の列を持っている')
    if (!has && ctx.queueNames.includes(name)) bad(`${name}.json`, '一覧 (QUEUE_NAMES) にあるのに、予約の列が無い')
  }
  return out
}

/** 定義と違う欄の名前 */
export function definitionMismatch(def: Definition, fx: Fixture): string[] {
  const out: string[] = []
  for (const k of ['name', 'description', 'ticks', 'region'] as const) if (!same(def[k], fx[k])) out.push(k)
  if (!same(engineInputs(def.inputs), fx.inputs)) out.push('inputs')
  if (!same(fixtureBlocks(def.blocks), fx.blocks)) out.push('blocks')
  return out
}

/** キーの顔ぶれと並び、値の型。ここを通れば、残りの規則は中身を読める */
function shapeProblems(root: Json): string[] {
  const out: string[] = []
  const keys = (v: unknown, want: readonly string[], where: string, optional: readonly string[] = []): v is Json => {
    if (!isObject(v)) { out.push(`${where} がオブジェクトでない`); return false }
    const got = Object.keys(v)
    const expected = [...want, ...optional.filter(k => k in v)]
    if (!same([...got].sort(), [...expected].sort())) { out.push(`${where} のキーが ${got.join(',')} (${expected.join(',')} のはず)`); return false }
    return true
  }
  const ordered = (v: Json, want: readonly string[], where: string): void => {
    if (!same(Object.keys(v), want)) out.push(`${where} のキーの並びが ${Object.keys(v).join(',')} (${want.join(',')} のはず)`)
  }
  const withQueue = QUEUE_KEYS.some(k => k in root)
  const rootKeys = withQueue ? ROOT_KEYS.flatMap(k => (k === 'expect' ? [k, ...QUEUE_KEYS] : [k])) : ROOT_KEYS
  if (!same(Object.keys(root), rootKeys)) {
    out.push(`キーが ${Object.keys(root).join(',')} (${rootKeys.join(',')} のはず)`)
    return out
  }
  for (const k of ['name', 'description', 'mcVersion']) if (typeof root[k] !== 'string' || root[k] === '') out.push(`${k} が空でない文字列でない`)
  if (!isInt(root.ticks, 0)) out.push('ticks が 0 以上の整数でない')
  if (keys(root.region, ['from', 'to'], 'region')) {
    if (!isPos(root.region.from) || !isPos(root.region.to)) out.push('region の from と to が座標でない')
  }
  const list = (v: unknown, where: string): unknown[] => {
    if (Array.isArray(v)) return v
    out.push(`${where} が配列でない`)
    return []
  }
  for (const b of list(root.blocks, 'blocks')) {
    if (keys(b, ['pos', 'block'], 'blocks の項目', ['items']) && (!isPos(b.pos) || typeof b.block !== 'string')) out.push('blocks の項目の型が違う')
  }
  for (const i of list(root.inputs, 'inputs')) {
    if (!isObject(i)) { out.push('inputs の項目がオブジェクトでない'); continue }
    const more = i.action === 'setblock' || i.action === 'place' ? ['block'] : i.action === 'item' ? ['item', 'count', 'slot'] : []
    if (keys(i, ['tick', 'pos', 'action', ...more], 'inputs の項目') && (!isPos(i.pos) || typeof i.tick !== 'number' || typeof i.action !== 'string')) {
      out.push('inputs の項目の型が違う')
    }
    if (i.action === 'place' && typeof i.block !== 'string') out.push('place の block が文字列でない')
  }
  for (const e of list(root.expect, 'expect')) {
    if (!keys(e, ['tick', 'changes'], 'expect の項目')) continue
    if (typeof e.tick !== 'number') out.push('expect の tick が数でない')
    for (const c of list(e.changes, 'changes')) {
      if (keys(c, ['pos', 'block'], 'changes の項目') && (!isPos(c.pos) || typeof c.block !== 'string')) out.push('changes の項目の型が違う')
    }
  }
  for (const t of withQueue ? list(root.queue, 'queue') : []) {
    if (!keys(t, ['tick', 'entries'], 'queue の項目')) continue
    if (typeof t.tick !== 'number') out.push('queue の tick が数でない')
    for (const e of list(t.entries, 'entries')) {
      if (!isObject(e)) { out.push('entries の項目がオブジェクトでない'); continue }
      const kind = 'fluid' in e && !('block' in e) ? 'fluid' : 'block'
      if (keys(e, ['pos', kind, 'delay', 'priority', 'order'], 'entries の項目')
        && (!isPos(e.pos) || typeof e[kind] !== 'string' || [e.delay, e.priority, e.order].some(n => typeof n !== 'number'))) {
        out.push('entries の項目の型が違う')
      }
    }
  }
  if (withQueue && typeof root.orderTotal !== 'number') out.push('orderTotal が数でない')
  if (keys(root.generated, GENERATED_KEYS, 'generated')) {
    const g = root.generated
    ordered(g, GENERATED_KEYS, 'generated')
    if (['at', 'mc', 'carpet'].some(k => typeof g[k] !== 'string')) out.push('generated の at・mc・carpet が文字列でない')
    if (keys(g.oracle, ORACLE_KEYS, 'generated.oracle')) {
      ordered(g.oracle, ORACLE_KEYS, 'generated.oracle')
      if (typeof g.oracle.name !== 'string' || typeof g.oracle.commit !== 'string') out.push('generated.oracle の name・commit が文字列でない')
    }
  }
  return out
}

// ─── 置き場の全体 ───────────────────────────────────────────────────

export function checkCommitted(ctx: CommittedContext): Problem[] {
  const problems: Problem[] = []
  const fixtures = new Map<string, Fixture>()
  for (const [name, text] of ctx.files) {
    const r = checkFixture(name, text, ctx)
    problems.push(...r.problems)
    if (r.fixture) fixtures.set(name, r.fixture)
  }

  // 採取系の名前とデータの版がそろっている (commit は、採取系を変えた前後で違ってよい)
  const oracles = new Map<string, string>()
  for (const [name, fx] of fixtures) {
    const { name: n, dataVersion } = fx.generated!.oracle!
    const key = `${n}・${dataVersion}`
    if (!oracles.has(key)) oracles.set(key, name)
  }
  if (oracles.size > 1) {
    problems.push({ rule: 'uniform', at: ctx.version, message: [...oracles].map(([k, n]) => `${k} (${n}.json)`).join(' / ') })
  }

  // 表と顔ぶれ
  const table = parseTable(ctx.readme)
  problems.push(...table.problems)
  const rowFiles = new Set(table.rows.map(r => r.file))
  for (const r of table.rows) {
    const name = r.file.replace(/\.json$/, '')
    if (r.file !== `${name}.json` || !ctx.files.has(name)) problems.push({ rule: 'tableNames', at: r.file, message: '表にあるが、ファイルが無い (1 列目は <名前>.json)' })
  }
  for (const name of ctx.files.keys()) {
    if (!rowFiles.has(`${name}.json`)) problems.push({ rule: 'tableNames', at: `${name}.json`, message: 'ファイルがあるが、表に無い' })
  }
  for (const e of ctx.entries) {
    if (e !== 'README.md' && !e.endsWith('.json')) problems.push({ rule: 'tableNames', at: e, message: '置き場に置くのは README.md と <名前>.json だけ' })
  }

  for (const row of table.rows) {
    const fx = fixtures.get(row.file.replace(/\.json$/, ''))
    if (fx) problems.push(...checkRow(row, fx, ctx.baseline(fx.name), ctx.definition(fx.name)))
  }
  problems.push(...queueNameProblems(ctx))
  problems.push(...checkTracked(ctx.tracked, ctx.version, rowFiles))
  return problems
}

/** TS の sim と違うマス (tick・座標の順)。sim が持たないブロックは例外になるので、それも 1 つの差として返す */
function simDiffs(fx: Fixture): DiffRow[] {
  try { return diffFixtureAgainstSim(fx).flatMap(t => t.diffs.map(d => ({ tick: t.tick, ...d }))) } catch (e) {
    return [{ tick: -1, pos: '-', expected: '-', actual: e instanceof Error ? e.message : String(e) }]
  }
}

const ISSUE = /#\d+/
const MEMO = /docs\/vanilla\/|\bV\d{2} (§|付録)/

/** 表の 1 行を、fixture と 1.21.1 の生成済みから数え直して照らす */
export function checkRow(row: TableRow, fx: Fixture, baseline: Fixture | null, def: Definition | null): Problem[] {
  const problems: Problem[] = []
  const bad = (rule: Rule, message: string) => { problems.push({ rule, at: row.file, message }) }
  const reason = (ok: boolean, what: string) => { if (!ok) bad('reason', `${row.judge} の理由には ${what} を書く: ${row.reason}`) }

  if (!(JUDGES as readonly string[]).includes(row.judge)) bad('judge', `知らない判定: ${row.judge}`)
  if (row.judge === '採取系 (26.3 の側)') bad('judge', '26.3 の側の採取系の誤りは、直して撮り直すまで置かない')

  if (!baseline) {
    if (row.judge !== '相手なし') bad('baseline', `1.21.1 の生成済みが無いのに、判定が ${row.judge}`)
    if (row.diff !== '—') bad('diff', `1.21.1 の生成済みが無いのに、差が ${row.diff}`)
    reason(ISSUE.test(row.reason), '定義の出どころの issue (#番号)')
    if (def && outOfSim(def.inputs)) {
      const cell = outOfSimCell(def, fx)
      if (row.sim !== cell) bad('sim', `表は ${row.sim}、数え直すと ${cell}`)
      return problems
    }
    const diffs = simDiffs(fx)
    const want = simCell(diffs)
    const [, got, why] = /^(違う \d+ \(最初は [^()]*\)): (.+)$/.exec(row.sim) ?? ['', row.sim, '']
    if (got !== '一致' && why === '') bad('sim', `「一致」か「違う 数 (最初は tick T の 座標・印 8 桁): 理由」と書く: ${row.sim}`)
    else if (got !== want) bad('sim', `表は ${got}、数え直すと ${want}${diffs.length > 0 ? ` (実機 ${diffs[0].expected}・sim ${diffs[0].actual})` : ''}`)
    if (why !== '' && !ISSUE.test(why) && !MEMO.test(why)) bad('sim', `違う理由には issue か docs/vanilla の節を書く: ${row.sim}`)
    return problems
  }

  if (row.judge === '相手なし') bad('baseline', '1.21.1 の生成済みがあるのに、判定が 相手なし')
  for (const m of baselineMismatch(baseline, fx)) bad('baseline', m)
  const diffs = diffAgainstBaseline(baseline, fx)
  if (row.diff !== diffCell(diffs)) bad('diff', `表は ${row.diff}、数え直すと ${diffCell(diffs)}`)
  if ((row.judge === '同じ') !== (diffs.length === 0)) bad('judge', `差が ${diffs.length} なのに、判定が ${row.judge}`)
  if (row.judge === '同じ') reason(row.reason === '—', '何も書かない (—)')
  if (row.judge === '版差') reason(MEMO.test(row.reason), 'docs/vanilla の節 (V04 §6.3 など)')
  if (row.judge === '採取系 (1.21.1 の側)' || row.judge === '不明') reason(ISSUE.test(row.reason), 'issue (#番号)')
  if (row.sim !== '—') bad('sim', `TS の sim に当てるのは「相手なし」の行だけ (— と書く): ${row.sim}`)
  return problems
}

/** 追跡してよい場所。拡張子だけで許すと、ゲームのデータ (json) やデコンパイルしたソース (java) が通る */
const TRACKED_OK = [
  /^tools\/gt-oracle\/[^/]+\.ts$/,
  /^tools\/gt-oracle\/(run\.sh|README\.md)$/,
  /^tools\/gt-oracle\/java\/gtoracle\/[^/]+\.java$/,
  /^tools\/gt-oracle\/definitions\/[^/]+\.json$/,
  /^conformance\/\d+\.\d+(\.\d+)?\/README\.md$/,
]

export function checkTracked(tracked: readonly string[], version: string, rowFiles: ReadonlySet<string>): Problem[] {
  return tracked
    // ほかの版の fixture は、その版の置き場を見る時に照らす
    .filter(f => !(f.startsWith('conformance/') && /^conformance\/\d+\.\d+(\.\d+)?\/[^/]+\.json$/.test(f) && !f.startsWith(`conformance/${version}/`)))
    .filter(f => !TRACKED_OK.some(re => re.test(f)))
    .filter(f => !(f.startsWith(`conformance/${version}/`) && rowFiles.has(f.slice(`conformance/${version}/`.length))))
    .map(f => ({ rule: 'tracked' as const, at: f, message: '決めた場所の外のファイルを追跡している' }))
}
