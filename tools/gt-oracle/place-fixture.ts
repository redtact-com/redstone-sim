// ============================================================
// 撮った結果を conformance/<版>/ に置く (#449)。
//
// 使い方:
//   npx tsx tools/gt-oracle/place-fixture.ts --run <作業フォルダ a> --same <作業フォルダ b> [--solo <フォルダ>] [--check | --replace]
//     … run.sh --twice で撮った 2 回 (2 回目は逆順) を確かめて、新しい名前の fixture を書く
//       --solo    … run.sh --solo が作ったフォルダ (下に名前ごとの作業フォルダがある)。予約の列を書く名前の分が要る
//       --check   … 何も書かず、置いてある物と同じかだけを見る (撮り直しの確かめ)。違えば差を出して終了コード 1
//       --replace … 置いてある物と違う時に上書きする。これが無ければ、違う物が 1 本でもあれば何も書かずに止まる
//   npx tsx tools/gt-oracle/place-fixture.ts --sync-text [--version 26.3]
//     … 撮らずに、置いてある fixture の description だけを定義に合わせる。EULA も Docker も要らない。
//       ほかの欄 (blocks・inputs など) が定義と違えば、撮り直しが要るので止まる
//
// 決まり:
//   - fixtures/ (to-fixture.ts が手元で見るために書いた物) は使わない。結果 (results/) と計画 (plan.json) から作り直す。
//     前に写した物が残っていても、それを置くことは無い
//   - 確かめが 1 つでも通らなければ、何も書かない
//   - 予約の列 (queue と orderTotal) は、一覧 (committed.ts の QUEUE_NAMES) の名前だけが持つ。ほかの名前の列は捨てる。
//     置いてある物に足す時は、ほかの「比べる」欄が全部同じことを求める
//   - 予約の列を書く時 (新しく置く・足す・上書きする) は、2 回・逆順・1 本だけの 3 つが同じことを求める
//   - 撮り直しても「比べる」欄が同じなら、ファイルを書き換えない。generated.at・startGameTime・generated.oracle.commit だけの
//     違いで blob が変わると、写した側 (redstone-engine) と突き合わせられなくなる
// ============================================================

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Fixture } from '../../packages/sim/test/fixture-runner.js'
import { diffAgainstBaseline, diffRawBoards, diffRuns, rawBoard, rawBoards, type DiffRow } from './compare.js'
import { checkFixture, conformanceDir, definitionMismatch, draftRow, isVisible, QUEUE_NAMES, readBaseline, readDefinition, trackedFiles } from './committed.js'
import { buildPlan, resolveDefinition, unsupported, type Plan, type PlanFixture } from './gen-datapack.js'
import { decideProvenance, readProvenance, repoRoot, type RunProvenance } from './provenance.js'
import {
  firstQueueDiff, fixtureText, queueProblems, readRun, resultToFixture, type OracleFixture, type OracleResult, type OracleRunSummary,
} from './to-fixture.js'

/**
 * use の結果が Success でないのが正しい物 (実機の答え)。ここに名指しした物のほかは、Success でなければ止まる。
 * 値は、その fixture の use の結果を入力の順に並べた物
 */
export const USE_RESULTS: Readonly<Record<string, readonly string[]>> = {
  // 素手で鉄のドアと鉄のトラップドアを使う所が Pass。何も起きないのが正しい
  'door-desync': ['Success', 'Pass'],
  'trapdoor-desync': ['Success', 'Pass', 'Success', 'Success'],
}

/**
 * 前の 1 本の最後の tick から、次の 1 本を置くまでの gameTime の間。トーチの消灯の記録 (60 を超えるまで残る。
 * docs/vanilla/08 §4.1.5) が、同じ座標のトーチへ持ち越されないように、Driver.java の GAP_TICKS が空ける
 */
export const GAP_TICKS = 61

export interface PlaceOptions {
  root: string
  runDir: string
  sameDir: string
  soloDir?: string
  /** 予約の列を持つ名前。試験では本物の一覧でなく、ここへ渡す */
  queueNames: readonly string[]
  check: boolean
  replace: boolean
}

export interface PlaceResult {
  code: number
  /** 画面に出す行 */
  lines: string[]
  /** 書いたファイルの名前 (拡張子なし) */
  written: string[]
}

