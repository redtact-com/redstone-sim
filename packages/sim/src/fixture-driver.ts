// ============================================================
// fixture を SimWorld に流す共通ドライバ。
//
// tick 規約 (tools/mc-harness/README.md「tick 規約」/ fixture-runner.ts と一致):
//   state[t] = 「tick t の ScheduledTick フェーズ完了後、inputs[tick==t] を
//   適用した直後」の状態。
//
// packages/sim/test/fixture-runner.ts (CI 回帰) と app のデモページ (?demo=)
// の両方がこのモジュールを唯一の真実として使い、tick 意味論の二重実装を防ぐ。
// ============================================================

import { SimWorld, posKey, keyToPos } from './world.js'
import type { NotePlayEvent } from './world.js'
import { mcToSim, simToMc, canonicalize } from './mcstate.js'
import type {
  Pos3D, BlockState, BlockType, WorldSnapshot, ContainerSlots, ItemStack,
} from './types.js'
import { slotsFromCount, containerSlots } from './blocks/container.js'
import { stackSizeOf } from './blocks/itemStacks.js'

// ── fixture の形 ──────────────────────────────────────────────────────────────

export interface FixtureInput {
  tick: number
  pos: Pos3D
  /**
   * 'use'      … 右クリック相当 (レバー/ボタン/ターゲット)。
   * 'step'     … 感圧板を踏む相当。sim の手動モデルでは activateBlock で 'use' と同一に扱う。
   * 'setblock' … `/setblock` 相当のブロック差し替え (#127)。近隣更新を伴わない書き換えを
   *              作れるので BUD の検証に使う。`block` に blockstate 文字列が要る。
   * 'summon'   … 実機でマインカートを召喚する (#146)。detector_rail の検出トリガ。
   *              sim にエンティティは無いので activateBlock (手動トリガ) へ写像する。
   * 'kill'     … 実機でカートを消す。sim では auto-off が予約済みなので no-op。
   * 'item'     … `/item replace block <pos> container.<slot>` 相当 (#236)。コンテナの
   *              中身を差し替える。プレイヤーが GUI で動かすのと同じ `setChanged` 経路
   *              [確定: 26.2 ItemCommands.setBlockItem → BaseContainerBlockEntity.setItem]。
   *              **中身は blockstate に出ない**ので、観測できるのは下流の変化だけ。
   * 'container' … コンテナの中身をコンパレーター強度 `signal` (0-15) 相当にする (#236)。
   *              実機側は scarpet で中身を作り `/item replace` で確定させる。
   * 'tp'       … 実機で fake player を動かす。**sim にエンティティは無いので no-op**
   *              (13 §2 の境界)。プレイヤーが動いた結果のブロック変化だけを突き合わせる。
   * 'place'・'break' … プレイヤーの設置と破壊 (#458)。**26.3 のオラクル (conformance/26.3) だけ**にあり、
   *              sim は持たない (流すと例外で止まる)。place の `block` は、置いた直後に読み直した状態。
   */
  action: 'use' | 'step' | 'setblock' | 'summon' | 'kill' | 'item' | 'container' | 'tp' | 'lectern' | 'place' | 'break'
  /** action='setblock' で置く blockstate 文字列 ('air' 可)。action='place' では置いた後の状態 */
  block?: string
  /** action='item': 入れるアイテム ID (`minecraft:` 省略可)。空にすると空スロット */
  item?: string
  /** action='item': 個数 (既定 1) */
  count?: number
  /** action='item': スロット番号 (既定 0) */
  slot?: number
  /** action='container': コンパレーター強度 (0-15) */
  signal?: number
  /** action='lectern': 開くページ (0 始まり)。**階数指定はこれ** (#239) */
  page?: number
  /** action='tp': 移動先 (sim では使わない) */
  to?: [number, number, number]
  /** action='use'/'tp': 対象のプレイヤー名 (sim では使わない) */
  player?: string
}

export interface FixtureChange {
  pos: Pos3D
  block: string
}

