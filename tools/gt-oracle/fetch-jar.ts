// ============================================================
// 26.3 のサーバ jar を取り、起動に要る物を作業フォルダへ展開する (docs/research/18 §4.1 の 1)。
//
// 使い方: npx tsx tools/gt-oracle/fetch-jar.ts [--version 26.3]
//
// 1. 撮る版の server.jar の sha1 は KNOWN_SERVER_SHA1 に定数で持つ。手元の jar がそれと同じなら、ネットワークに出ない。
//    無ければ piston-meta の version manifest から URL と sha1 を得る (tools/decompile/fetch-and-decompile.sh と同じ手順)。
//    manifest の sha1 が定数と違えば止まる
// 2. jar を落として sha1 を確かめる。GT_ORACLE_SERVER_JAR に手元の jar を渡せば、sha1 が合うときだけそれを写す
// 3. jar は bundler 形式なので、META-INF/versions の本体 jar と META-INF/libraries のライブラリを展開する。
//    展開した物は、jar の中の一覧 (versions.list・libraries.list) の sha256 と**毎回**照らす。違えば展開し直す
// 4. 本体 jar の中の version.json (pack_version・world_version) を写す。gen-datapack.ts が読む
//
// 出力 (どれも tools/gt-oracle/work/ の下。gitignore 済みで、コミットしない):
//   work/jars/<版>/server.jar      … 落とした jar そのもの
//   work/jars/<版>/server-<版>.jar … 本体 (クラスパスの先頭)
//   work/jars/<版>/libs/*.jar      … ライブラリ (平らに並べる。名前が重なったら止まる)
//   work/jars/<版>/version.json    … 本体の version.json
//   work/jars/<版>/fetched.json    … 取った物の記録 (URL・sha1・ライブラリの数)
// ============================================================

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const gtDir = dirname(fileURLToPath(import.meta.url))
export const workDir = join(gtDir, 'work')
const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'

/**
 * 撮る版の server.jar の sha1。同じ採取系の commit なら同じ jar で撮った、と言えるように定数で持つ
 * (manifest は毎回ネットワークから取るので、それだけでは言えない)。版を足す時はここに足す。
 * ここに無い版は手元では撮れるが、conformance には置けない (provenance.ts)
 */
export const KNOWN_SERVER_SHA1: Readonly<Record<string, string>> = {
  '26.3': '33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c',
}

/** 版ごとの作業フォルダ */
export function jarDir(version: string): string {
  return join(workDir, 'jars', version)
}

/** bundler の一覧 (versions.list・libraries.list) の 1 行。区切りはタブで、sha256・ID・jar の中の相対パスの順 */
export interface BundleEntry { sha256: string; id: string; path: string }

export function parseBundleList(text: string): BundleEntry[] {
  return text.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const [sha256, id, path] = l.split('\t')
    if (!sha256 || !id || !path) throw new Error(`bundler の一覧の行を読めない: ${l}`)
    return { sha256, id, path }
  })
}

function sha(algo: 'sha1' | 'sha256', file: string): string {
  return createHash(algo).update(readFileSync(file)).digest('hex')
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} を取れない: ${res.status}`)
  return await res.json() as T
}

async function download(url: string, file: string): Promise<void> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} を取れない: ${res.status}`)
  writeFileSync(file, Buffer.from(await res.arrayBuffer()))
}

export interface FetchedJar {
  version: string
  serverJar: string
  innerJar: string
  libsDir: string
  versionJson: string
  libraries: number
}

/** server.jar の中の一覧。本体は 1 本だけ */
export interface BundleLists { inner: BundleEntry; libs: BundleEntry[] }

export function readBundleLists(serverJar: string): BundleLists {
  const read = (name: string) => parseBundleList(execFileSync('unzip', ['-p', serverJar, `META-INF/${name}`], { encoding: 'utf-8' }))
  const versions = read('versions.list')
  if (versions.length !== 1) throw new Error(`versions.list の行が ${versions.length} 本ある (1 本のはず)`)
  const libs = read('libraries.list')
  const names = libs.map(l => basename(l.path))
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup) throw new Error(`ライブラリの名前が重なった: ${dup}`)
  return { inner: versions[0], libs }
}