interface Run {
  dir: string
  plan: Plan
  summary: OracleRunSummary | null
  results: Map<string, OracleResult>
  provenance: RunProvenance
}

const loadRun = (dir: string): Run => ({ dir, ...readRun(dir), provenance: readProvenance(dir) })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** 2 回が別の起動で、どちらも置ける採取系で撮ってあるか */
function runProblems(root: string, a: Run, b: Run): string[] {
  const out: string[] = []
  if (realpathSync(a.dir) === realpathSync(b.dir)) out.push('--run と --same が同じフォルダ')
  if (a.provenance.runId === b.provenance.runId) out.push('2 つの run が同じ起動 (runId が同じ)')
  if (a.summary && b.summary && same(a.summary, b.summary)) out.push('2 つの run の _run.json が、所要時間まで同じ (同じ起動の写し)')
  for (const k of ['commit', 'captureHash', 'image', 'mc'] as const) {
    if (a.provenance[k] !== b.provenance[k]) out.push(`2 つの run の ${k} が違う`)
  }
  for (const r of [a, b]) {
    const label = basename(r.dir)
    for (const p of r.provenance.problems) out.push(`${label}: 撮った時に ${p}`)
    if (r.plan.mc !== r.provenance.mc) out.push(`${label}: 計画の版 ${r.plan.mc} が、撮った版 ${r.provenance.mc} と違う`)
  }
  // 今の採取系と同じか。撮った後に採取系を直していたら、撮り直す
  const now = decideProvenance(root, { mc: a.provenance.mc, image: a.provenance.image, defaultImage: a.provenance.image })
  for (const p of now.problems) out.push(`今の作業ツリー: ${p}`)
  if (now.captureHash !== a.provenance.captureHash) out.push('撮った後に採取系の中身が変わっている (撮り直す)')
  if (now.commit !== a.provenance.commit) out.push(`採取系の commit が、撮った時 ${a.provenance.commit} と今 ${now.commit} で違う (撮り直す)`)
  // 計画
  const byName = (p: Plan) => [...p.fixtures].sort((x, y) => (x.name < y.name ? -1 : 1))
  if (!same(byName(a.plan), byName(b.plan))) out.push('2 つの run の計画 (定義) が違う')
  const names = a.plan.fixtures.map(f => f.name)
  // 同じ順の 2 回では、前の 1 本からの持ち越しに気づけない
  if (!same(b.plan.fixtures.map(f => f.name), [...names].reverse())) out.push('2 回目の計画の並びが、1 回目のちょうど逆でない (run.sh --twice で撮る)')
  if (names.length === 0) out.push('計画に 1 本も無い')
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup) out.push(`計画に同じ名前が 2 つある: ${dup}`)
  for (const f of a.plan.fixtures) {
    try {
      const resolved = resolveDefinition(f.name, root)
      if (!same(buildPlan(a.plan.mc, [resolved]).fixtures[0], f)) out.push(`${f.name}: 撮った時の定義が、今の定義と違う (撮り直す)`)
      for (const u of unsupported(resolved.def)) out.push(`${f.name}: ${u}`)
    } catch (e) {
      out.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return out
}

/** 前の 1 本との間が、どこも GAP_TICKS 以上あいているか */
export function gapProblems(run: Pick<Run, 'plan' | 'results'>): string[] {
  const out: string[] = []
  run.plan.fixtures.forEach((def, i) => {
    const prev = run.plan.fixtures[i - 1]
    const [before, result] = [prev && run.results.get(prev.name), run.results.get(def.name)]
    if (!before || !result) return
    const gap = result.placedGameTime - (before.startGameTime + prev.ticks)
    if (!(gap >= GAP_TICKS)) out.push(`${def.name}: 前の ${prev.name} の最後の tick から置くまでが ${gap} gt (${GAP_TICKS} 以上のはず)`)
  })
  return out
}

/** 1 本だけで撮った run が、まとめて撮った a と同じ採取系・同じ定義で、別の起動で、同じ結果か。others は ほかの run の runId */
function soloProblems(solo: Run, a: Run, others: ReadonlySet<string>): string[] {
  const label = `1 本だけの ${basename(solo.dir)}`
  const out: string[] = []
  const bad = (m: string) => { out.push(`${label}: ${m}`) }
  if (solo.plan.fixtures.length !== 1) {
    bad(`計画が 1 本でない (${solo.plan.fixtures.length} 本)`)
    return out
  }
  if (others.has(solo.provenance.runId)) bad('ほかの run と同じ起動 (runId が同じ)')
  for (const k of ['commit', 'captureHash', 'image', 'mc'] as const) if (solo.provenance[k] !== a.provenance[k]) bad(`${k} が --run と違う`)
  for (const p of solo.provenance.problems) bad(`撮った時に ${p}`)
  const def = solo.plan.fixtures[0]
  const wanted = a.plan.fixtures.find(f => f.name === def.name)
  if (!wanted || solo.plan.mc !== a.plan.mc || !same(wanted, def)) bad(`${def.name} の計画 (定義) が --run と違う`)
  const result = solo.results.get(def.name)
  for (const p of resultProblems(def, result, solo.summary)) bad(p)
  if (result) for (const p of queueProblems(def, result)) bad(p)
  for (const d of diffRuns(def.name, a.results.get(def.name), result)) bad(`${def.name} の結果が --run と違う (tick ${d.tick ?? '-'} の ${d.what}: ${d.a} / ${d.b})`)
  return out
}

/** 1 回の結果が、定義のとおりに最後まで撮れているか */
export function resultProblems(def: PlanFixture, result: OracleResult | undefined, summary: OracleRunSummary | null): string[] {
  const out: string[] = []
  const bad = (m: string) => { out.push(`${def.name}: ${m}`) }
  if (!summary) return [`${def.name}: _run.json が無い (最後まで走っていない)`]
  if (summary.error) bad(`run が失敗している: ${summary.error}`)
  const entries = summary.fixtures.filter(f => f.name === def.name)
  if (entries.length !== 1 || !entries[0].ok || entries[0].error) bad('_run.json で成功になっていない')
  if (!result) { bad('結果が無い'); return out }
  if (result.error) bad(`失敗している: ${result.error}`)
  if (result.name !== def.name || result.oracle !== summary.oracle || result.mc !== summary.mc || result.dataVersion !== summary.dataVersion) {
    bad('結果の名前か版が、計画や _run.json と違う')
  }

  // tick -1 から ticks までが 1 つずつあり、gameTime が 1 ずつ続く (tick -1 と tick 0 は同じ呼び出しで撮る)
  const wantTicks = Array.from({ length: def.ticks + 2 }, (_, i) => i - 1)
  if (!same(result.ticks.map(t => t.tick), wantTicks)) bad(`tick の並びが -1〜${def.ticks} でない`)
  const wrongTime = result.ticks.find(t => t.gameTime !== result.startGameTime + Math.max(t.tick, 0))
  if (wrongTime) bad(`tick ${wrongTime.tick} の gameTime が ${wrongTime.gameTime} (${result.startGameTime + Math.max(wrongTime.tick, 0)} のはず)`)

  // 入力の数と並びが定義と同じで、決まった tick に入り、効いている
  const wantInputs = [...def.inputs].sort((x, y) => x.tick - y.tick)
  const got = result.inputs
  if (!same(got.map(i => [i.tick, i.action, i.pos]), wantInputs.map(i => [i.tick, i.action, i.pos]))) bad('入力の数か並びが、定義と違う')
  for (const i of got) {
    if (i.gameTime !== result.startGameTime + (i.tick as number)) bad(`tick ${String(i.tick)} の入力の gameTime が ${String(i.gameTime)}`)
    if (i.action !== 'use' && (i.command as { success?: boolean } | undefined)?.success !== true) bad(`tick ${String(i.tick)} の ${String(i.action)} が成功していない`)
  }
  const uses = got.filter(i => i.action === 'use').map(i => String(i.result))
  const wantUses = USE_RESULTS[def.name] ?? uses.map(() => 'Success')
  if (!same(uses, wantUses)) bad(`use の結果が ${uses.join(',')} (${wantUses.join(',')} のはず。何も起きないのが正しいなら USE_RESULTS に名指しする)`)
  return out
}

/**
 * 結果の字と、fixture を広げた盤面を、**畳まずに**全マス比べる (tick -1 から ticks まで)。
 * expect は材質を畳んで差を取るので、畳まれる替わり方 (石 → 白い羊毛など) は expect に載らない。
 * 読む側は畳まずに比べるので、載らない変化が 1 マスでもあれば置けない
 */
export function rawMismatch(fixture: Fixture, result: OracleResult): DiffRow[] {
  return diffRawBoards(result.ticks.map(t => rawBoard(t.blocks)), rawBoards(fixture))
}

/** 「比べる」欄だけにする。撮るたびに変わる欄 (日時・開始の gameTime) と、採取系を変えた時だけ変わる commit を除く */
export function comparable(fx: Fixture): unknown {
  const { startGameTime: _s, generated, ...rest } = fx
  const { at: _a, oracle, ...g } = generated ?? { at: '', mc: '', carpet: '' }
  const { commit: _c, ...o } = oracle ?? { commit: '' }
  return { ...rest, generated: { ...g, oracle: o } }
}

/** 置いてある物と作り直した物の違い。空なら同じ */
export function fixtureDiff(committed: Fixture, rebuilt: Fixture): string[] {
  const a = comparable(committed) as Record<string, unknown>
  const b = comparable(rebuilt) as Record<string, unknown>
  if (same(a, b)) return []
  const out = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !same(a[k], b[k])).map(k => `${k} が違う`)
  if (same(a.blocks, b.blocks) && !same(a.expect, b.expect)) {
    for (const r of diffAgainstBaseline(committed, rebuilt).slice(0, 10)) out.push(`tick ${r.tick} の ${r.pos}: 置いてある物 ${r.expected}・撮った物 ${r.actual}`)
  }
  const q = committed.queue && rebuilt.queue ? firstQueueDiff(committed.queue, rebuilt.queue) : null
  if (q) out.push(`tick ${q.tick} の予約 ${q.key}: 置いてある物 ${q.a}・撮った物 ${q.b}`)
  return out.length > 0 ? out : ['キーの並びが違う']
}

