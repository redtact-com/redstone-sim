// ============================================================
// 撮った物の出どころ (採取系の commit・日時・イメージ) を決める (#449)。
//
// run.sh が**最初に 1 回だけ** decide で決め、run のフォルダごとに stamp で書く (provenance.json)。
// to-fixture.ts と place-fixture.ts はそれを読むだけにする。写す時に決め直すと、前に撮った結果に、
// 撮った時と違う採取系の commit が付く。
//
// 採取系の commit:
//   - CAPTURE_PATHS の中身が今の develop と同じ時に、develop でそれを最後に変えた commit (40 桁) を書く。
//     この repo は squash でマージして枝を消すので、枝の commit を書くと develop から辿れなくなる
//   - 「祖先か」ではなく「中身が同じか」を見る。祖先だけだと、直る前の古い枝を通してしまう
//   - develop は refs/remotes/origin/develop で引く。短い名前だと、手元の同じ名前の枝やタグが先に読まれる
//   - conformance に置けない理由は problems に並べる。空でない run は、手元で見るのには使えるが、置けない
// ============================================================

import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gtDir, KNOWN_SERVER_SHA1 } from './fetch-jar.js'

export const repoRoot = join(gtDir, '..', '..')

/**
 * 採取系。この中身が同じなら、同じ定義から同じ fixture が出る。
 * generate.ts が expect の作り方を、mcstate.ts と blockNames.ts が畳み方を決める
 */
export const CAPTURE_PATHS = [
  'tools/gt-oracle/java',
  'tools/gt-oracle/run.sh',
  'tools/gt-oracle/fetch-jar.ts',
  'tools/gt-oracle/gen-datapack.ts',
  'tools/gt-oracle/to-fixture.ts',
  'tools/gt-oracle/hand.ts',
  'tools/mc-harness/runner/generate.ts',
  'packages/sim/src/mcstate.ts',
  'packages/sim/src/blocks/blockNames.ts',
] as const

/** .gitignore に当たる名前 (zz-*・*.local.* など) でも、撮るのに使われるフォルダ */
const ALSO_IGNORED = ['tools/gt-oracle/definitions', 'tools/gt-oracle/java', 'tools/mc-harness/fixtures']

export interface Provenance {
  /** 撮る版 */
  mc: string
  /** 撮った日時 (fixture の generated.at) */
  at: string
  /** 採取系の commit (develop の 40 桁)。決められなければ null */
  commit: string | null
  /** 撮った時の HEAD。commit が無い時の手がかり */
  head: string
  /** CAPTURE_PATHS の中身の sha256。置く時に、撮った時と同じかを見る */
  captureHash: string
  image: string
  /** conformance に置けない理由。空なら置ける */
  problems: string[]
}

export interface RunProvenance extends Provenance {
  /** 起動ごとの番号。--twice の a と b が別の起動であることを見る */
  runId: string
}

/** git を 1 回呼ぶ。フックの中から呼ばれた時の GIT_DIR などは引き継がない */
export function git(root: string, args: readonly string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  return execFileSync('git', args, { cwd: root, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
}

function tryGit(root: string, args: readonly string[]): string | null {
  try { return git(root, args) } catch { return null }
}

const DEVELOP = 'refs/remotes/origin/develop'
const lines = (text: string) => text.split('\n').filter(Boolean)

/** 採取系のファイル (リポ相対・名前の順)。追跡していない物も、ディスクにあれば入る */
export function captureFiles(root: string): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    const abs = join(root, rel)
    if (!existsSync(abs)) return
    if (statSync(abs).isDirectory()) for (const f of readdirSync(abs).sort()) walk(`${rel}/${f}`)
    else out.push(rel)
  }
  for (const p of CAPTURE_PATHS) walk(p)
  return out.sort()
}

export function captureHash(root: string): string {
  const h = createHash('sha256')
  for (const f of captureFiles(root)) h.update(f).update('\0').update(readFileSync(join(root, f))).update('\0')
  return h.digest('hex')
}

/**
 * 未コミットの変更 (git status の行)。作業ツリー全体を見る。除くのは置き場 (conformance/<版>) だけ。
 * 撮るのに使われるフォルダは、.gitignore に当たる物も数える
 */