export interface FixtureExpectEntry {
  tick: number
  changes: FixtureChange[]
}

/** 実機から読んだ予約 tick (#240)。動いている機械を再現するのに要る */
export interface FixtureScheduledTick {
  pos: Pos3D
  /** 残り遅延 (gt) */
  delay: number
  /** 優先度 (小さいほど先) */
  priority: number
  /** 参考: 実機側のブロック ID */
  block?: string
}

/** 実機の予約の列の 1 件 (26.3 のオラクルだけが書く。docs/research/18 §7.2)。runner は読まない */
export interface FixtureQueueEntry {
  pos: Pos3D
  /** 予約した種類 (名前空間・プロパティなし)。今そこにあるブロックとは限らない。流体の予約は fluid に書き、どちらか一方だけを持つ */
  block?: string
  fluid?: string
  /** 残り遅延 (発火 tick − その tick の gameTime)。1 以上 */
  delay: number
  /** 優先度 (-3〜3。小さいほど先) */
  priority: number
  /** 予約順の番号 − 「初めて空でなくなった列の最小の番号」 */
  order: number
}

/** tick の境目 (expect と同じ) の予約の列。書いていない tick は 0 件で、前の tick の列を引き継がない */
export interface FixtureQueueTick {
  tick: number
  entries: FixtureQueueEntry[]
}

export interface Fixture {
  name: string
  description?: string
  mcVersion: string
  skipUntil?: string
  skipReason?: string
  ticks: number
  region: { from: Pos3D; to: Pos3D }
  /**
   * **動いている機械のスナップショットをそのまま出発点にする** (#240)。
   * 既定 (false) は動的値を捨てて組み直すので、クロックが回っている実機とは
   * tick 0 から食い違う。
   */
  trustAuthored?: boolean
  /** 実機の予約 tick。trustAuthored と併用する */
  scheduled?: FixtureScheduledTick[]
  /**
   * 実機のコンパレーターが保持している出力強度。trustAuthored と併用する。
   *
   * **blockstate は powered (0 か否か) しか持たない**ので、無いと sim は
   * 「今の入力から計算し直す」で埋めることになる。それは**止まっている回路でしか
   * 正しくない** — 信号が周回しながら 1 ずつ減る機械では、コンパレーターは
   * 「まだ書き換わっていない古い値」を持っていて予約の発火で新しい値へ落ちる。
   * 計算し直すと最初から新しい値になり、発火しても何も変わらず**機械が止まる**
   */
  comparators?: { pos: Pos3D; output: number }[]
  /**
   * 実機のホッパーが持つ転送クールダウン (#290)。trustAuthored と併用する。
   *
   * ホッパーは 1 回動かすと 8gt 休むが、その残りは **BlockEntity 側にしかない**。
   * 無いと sim だけが即座に 1 個送ってしまい、その中身をコンパレーターで
   * 読んでいる機械が数 tick 早く動く
   */
  cooldowns?: { pos: Pos3D; cooldown: number }[]
  /**
   * blocks: 各ブロックの blockstate 文字列。コンテナ (hopper/dropper/container) は
   * items で初期の中身を与えられる (アイテムは blockstate に現れないため)。
   *
   * - `items: 2` … 旧形式。cobblestone (64 スタック) を slot 0 から 2 個
   * - `items: [{slot, id, count}]` … スロット指定 (#194)。混載を表現できる
   */
  blocks: {
    pos: Pos3D
    block: string
    items?: number | FixtureItem[]
    /**
     * 書見台の本 (#239)。**ページ数と現在ページは blockstate に出ない**ので、
     * これが無いと出力が 14 に張り付いて階数指定にならない
     */
    lectern?: { page: number; pages: number }
  }[]
  inputs: FixtureInput[]
  expect: FixtureExpectEntry[]
  /** 実機の予約の列。無ければ撮っていない。空なら、撮ったが 1 件も無い。orderTotal と 1 組。runner は読まない */
  queue?: FixtureQueueTick[]
  /** fixture 1 本で使った予約順の番号の数 (捨てられた予約の分を含む)。runner は読まない */
  orderTotal?: number
  /**
   * 撮り始めの gameTime (26.3 のオラクルだけが書く。docs/research/18 §7.2)。
   * tick t (t ≧ 0) の gameTime は startGameTime + t で、tick -1 は tick 0 と同じ。runner は読まない
   */
  startGameTime?: number
  generated?: {
    at: string
    mc: string
    carpet: string
    /** 26.3 のオラクルで撮った物だけが持つ: 採取系の名前と commit、データの版 */
    oracle?: { name: string; commit: string; dataVersion: number }
  }
}


