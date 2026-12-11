# redstone-sim

Minecraft のレッドストーン回路をブラウザ上で**シミュレーションする**スタンドアロン
プロジェクト。回路エディタ + Tick 駆動のシミュレーションエンジン + 3D ビューアを
組み合わせ、実際の Minecraft に近い挙動を目指して作り込んでいくための土台。

## 構成（npm workspaces モノレポ）

```
redstone-sim/
├── packages/
│   ├── sim/      @redstone/sim     — Tick 駆動のシミュレーションエンジン（外部依存なし）
│   ├── editor/   @redstone/editor  — 単一 Y 層の回路エディタ（配置/削除/undo/wire 接続）
│   └── viewer/   @redstone/viewer  — deepslate + WebGL の 3D/トップダウンビューア
└── app/          フロントエンド（Vite + React + Tailwind v4）
    ├── src/
    │   ├── EditorPage.tsx  編集 ⇄ シミュレーションの単一画面 UI
    │   ├── nbtIO.ts        バニラ構造 NBT の入出力（deepslate）
    │   ├── mcAssets.ts     パレットアイコン用 mcmeta ベース URL
    │   └── App.tsx / main.tsx / index.css
    ├── public/
    │   └── resourcepack/   Mk.2 カスタムテクスチャ（無い場合は mcmeta CDN にフォールバック）
    └── scripts/genLocalModels.js  resourcepack → bundle.json 生成（dev / build のたびに作る。git 管理外）
```

`app` は `packages/*` を Vite alias / tsconfig paths でソース直参照する（ビルド不要・HMR 有効）。

## 対応ブロック

| 分類 | ブロック |
|---|---|
| 入力 | レバー / ボタン（石・木）/ 感圧板（石・木・重量式 軽・重）/ ターゲット |
| 伝送 | ワイヤー / トーチ（床・壁）/ リピーター（遅延 1–4）/ コンパレーター（比較・差引）|
| 出力・機構 | ランプ / 音符ブロック / ピストン（通常・粘着）/ オブザーバー / レッドストーンブロック |
| ブロック | 固体ブロック / スライム / ハチミツ |
| レール | レール / パワードレール / アクティベーターレール / ディテクターレール |
| 物流 | コンテナ / ホッパー / ドロッパー |

**非対応**（[スコープ方針](docs/research/13_scope-policy.md)）: トロッコ・モブ・アイテムエンティティ等の
エンティティ全般、ブロックの支持要件（浮いたままになる）、音の再生。
レールは敷けますがトロッコは走りません（レッドストーン素子としての側面のみ実装）。

回路は編集モードで組み立て、▶ START でシミュレーションモードに切り替えて Tick を進める。
バニラ構造 NBT（`.nbt`）の読み込み・書き出しに対応。

## コマンド

```bash
npm install          # ルートで一度（全 workspace を解決）
npm run dev          # 開発サーバ（app）
npm run build        # 本番ビルド（tsc -b && vite build）
npm run lint         # ESLint（app）
npm test             # sim / editor のユニットテスト（vitest）
npm run typecheck    # packages の型チェック
```

## 読解メモを引く (CLI と AI 向けの索引)

docs/vanilla (26.3 の読解メモ 21 本) と docs/research 17〜19 は、節ごとに引ける。
md からその場で索引を作るので、ビルドは要らない (約 1 秒)。

```bash
npm run docs:search -- リピーター ロック        # 語で探す (節の ID・見出し・file:line・抜粋)
npm run docs:search -- --id v07/4.3            # 節の本文 (下の節も含む)。v07 ならメモの見出しの一覧
npm run docs:search -- --id v07 --full         # メモの全文 (v07/0 は前置きだけ)
npm run docs:search -- --block repeater        # ブロック ID・和名 → クラス → 節
npm run docs:search -- --class RepeaterBlock   # クラス → 節 (00 の網羅表の担当欄)
npm run docs:search -- --fixture piston-basic  # fixture → 節
npm run docs:search -- --mark need ピストン     # 印で絞る (--doc v13 でメモで絞る)
npm run --silent docs:search -- --json --block repeater   # JSON で受ける
```

- 節の ID は「メモの番号 + 見出しの番号」(`v07/4.3` = docs/vanilla/07 の §4.3)。一覧は `tools/docs-index/section-ids.txt`
- `--block` の表 (`tools/docs-index/blocks.json`) はレッドストーン部品だけ。表に無いブロックは「表に無い」と返る
  (メモに記述が無いという意味ではない。その時は語で探す)
- `npm run docs:index` は、読む用の Web (`npm run dev:docs`) のデータと AI 向けの索引
  (`docs-web/public/data/ai/` の `sections.jsonl`・`by-class.json`・`by-fixture.json`・`by-block.json`・`README.md`) を出す。
  生成物は追跡しない。PR のプレビューでは `/docs/data/ai/` から取れる

## ブランチ運用とデプロイ

| ブランチ | 役割 | URL（push で自動更新） |
|---|---|---|
| `main` | 正式リリース（本番） | https://rdsim.com （= redstone-sim.pages.dev） |
| `develop` | 日常の開発（デフォルトブランチ） | https://develop.redstone-sim.pages.dev |
| `<issue番号>-<topic>` | feature ブランチ → develop へ PR | `https://pr-<N>.redstone-sim.pages.dev`（PR 作成/更新時） |

- 流れ: feature ブランチ → PR → develop にマージ → リリース時に develop → main
- 自動化: push は `.github/workflows/deploy.yml`、PR プレビュー（クローズで自動削除）は
  `.github/workflows/pr-preview.yml`。手動デプロイは `app` で `npm run deploy`
- 必要な secrets（未設定の間はスキップされる）: `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`
  （権限「アカウント / Cloudflare Pages / 編集」。発行手順は issue #4 参照）

## クレジット・著作権

**非公式ツールです。** Mojang / Microsoft とは関係がありません。無料で提供します。
運用方針は [docs/ip-policy.md](docs/ip-policy.md)、規約の一次資料の調査は
[docs/research/03_legal-decompile.md](docs/research/03_legal-decompile.md) にあります。

`app/public/resourcepack/` のテクスチャは **MK.2 Redstone**（by Kyouju and Nisai）を
利用しています。詳細は `app/public/resourcepack/credit.md` を参照。リソースパックが
無い場合はバニラテクスチャ（[misode/mcmeta](https://github.com/misode/mcmeta)）に
自動フォールバックします。

> 同梱は**作者の了解のもと**で行っています (作者はプロジェクト所有者の知人)。

トレース出力の記法 ([docs/research/08_trace-notation.md](docs/research/08_trace-notation.md)) は、
Frouts, "ArcFrout"（赤石基礎論） — <https://enokilovin.github.io/ArcFrout> の赤石記述法を
本プロジェクト向けに要約・適応したものです (ライセンス: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/))。
仕様の調査でも同資料を参照しています ([docs/research/01_sources.md](docs/research/01_sources.md) §4)。