/** 展開した物を一覧の sha256 と照らす。足りない物・違う物・一覧に無い jar (クラスパスに入ってしまう) を並べる */
export function extractedProblems(dir: string, lists: BundleLists): string[] {
  const out: string[] = []
  const check = (entry: BundleEntry, file: string): void => {
    if (!existsSync(file)) out.push(`${entry.id} が無い`)
    else if (sha('sha256', file) !== entry.sha256) out.push(`${entry.id} の sha256 が違う`)
  }
  check(lists.inner, join(dir, basename(lists.inner.path)))
  const libsDir = join(dir, 'libs')
  for (const lib of lists.libs) check(lib, join(libsDir, basename(lib.path)))
  const known = new Set(lists.libs.map(l => basename(l.path)))
  for (const f of existsSync(libsDir) ? readdirSync(libsDir) : []) {
    if (!known.has(f)) out.push(`一覧に無い物がある: libs/${f}`)
  }
  return out
}

export async function fetchJar(version: string): Promise<FetchedJar> {
  const dir = jarDir(version)
  const serverJar = join(dir, 'server.jar')
  const libsDir = join(dir, 'libs')
  const recordPath = join(dir, 'fetched.json')
  mkdirSync(dir, { recursive: true })
  const known = KNOWN_SERVER_SHA1[version]
  const matches = (file: string | undefined, sha1: string | undefined) =>
    file !== undefined && sha1 !== undefined && existsSync(file) && sha('sha1', file) === sha1

  // 1. jar
  let url = '(手元の jar)'
  let want = known
  if (!matches(serverJar, known) && !matches(process.env.GT_ORACLE_SERVER_JAR, known)) {
    const manifest = await fetchJson<{ versions: { id: string; url: string }[] }>(MANIFEST_URL)
    const entry = manifest.versions.find(v => v.id === version)
    if (!entry) throw new Error(`version manifest に ${version} が無い`)
    const vjson = await fetchJson<{ downloads: { server: { url: string; sha1: string; size: number } } }>(entry.url)
    const server = vjson.downloads.server
    if (known && server.sha1 !== known) throw new Error(`manifest の ${version} の sha1 が ${server.sha1} で、定数の ${known} と違う`)
    url = server.url
    want = server.sha1
  }
  if (!matches(serverJar, want)) {
    const local = process.env.GT_ORACLE_SERVER_JAR
    if (local && matches(local, want)) {
      console.log(`==> 手元の jar を写す (sha1 一致): ${basename(local)}`)
      copyFileSync(local, serverJar)
    } else {
      console.log('==> サーバ jar を落とす')
      await download(url, serverJar)
    }
  }
  if (!matches(serverJar, want)) throw new Error('server.jar の sha1 が合わない')
  console.log(`==> server.jar の sha1 一致${known ? ' (定数と同じ)' : ''}`)

  // 2. bundler の展開。展開済みでも、毎回 sha256 を照らす
  const lists = readBundleLists(serverJar)
  const innerJar = join(dir, basename(lists.inner.path))
  const before = extractedProblems(dir, lists)
  if (before.length === 0) {
    console.log(`==> 展開済み (本体とライブラリ ${lists.libs.length} 個の sha256 一致)`)
  } else {
    const extractDir = join(dir, 'bundle')
    rmSync(extractDir, { recursive: true, force: true })
    rmSync(libsDir, { recursive: true, force: true })
    mkdirSync(extractDir, { recursive: true })
    mkdirSync(libsDir, { recursive: true })
    execFileSync('unzip', ['-q', '-o', serverJar, 'META-INF/versions/*', 'META-INF/libraries/*', '-d', extractDir])
    copyFileSync(join(extractDir, 'META-INF', 'versions', lists.inner.path), innerJar)
    for (const lib of lists.libs) {
      copyFileSync(join(extractDir, 'META-INF', 'libraries', lib.path), join(libsDir, basename(lib.path)))
    }
    rmSync(extractDir, { recursive: true, force: true })
    const after = extractedProblems(dir, lists)
    if (after.length > 0) throw new Error(`展開した物が jar の一覧と合わない: ${after.join(' / ')}`)
    console.log(`==> 展開した: 本体 ${basename(innerJar)}・ライブラリ ${lists.libs.length} 個`)
    writeFileSync(recordPath, JSON.stringify({
      version, url, sha1: want, innerJar: basename(innerJar), libraries: lists.libs.length,
      at: new Date().toISOString(),
    }, null, 2) + '\n')
  }

  // 3. 本体の version.json
  const versionJson = join(dir, 'version.json')
  writeFileSync(versionJson, execFileSync('unzip', ['-p', innerJar, 'version.json']))
  return { version, serverJar, innerJar, libsDir, versionJson, libraries: lists.libs.length }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const i = args.indexOf('--version')
  const version = i >= 0 ? args[i + 1] : '26.3'
  if (!version) throw new Error('--version の値が無い')
  await fetchJar(version)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  })
}