/** fixture の items 指定 1 件 (#194)。 */
export interface FixtureItem { slot: number; id: string; count: number }

const fixtureItemTotal = (items: number | FixtureItem[]): number =>
  typeof items === 'number' ? items : items.reduce((a, b) => a + b.count, 0)

/**
 * fixture の items 指定 → スロット列 (#194)。
 * 数値は旧形式 (cobblestone を slot 0 から詰める) として読み替えるので、
 * **既存 fixture の期待値は変わらない**。
 */
function fixtureSlots(type: BlockType, items: number | FixtureItem[]): ContainerSlots {
  if (typeof items === 'number') return slotsFromCount(type, items)
  const out = new Array<ItemStack | null>(containerSlots(type)).fill(null)
  for (const it of items) {
    if (it.slot < 0 || it.slot >= out.length) continue
    const { stack } = stackSizeOf(it.id)
    const id = it.id.startsWith('minecraft:') ? it.id.slice('minecraft:'.length) : it.id
    out[it.slot] = { id, stack, count: Math.min(it.count, stack) }
  }
  return out
}

/** 'x,y,z' → 正規化 blockstate 文字列 のスナップショット */
export type StateMap = Map<string, string>

// ── world 構築 / tick 前進 / 観測 ──────────────────────────────────────────────

/**
 * fixture の authored blocks から SimWorld を組み立て、initialize() + flush(64) で
 * 初期安定化する (実機側の fx_settle + settle step に相当)。
 * 戻り値 authored は各座標の authored blockstate 文字列 (simToMc の復元ヒント用)。
 */
export function buildFixtureWorld(fx: Fixture): { world: SimWorld; authored: Map<string, string> } {
  const world = new SimWorld()
  const authored = new Map<string, string>()
  for (const b of fx.blocks) {
    authored.set(posKey(b.pos), b.block)
    const sim = mcToSim(b.block)
    if (sim) {
      // コンテナは items で初期の中身を与える (blockstate に現れない BE 内容)
      if (b.items !== undefined && (sim.type === 'hopper' || sim.type === 'dropper'
        || sim.type === 'dispenser' || sim.type === 'container')) {
        (sim as { slots?: ContainerSlots }).slots = fixtureSlots(sim.type, b.items)
      }
      // クラフターは「埋まっているスロット数」を読むので個数ではなくスロット数へ写す。
      // ハーネスの充填は container.0 の 1 スロットに N 個入れるので、N>0 なら 1 (#163)
      if (b.items !== undefined && sim.type === 'crafter') {
        (sim as { occupiedSlots?: number }).occupiedSlots = fixtureItemTotal(b.items) > 0 ? 1 : 0
      }
      // 書見台の本 (blockstate に出ないので後から差し込む。items と同じ扱い)
      if (b.lectern !== undefined && sim.type === 'lectern') {
        sim.page = b.lectern.page
        sim.pages = b.lectern.pages
      }
      world.setBlockAt(b.pos, sim)
    }
  }
  world.initialize({
    trustAuthored: fx.trustAuthored === true,
    comparatorOutputs: new Map((fx.comparators ?? []).map(c => [posKey(c.pos), c.output])),
  })
  // 実機から読んだ予約を積む (initialize が予約を空にした後でないといけない)
  for (const st of fx.scheduled ?? []) {
    world.seedScheduledTick(st.pos, st.delay, st.priority)
  }
  // ホッパーの転送クールダウンも同じく実機から持ち込む (#290)
  for (const cd of fx.cooldowns ?? []) {
    world.seedHopperCooldown(cd.pos, cd.cooldown)
  }
  // **trustAuthored のときは flush しない**。flush は予約を全部消化してしまうので、
  // 「あと 5gt で ON」を積んだ意味が消え、実機のスナップショットとも食い違う
  if (fx.trustAuthored !== true) world.flush(64)
  return { world, authored }
}