/** 予約の列を外す。一覧に無い名前は、撮った列を捨てる */
function withoutQueue<T extends Fixture>(fx: T): T {
  const { queue: _q, orderTotal: _t, ...rest } = fx
  return rest as T
}

const placedNames = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter(f => isVisible(f) && f.endsWith('.json')).map(f => f.slice(0, -'.json'.length)).sort() : []

/** コミットしてある (git の索引にある) 名前。手元で消した物も数えないと、残りだけを見て「同じ」と言ってしまう */
function trackedNames(root: string, version: string): string[] {
  const prefix = `conformance/${version}/`
  return trackedFiles(root).filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length))
    .filter(f => isVisible(f) && /^[^/]+\.json$/.test(f)).map(f => f.slice(0, -'.json'.length))
}

export function placeFixtures(o: PlaceOptions): PlaceResult {
  const lines: string[] = []
  const stop = (problems: readonly string[]): PlaceResult =>
    ({ code: 1, lines: [...lines, ...problems, `何も書いていない (止まった理由 ${problems.length} 件)`], written: [] })

  let a: Run
  let b: Run
  const solos: Run[] = []
  try {
    a = loadRun(o.runDir)
    b = loadRun(o.sameDir)
    const soloDir = o.soloDir
    if (soloDir !== undefined) for (const n of readdirSync(soloDir).filter(isVisible).sort()) solos.push(loadRun(join(soloDir, n)))
  } catch (e) {
    return stop([e instanceof Error ? e.message : String(e)])
  }
  const version = a.plan.mc
  const dir = conformanceDir(o.root, version)
  const problems = runProblems(o.root, a, b)

  // 顔ぶれ。置いてある物 (手元のフォルダと、コミットした物の和) を 1 本でも撮っていなければ、「同じ」と言えない
  const planned = new Set(a.plan.fixtures.map(f => f.name))
  const onDisk = placedNames(dir)
  let tracked: string[] = []
  try { tracked = trackedNames(o.root, version) } catch { problems.push('git ls-files を読めない') }
  const gone = tracked.filter(n => !onDisk.includes(n))
  if (gone.length > 0) problems.push(`コミットした物が手元に無い (git restore で戻す。やめるなら git rm): ${gone.join('・')}`)
  const placed = [...new Set([...onDisk, ...tracked])].sort()
  const missing = placed.filter(n => !planned.has(n))
  if (missing.length > 0) problems.push(`置いてあるのに撮っていない物がある (全部を撮る): ${missing.join('・')}`)
  const fresh = [...planned].filter(n => !placed.includes(n))
  if (o.check && fresh.length > 0) problems.push(`--check なのに、置いていない物を撮っている: ${fresh.join('・')}`)
  if (o.check && placed.length === 0) problems.push('--check なのに、置いてある物が無い')
  // 綴りの間違いを黙って通すと、列を書くはずの物が列なしのまま終わる
  const unknown = o.queueNames.filter(n => !planned.has(n))
  if (unknown.length > 0) problems.push(`予約の列を持つ一覧 (QUEUE_NAMES) にあるのに、撮っていない物がある: ${unknown.join('・')}`)

  for (const def of a.plan.fixtures) {
    const ra = a.results.get(def.name)
    const rb = b.results.get(def.name)
    for (const [r, result] of [[a, ra], [b, rb]] as const) {
      problems.push(...resultProblems(def, result, r.summary).map(p => `${basename(r.dir)}: ${p}`))
      if (result && !result.error) problems.push(...queueProblems(def, result).map(p => `${basename(r.dir)}: ${p}`))
    }
    for (const d of diffRuns(def.name, ra, rb)) problems.push(`${def.name}: 2 回の結果が違う (tick ${d.tick ?? '-'} の ${d.what}: ${d.a} / ${d.b})`)
  }
  for (const r of [a, b]) problems.push(...gapProblems(r).map(p => `${basename(r.dir)}: ${p}`))
  for (const s of solos) {
    const others = [a, b, ...solos].filter(r => r !== s).map(r => r.provenance.runId)
    problems.push(...soloProblems(s, a, new Set(others)))
  }
  if (problems.length > 0) return stop(problems)

  // 結果と計画から作り直し、畳まずに照らし、置き場の見張りと同じ規則を通す
  const made = new Map<string, OracleFixture>()
  for (const def of a.plan.fixtures) {
    try {
      const { fixture: full, settle } = resultToFixture(def, a.results.get(def.name)!, { at: a.provenance.at, commit: a.provenance.commit! })
      const fixture = o.queueNames.includes(def.name) ? full : withoutQueue(full)
      for (const d of settle) problems.push(`${def.name}: settle 照合が合わない (${d.pos}: 定義 ${d.authored}・実機 ${d.settled})`)
      for (const r of [a, b]) {
        const raw = rawMismatch(fixture, r.results.get(def.name)!)
        if (raw.length > 0) problems.push(`${def.name}: 実機の字と、blocks に expect を積んだ盤面が ${raw.length} マス違う (最初は tick ${raw[0].tick} の ${raw[0].pos}: 実機 ${raw[0].expected}・fixture ${raw[0].actual})`)
      }
      const checked = checkFixture(def.name, fixtureText(fixture), { version, definition: n => readDefinition(o.root, n) })
      for (const p of checked.problems) problems.push(`${def.name}: 見張り (${p.rule}) で落ちる: ${p.message}`)
      made.set(def.name, fixture)
    } catch (e) {
      problems.push(`${def.name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (problems.length > 0) return stop(problems)

  // 置いてある物と比べる
  const toWrite: string[] = []
  const added: string[] = []
  const differ: string[] = []
  for (const [name, fixture] of made) {
    const path = join(dir, `${name}.json`)
    if (!existsSync(path)) {
      toWrite.push(name)
      continue
    }
    let diff: string[]
    try {
      const old = JSON.parse(readFileSync(path, 'utf-8')) as Fixture
      // 予約の列を足すだけの物。ほかの「比べる」欄が 1 つでも違えば、足さずに違いとして出す
      if (!o.check && fixture.queue && !old.queue && fixtureDiff(old, withoutQueue(fixture)).length === 0) {
        toWrite.push(name)
        added.push(name)
        continue
      }
      diff = fixtureDiff(old, fixture)
    } catch { diff = ['置いてある物を JSON として読めない'] }
    if (diff.length === 0) continue
    differ.push(...diff.map(d => `${name}: ${d}`))
    if (o.replace) toWrite.push(name)
  }
  if (differ.length > 0 && (o.check || !o.replace)) {
    return stop([...differ, o.check ? '置いてある物と違う' : '置いてある物と違う。確かめたうえで上書きするなら --replace を付ける'])
  }

  const alone = new Set(solos.map(s => s.plan.fixtures[0].name))
  const unsure = toWrite.filter(n => made.get(n)!.queue && !alone.has(n))
  if (unsure.length > 0) return stop([`予約の列を書く物に、1 本だけで撮った結果が無い (run.sh --solo で撮り、--solo で渡す): ${unsure.join('・')}`])

  if (!o.check) {
    mkdirSync(dir, { recursive: true })
    for (const name of toWrite) writeFileSync(join(dir, `${name}.json`), fixtureText(made.get(name)!))
  }
  lines.push(`${made.size} 本: ${o.check ? '' : `書いた ${toWrite.length} 本・`}同じ (書き換えない) ${made.size - toWrite.length} 本`)
  if (added.length > 0) lines.push(`予約の列を足した (ほかの「比べる」欄は同じ) ${added.length} 本: ${added.join('・')}`)
  if (toWrite.length > 0) {
    lines.push('仕分けの表の行 (群・理由・判定を書いて、README.md に足す。予約の列を足しただけの物は、字の変わる欄だけを直す):')
    for (const name of toWrite) lines.push(draftRow(name, made.get(name)!, readBaseline(o.root, name)))
  }
  return { code: 0, lines, written: toWrite }
}

/** 撮らずに、description だけを定義に合わせる */
export function syncText(root: string, version: string): PlaceResult {
  const dir = conformanceDir(root, version)
  const problems: string[] = []
  const changed = new Map<string, string>()
  const names = placedNames(dir)
  if (names.length === 0) problems.push(`conformance/${version} に、置いてある物が無い`)
  for (const name of names) {
    const text = readFileSync(join(dir, `${name}.json`), 'utf-8')
    let fx: Fixture
    try { fx = JSON.parse(text) as Fixture } catch { problems.push(`${name}: JSON として読めない`); continue }
    const def = readDefinition(root, name)
    if (!def) { problems.push(`${name}: 定義が無い`); continue }
    if (fixtureText(fx) !== text) { problems.push(`${name}: 字が整形した JSON と違う (手で書き換えられている)`); continue }
    const other = definitionMismatch(def, fx).filter(k => k !== 'description')
    if (other.length > 0) { problems.push(`${name}: ${other.join('・')} が定義と違う (撮り直しが要る)`); continue }
    if (def.description !== fx.description) changed.set(name, fixtureText({ ...fx, description: def.description }))
  }
  if (problems.length > 0) return { code: 1, lines: [...problems, '何も書いていない'], written: [] }
  for (const [name, text] of changed) writeFileSync(join(dir, `${name}.json`), text)
  const written = [...changed.keys()]
  return { code: 0, lines: [written.length === 0 ? `${names.length} 本: description は全部、定義と同じ` : `${names.length} 本のうち ${written.length} 本の description を定義に合わせた: ${written.join('・')}`], written }
}

const USAGE = '使い方: npx tsx tools/gt-oracle/place-fixture.ts --run <作業フォルダ a> --same <作業フォルダ b> [--solo <フォルダ>] [--check | --replace] | --sync-text [--version 26.3]'

/** 引数を読んで動かす。試験からも呼ぶ */
export function run(args: readonly string[], root: string, queueNames: readonly string[] = QUEUE_NAMES): PlaceResult {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (['--run', '--same', '--solo', '--version'].includes(arg) && args[i + 1] !== undefined) values.set(arg, args[++i])
    else if (['--check', '--replace', '--sync-text'].includes(arg)) flags.add(arg)
    else return { code: 2, lines: [`読めない引数: ${arg}`, USAGE], written: [] }
  }
  if (flags.has('--sync-text')) {
    if (flags.size > 1 || values.has('--run') || values.has('--same') || values.has('--solo')) return { code: 2, lines: [USAGE], written: [] }
    return syncText(root, values.get('--version') ?? '26.3')
  }
  const runDir = values.get('--run')
  const sameDir = values.get('--same')
  const soloDir = values.get('--solo')
  if (!runDir || !sameDir || values.has('--version') || (flags.has('--check') && (flags.has('--replace') || soloDir))) return { code: 2, lines: [USAGE], written: [] }
  return placeFixtures({ root, runDir, sameDir, soloDir, queueNames, check: flags.has('--check'), replace: flags.has('--replace') })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = run(process.argv.slice(2), repoRoot)
  for (const l of r.lines) (r.code === 0 ? console.log : console.error)(l)
  process.exit(r.code)
}
