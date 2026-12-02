# 26.3 の fixture

Java 版 26.3 の実機で撮った fixture の置き場です。採取系は tools/gt-oracle (docs/research/18 の O3・#449)。
1.21.1 の fixture (packages/sim/test/fixtures) とは別の物で、どちらも残します。

## 読む人へ

- 形式は 1.21.1 の fixture と同じで、`startGameTime` と `generated.oracle` と、入力の `place`・`break` だけが多い。
  - `startGameTime`: 0 以上の整数。tick t (t ≧ 0) の gameTime は `startGameTime + t` で、tick -1 は tick 0 と同じ
  - `generated.oracle.commit`: 採取系の commit (develop の 40 桁)。採取系の範囲は tools/gt-oracle/provenance.ts の CAPTURE_PATHS
- **同じ tick の入力は、`inputs` の並びのまま続けて入れた**。同じ tick では、コマンド (setblock・item・summon・kill) を use・place・break より先に書いてある。
- `place` と `break` は、プレイヤーの設置と破壊 (docs/vanilla の 04 §4.13・§4.14。#458)。
  - `{tick, pos, action: "place", block}`: pos は置いた先のマス、block は、置いた入力から戻った直後に読み直した状態 (26.3 の記録)。どれも「置けた手」で、断られた手は書いていない。**block も expect と同じく、エンジンに合わせて書き換えない**。
  - `{tick, pos, action: "break"}`: クリエイティブの偽プレイヤーで壊した記録。
  - 撮る側の欄 (押すマス・面・当たりの点・持ち物・向き・しゃがみと、照らした期待) は、定義 (tools/gt-oracle/definitions) の `hand` にある。
- tick の規約は tools/mc-harness/README.md と同じ (state[t] は tick t の全相の後、tick t の入力の直後)。比べているのは tick の境目の盤面だけで、tick の中の順は見ていない (R18 の O4・O5)。
- `description` は定義の文のままで、sim やハーネスについての文は古いことがある。`skipUntil`・`skipReason` は写していない (1.21.1 の TS の事情なので)。
- docs (読む用の Web) からはまだ引けない。`[実機 26.3: 名前]` の印は、今の生成器では 1.21.1 の置き場を引く。

## 合否に使えるか

| 判定 | いつ | 合否に |
|---|---|---|
| 同じ | 全 tick・全マスの字が 1.21.1 と同じ (材質も畳まない) | 使える |
| 版差 | 差があり、docs/vanilla の版差で説明できる | 使える |
| 相手なし | 1.21.1 の生成済みが無い | 使える |
| 採取系 (1.21.1 の側) | 差があり、1.21.1 のハーネスの誤りと分かった (26.3 の値は正しい) | 使える |
| 不明 | 差があり、まだ説明できない | **使えない** |
| 採取系 (26.3 の側) | 26.3 のオラクルの誤りと分かった | 置かない (直して撮り直す。置くと試験が落ちる) |

- 26.3 で差が出た名前は、判定によらず、1.21.1 の写しを合否に使わない。
- expect をエンジンに合わせて書き換えない。合わない時は、エンジンか docs/vanilla のメモを疑う。

## 仕分けの表

- 1 行が 1 本。足し方と撮り方は tools/gt-oracle/README.md「撮ってコミットする手順」。
- 群は docs/vanilla の V19 §6.6 の群 (A1 ほか)。相手の無い物は、優先度など見張る物の名前。
- 「1.21.1 との差」は tick ごとのマスの数で、差があれば最初の tick と座標と、差の列の印も書く。「TS の sim」は「相手なし」の行だけに当て、合わなければ「違う 10 (最初は tick 0 の 0,1,0・印 8138137c): 理由 (issue か docs/vanilla の節)」のように、違うマスの数 (材質は畳む)・最初の tick と座標・違いの列の印・理由を書く (TS は曲げない)。印は違い (tick・座標・左右の字) の列のハッシュで、置く道具が出す下書きの字を写す。どちらの欄も試験 (tools/gt-oracle/committed.test.ts) が数え直す。
- 置く・壊すを持つ行 (置けた place か、空気でない物を壊す break) は、TS の sim に当てず、「TS の sim」に「対象外 (place・break) a23a619ae6cf」のように書く (sim は置く・壊すを持たない)。12 桁は、定義 (撮る側の欄を含む) と、fixture の「比べる」欄から、どちらも description を除いた物の sha256 の先頭で、置く道具が出す下書きの字を写す。片方だけを書き換えると合わなくなる。**要約まで書き直した誤りは、ファイルだけでは気づけない。撮り直しの `--check` と、写した先のエンジンの毎 tick の一致で見る。**

| fixture | 群 | 1.21.1 との差 | 判定 | 理由 | TS の sim |
|---|---|---|---|---|---|
| attenuation-15-16.json | A1 | 0 | 同じ | — | — |
| comparator-compare.json | A1 | 0 | 同じ | — | — |
| comparator-nc-own-tick.json | A1 | 0 | 同じ | — | — |
| comparator-side-redstone-block.json | A1 | 0 | 同じ | — | — |
| comparator-side-reject.json | A1 | 0 | 同じ | — | — |
| comparator-side-retime.json | A1 | 0 | 同じ | — | — |
| comparator-subtract.json | A1 | 0 | 同じ | — | — |
| dust-block-repeater.json | A1 | 0 | 同じ | — | — |
| dust-cross-powering.json | A1 | 0 | 同じ | — | — |
| dust-line-powering.json | A1 | 0 | 同じ | — | — |
| dust-weak-source-mix.json | A1 | 0 | 同じ | — | — |
| instant-wire.json | A1 | 0 | 同じ | — | — |
| lamp-off-delay.json | A1 | 0 | 同じ | — | — |
| lever-wire-lamp.json | A1 | 0 | 同じ | — | — |
| pulse-2gt-repeater-d2.json | A1 | 0 | 同じ | — | — |
| pulse-gen.json | A1 | 0 | 同じ | — | — |
| redstone-block-static.json | A1 | 0 | 同じ | — | — |
| repeater-chain-off.json | A1 | 0 | 同じ | — | — |
| repeater-delay-1.json | A1 | 0 | 同じ | — | — |
| repeater-delay-2.json | A1 | 0 | 同じ | — | — |
| repeater-delay-3.json | A1 | 0 | 同じ | — | — |
| repeater-delay-4.json | A1 | 0 | 同じ | — | — |
| repeater-lock-memory.json | A1 | 0 | 同じ | — | — |
| repeater-lock.json | A1 | 0 | 同じ | — | — |
| repeater-nc-own-tick.json | A1 | 0 | 同じ | — | — |
| repeater-pulse-train-101.json | A1 | 0 | 同じ | — | — |
| short-pulse-repeater.json | A1 | 0 | 同じ | — | — |
| stone-button.json | A1 | 0 | 同じ | — | — |
| torch-chain-2.json | A1 | 0 | 同じ | — | — |
| hand-block-then-repeater.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) c6613a6f10ac |
| hand-break-lamp-source.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) e4eadb3ff7f5 |
| hand-break-restore.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) 61c49149ada0 |
| hand-lamp-off-first-wins.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) ae53e770bd42 |
| hand-look-sneak.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) fd4cea23deed |
| hand-order-lamp-first.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) 137eb795d0aa |
| hand-order-repeater-first.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) 5580daca88de |
| hand-place-order-a.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) 08f1a92fa55c |
| hand-place-order-b.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) d3b6c84c1bc4 |
| hand-repeater-ring.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) a1b610794ff8 |
| hand-repeater-then-block.json | 置く・壊す | — | 相手なし | 定義は #460 の方針 §7 (2026-12-01) | 対象外 (place・break) 776b3661c066 |
| priority-face-to-face.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-off-vs-self-off.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-on-vs-button.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-on-vs-lamp.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-on-vs-self-off-lock.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-series-vs-self-off.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| priority-side-lock.json | 優先度 | — | 相手なし | 定義は #449 のコメント (2026-11-30) | 一致 |
| repeater-locked-front-update.json | locked の前方更新 | — | 相手なし | 定義は #449 のコメント (2026-12-01) | 違う 10 (最初は tick 0 の 0,1,0・印 8138137c): 理由は 2 つ。tick 0〜5 の locked (6 マス) は、実機は形状更新でしか直さないので初めの true が残り、TS は近隣更新で数え直して false にする (V07 §5.1)。tick 10・11 のランプ 2 つ (4 マス) は、locked だけが変わった時の前方更新 (V07 §4.12) を TS が出さない (#449) |