/** その tick に発火する入力を返す */
export function fixtureInputsAt(fx: Fixture, t: number): FixtureInput[] {
  return fx.inputs.filter(i => i.tick === t)
}

/** その tick の入力を world へ適用する ('use'/'step' は activateBlock、'setblock' は差し替え) */
export function applyFixtureInputsAt(
  world: SimWorld, fx: Fixture, t: number, authored?: Map<string, string>,
): FixtureInput[] {
  const inputs = fixtureInputsAt(fx, t)

  // 実機は freeze 中に entityInside が走らないため、カート召喚の検出は
  // **次の tick step** で起きる [実測: fixture detector-rail-cart-pulse —
  // t2 summon → t3 powered]。sim にエンティティは無いので、この 1 tick の遅れを
  // ここで再現する (前 tick の summon を今 tick のトリガとして適用する)。#146
  for (const prev of fixtureInputsAt(fx, t - 1)) {
    if (prev.action !== 'summon') continue
    world.activateBlock(prev.pos[0], prev.pos[1], prev.pos[2])
  }

  for (const input of inputs) {
    if (input.action === 'setblock') {
      if (!input.block) throw new Error(`setblock 入力に block がない: ${JSON.stringify(input.pos)}`)
      world.setBlockCommand(input.pos, mcToSim(input.block) ?? { type: 'air' })
      // **authored を差し替える**。simToMc は「その座標の元の名前」から
      // blockstate を組み直すので、種類が変わる setblock (書見台 → 樽 等) の後に
      // 古い名前のままだと `型不一致で合成不能` で落ちる (実機キャプチャで踏んだ)
      authored?.set(posKey(input.pos), input.block)
    } else if (input.action === 'item') {
      const id = (input.item ?? '').replace(/^minecraft:/, '').replace(/^air$/, '')
      const count = input.count ?? 1
      world.setContainerSlot(input.pos[0], input.pos[1], input.pos[2], input.slot ?? 0,
        id === '' || count <= 0 ? null : { id, stack: stackSizeOf(id).stack, count })
    } else if (input.action === 'lectern') {
      world.setLecternPage(input.pos[0], input.pos[1], input.pos[2], input.page ?? 0)
    } else if (input.action === 'container') {
      world.setContainerSignal(input.pos[0], input.pos[1], input.pos[2], input.signal ?? 0)
    } else if (input.action === 'tp') {
      // 実機では fake player が動く。sim にエンティティは無いので何もしない
    } else if (input.action === 'kill' || input.action === 'summon') {
      // kill … 実機ではカートを消す操作。sim は折衷モデル (トリガ時に持続 gt を予約し、
      //         実行時に「もう乗っていない」とみなして OFF) なので何もしない
      // summon … 1 tick 遅れて適用済み (上のループ)。ここでは何もしない
    } else if (input.action === 'use' || input.action === 'step') {
      world.activateBlock(input.pos[0], input.pos[1], input.pos[2])
    } else {
      // 知らない入力を「使う」として流すと、違う操作のまま一致してしまう (#458)
      throw new Error(`対応していない入力: ${input.action} (tick ${input.tick} の ${input.pos.join(',')})`)
    }
  }
  return inputs
}

/**
 * region 全域を走査して StateMap を作る。
 * ピストン移動で authored 外の座標にもブロックが現れるため region 全域を見る。
 */