export function dirtyLines(root: string, mc: string): string[] {
  const all = lines(git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.', `:(exclude)conformance/${mc}`]))
  const ignored = lines(git(root, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--', ...ALSO_IGNORED]))
    .filter(l => l.startsWith('!!'))
  return [...all, ...ignored]
}

/** @redstone/sim が、この checkout の packages/sim に解決されるか。違えば、別の checkout の畳み方で写すことになる */
export function simResolvesHere(root: string): boolean {
  try {
    const at = createRequire(join(root, 'tools', 'gt-oracle', 'provenance.js')).resolve('@redstone/sim')
    return realpathSync(at) === realpathSync(join(root, 'packages', 'sim', 'src', 'index.ts'))
  } catch {
    return false
  }
}

export interface DecideOptions {
  mc: string
  image: string
  /** run.sh の既定のイメージ (digest つき) */
  defaultImage: string
  /** 定義を --dir のフォルダから撮った */
  dir?: string
  at?: string
}

export function decideProvenance(root: string, o: DecideOptions): Provenance {
  const problems: string[] = []
  const head = (tryGit(root, ['rev-parse', 'HEAD']) ?? 'unknown').trim()
  let commit: string | null = null

  if ((tryGit(root, ['rev-parse', '--is-shallow-repository']) ?? 'true').trim() !== 'false') {
    problems.push('浅い clone なので、採取系の commit を辿れない')
  } else if (tryGit(root, ['show-ref', '--verify', '--quiet', DEVELOP]) === null) {
    problems.push('origin/develop が無い (git fetch origin)')
  } else {
    if (tryGit(root, ['diff', '--quiet', '--no-ext-diff', DEVELOP, '--', ...CAPTURE_PATHS]) === null) {
      problems.push('採取系の中身が origin/develop と違う (develop の採取系で撮る。枝は develop から切る)')
    }
    commit = (tryGit(root, ['rev-list', '-1', DEVELOP, '--', ...CAPTURE_PATHS]) ?? '').trim() || null
    if (!commit) problems.push('origin/develop に採取系の commit が無い')
  }

  const missing = CAPTURE_PATHS.filter(p => !existsSync(join(root, p)))
  if (missing.length > 0) problems.push(`採取系のファイルが無い: ${missing.join('・')}`)
  const dirty = tryDirty(root, o.mc)
  if (dirty === null) problems.push('git status を読めない')
  else if (dirty.length > 0) problems.push(`未コミットの変更がある: ${dirty.slice(0, 8).join(' / ')}${dirty.length > 8 ? ` ほか ${dirty.length - 8} 件` : ''}`)
  if (!simResolvesHere(root)) problems.push('@redstone/sim が、この checkout の packages/sim に解決されない (npm ci し直す)')
  if (o.image !== o.defaultImage) problems.push(`Java のイメージを替えている: ${o.image}`)
  if (o.dir !== undefined) problems.push('--dir で撮った (定義がリポの物でない)')
  if (!KNOWN_SERVER_SHA1[o.mc]) problems.push(`${o.mc} の server.jar の sha1 を、fetch-jar.ts が持っていない`)

  return { mc: o.mc, at: o.at ?? new Date().toISOString(), commit, head, captureHash: captureHash(root), image: o.image, problems }
}

function tryDirty(root: string, mc: string): string[] | null {
  try { return dirtyLines(root, mc) } catch { return null }
}

/** fixture の generated.oracle.commit に書く字。置けない run には、見張りが断る字を書く */
export function commitLabel(p: Provenance): string {
  if (p.problems.length === 0 && p.commit) return p.commit
  return `${p.commit ?? p.head}-dirty`
}

export const PROVENANCE_FILE = 'provenance.json'

export function readProvenance(runDir: string): RunProvenance {
  const path = join(runDir, PROVENANCE_FILE)
  if (!existsSync(path)) throw new Error(`${runDir} に ${PROVENANCE_FILE} が無い (run.sh で撮った run ではない)`)
  return JSON.parse(readFileSync(path, 'utf-8')) as RunProvenance
}

export function stampRun(p: Provenance, runDir: string): RunProvenance {
  const path = join(runDir, PROVENANCE_FILE)
  if (existsSync(path)) throw new Error(`${path} が既にある (run のフォルダは 1 回の起動にしか使わない)`)
  const run: RunProvenance = { ...p, runId: randomUUID() }
  writeFileSync(path, JSON.stringify(run, null, 2) + '\n')
  return run
}

function main(): void {
  const [mode, ...rest] = process.argv.slice(2)
  const opt = (name: string): string => {
    const i = rest.indexOf(name)
    const v = i >= 0 ? rest[i + 1] : undefined
    if (!v) throw new Error(`${name} が無い`)
    return v
  }
  if (mode === 'decide') {
    const p = decideProvenance(repoRoot, {
      mc: opt('--version'), image: opt('--image'), defaultImage: opt('--default-image'),
      ...(rest.includes('--dir') ? { dir: opt('--dir') } : {}),
    })
    writeFileSync(opt('--out'), JSON.stringify(p, null, 2) + '\n')
    console.log(`==> 採取系の commit ${p.commit ?? '(決められない)'}`)
    for (const x of p.problems) console.log(`    この run は conformance に置けない: ${x}`)
  } else if (mode === 'stamp') {
    stampRun(JSON.parse(readFileSync(opt('--from'), 'utf-8')) as Provenance, opt('--run'))
  } else {
    throw new Error('使い方: npx tsx tools/gt-oracle/provenance.ts decide --version <版> --image <イメージ> --default-image <イメージ> [--dir <フォルダ>] --out <ファイル> | stamp --from <ファイル> --run <作業フォルダ>')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}