export function snapshotFixtureRegion(
  world: SimWorld,
  fx: Fixture,
  authored: Map<string, string>,
): StateMap {
  const m: StateMap = new Map()
  const [x0, y0, z0] = fx.region.from
  const [x1, y1, z1] = fx.region.to
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
    const key = posKey([x, y, z])
    const sim = world.getBlock(x, y, z)
    if (!sim) continue
    const s = simToMc(sim, authored.get(key))
    if (s !== 'air') m.set(key, canonicalize(s))
  }
  return m
}

/** fixture を sim で実行し、tick 0..ticks の StateMap 系列を返す */
export function runFixtureOnSim(fx: Fixture): StateMap[] {
  const { world, authored } = buildFixtureWorld(fx)
  const states: StateMap[] = []
  for (let t = 0; t <= fx.ticks; t++) {
    if (t > 0) world.tick()
    applyFixtureInputsAt(world, fx, t, authored)
    states.push(snapshotFixtureRegion(world, fx, authored))
  }
  return states
}

// ── ステートフルな再生ドライバ (デモページ用) ──────────────────────────────────

export interface FixtureRunnerOptions {
  /** 音符ブロックの発音フック (settle 由来のイベントは発火しない)。 */
  onNotePlay?: (e: NotePlayEvent) => void
}

/**
 * fixture を 1 tick ずつ再生するステートフルドライバ。
 *
 * 構築時に buildFixtureWorld で settle し、tick 0 の入力まで適用した「起点状態」
 * (= runFixtureOnSim の states[0]) を持つ。以降 step() 毎に world.tick() →
 * その tick の入力適用、という runFixtureOnSim と同一の系列をたどる。
 */
export class FixtureRunner {
  readonly fixture: Fixture
  private world: SimWorld
  private authored: Map<string, string>
  private _tick = 0

  constructor(fx: Fixture, opts: FixtureRunnerOptions = {}) {
    this.fixture = fx
    const { world, authored } = buildFixtureWorld(fx)
    this.world = world
    this.authored = authored
    // settle 完了後にフックを付けてから tick 0 の入力を適用する。
    // (settle 中の発音は「起点前」の雑音として捨てる)
    if (opts.onNotePlay) this.world.onNotePlay(opts.onNotePlay)
    applyFixtureInputsAt(this.world, this.fixture, 0, this.authored)
  }

  get tick(): number { return this._tick }
  get maxTicks(): number { return this.fixture.ticks }
  get done(): boolean { return this._tick >= this.fixture.ticks }

  /** 1 tick 進めてその tick の入力を適用する。末尾では no-op。 */
  step(): { tick: number; inputs: FixtureInput[] } {
    if (this._tick >= this.fixture.ticks) return { tick: this._tick, inputs: [] }
    this._tick++
    this.world.tick()
    const inputs = applyFixtureInputsAt(this.world, this.fixture, this._tick, this.authored)
    return { tick: this._tick, inputs }
  }

  /** 現在 tick の region スナップショット (mc 正規化文字列) */
  stateMap(): StateMap {
    return snapshotFixtureRegion(this.world, this.fixture, this.authored)
  }

  /** 単一座標の正規化 blockstate 文字列 (無ければ 'air') */
  getStateAt(x: number, y: number, z: number): string {
    const sim = this.world.getBlock(x, y, z)
    if (!sim) return 'air'
    return canonicalize(simToMc(sim, this.authored.get(posKey([x, y, z]))))
  }

  /** viewer 用スナップショット。bounds は fixture.region に固定 (カメラフィット用)。 */
  worldSnapshot(): WorldSnapshot {
    const full = this.world.snapshot()
    const [x0, y0, z0] = this.fixture.region.from
    const [x1, y1, z1] = this.fixture.region.to
    const blocks = new Map<`${number},${number},${number}`, BlockState>()
    for (const [key, b] of full.blocks) {
      const [x, y, z] = keyToPos(key)
      if (x < x0 || x > x1 || y < y0 || y > y1 || z < z0 || z > z1) continue
      blocks.set(key as `${number},${number},${number}`, b)
    }
    return { blocks, bounds: { x: [x0, x1], y: [y0, y1], z: [z0, z1] } }
  }
}
