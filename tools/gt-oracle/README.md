# gt-oracle: 26.3 の実機オラクル (#439)

Java 版 26.3 の GameTestServer をプロセス内で立て、fixture の定義を置いて tick ごとの正解を撮る道具。
docs/research/18 (以下 R18) の案 (c) の土台 (§6.2 の O1) である。

- ゲームのコードを書き換えない。Mod・Mixin・Java agent・ローダーは使わない。
  自前の起動コードが、公開の入口 (TestFunctionLoader.registerLoader・GameTestMainUtil.runGameTestServer) を呼ぶだけである (R18 §4.1)。
- 今の 1.21.1 のハーネス (tools/mc-harness) とは別物で、置き換えない。1.21.1 の fixture はそのまま残る (R18 §6.1)。
- CI では動かさない。手元で、EULA に同意した人が回す。

## 使い方

```bash
# Minecraft の EULA (https://aka.ms/MinecraftEULA) に同意したうえで
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh            # 縦切りの 2 本を撮る
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --twice    # 2 回撮って (2 回目は逆の順)、結果が一致するかも見る
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --solo     # 1 本ずつ別の起動で撮る (予約の列を置く時に要る)
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh lamp-off-delay   # 名前を指定して撮る
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --dir tools/gt-oracle/work/x   # そのフォルダの定義を全部撮る (置けない)
```

- 撮った物を conformance/ に置くのは、下の「撮ってコミットする手順」。
- 要る物: Docker・Node (npm ci 済み)・unzip・ネットワーク (jar の取得だけ)。Java はシステムに要らない。
- `GT_ORACLE_ACCEPT_EULA=true` が無いと、run.sh も起動コードも何もせずに止まる (終了コード 2)。
- 定義の名前は `tools/gt-oracle/definitions/` → `tools/mc-harness/fixtures/` の順に探す。O1 で写していない入力を持つ定義は、起動する前に止まる (下の「撮れるもの」)。
- `--dir <フォルダ>` は、リポに置かない定義 (乱数など) を撮るための物で、そのフォルダの定義だけを使う (リポの定義は探さない)。出どころに「--dir で撮った」が残り、conformance には置けない。

| 環境変数 | 既定 | 中身 |
|---|---|---|
| `GT_ORACLE_ACCEPT_EULA` | (なし) | `true` で EULA に同意したことを示す。必須 |
| `GT_ORACLE_MC_VERSION` | `26.3` | 撮る版。jar から読んだ版がこれと違えば起動コードが止まる |
| `GT_ORACLE_IMAGE` | run.sh の `DEFAULT_IMAGE` (digest で固定した `eclipse-temurin:25-jdk`) | Java 25 の公開イメージ。替えた run は conformance に置けない |
| `GT_ORACLE_SERVER_JAR` | (なし) | 手元のサーバ jar。sha1 が合えば落とさずに写す |

WSL の docker は credsStore のせいで公開イメージの pull に失敗することがある。run.sh はイメージが無いとき、空の `DOCKER_CONFIG` で取る。

## 流れ

| 段 | ファイル | 中身 |
|---|---|---|
| 0. 出どころ | `provenance.ts` | 採取系の commit・日時・イメージを**最初に 1 回だけ**決め、run のフォルダごとに `provenance.json` に書く。後の段は読むだけ |
| 1. jar | `fetch-jar.ts` | 26.3 のサーバ jar を、定数で持つ sha1 と照らす (無い時だけ version manifest から取る)。bundler の本体 jar と 39 個のライブラリは、jar の中の一覧の sha256 と毎回照らし、違えば展開し直す |
| 2. データパック | `gen-datapack.ts` | pack.mcmeta (版は jar の pack_version)・test_environment (ゲームルール)・test_instance (Java のテスト関数を 1 本呼ぶ) と、撮る定義の計画 (plan.json) を作る |
| 3. ビルド | `run.sh` | Docker の中で `javac --release 25` する。クラスパスは本体 jar とライブラリ |
| 4. 撮る | `java/gtoracle/` | `OracleMain`: 版の検出 → ローダーの登録 (Bootstrap より前) → GameTestServer の起動。`Driver`: 毎 tick 1 回呼ばれる状態機械。`Inputs`: 入力。`Queues`: 予約の列 |
| 5. 写す | `to-fixture.ts` | 結果の JSON を今の fixture の形式に写す。settle 照合と expect の作り方は generate.ts の関数をそのまま使う。予約の列が正解として使えるか (tick -1 が空・読み残しが無い・背後で番号を使う物が無い・続き方) も、ここで確かめる |
| 置く・壊す | `hand.ts` | 置く・壊すの定義の形の検査・記録と期待の照らし・engine へ写す形 (撮る側の欄を外す)。2・5・7 と見張りが呼ぶ |
| 6. 比べる | `compare.ts` | 1.21.1 の生成済み (packages/sim/test/fixtures) と tick ごとの盤面を**畳まずに**比べ、差を「tick・座標・期待・実際」で出す。`--same` で 2 回の結果を比べる |
| 7. 置く | `place-fixture.ts` | 2 回の結果を確かめて `conformance/<版>/` に書く (run.sh からは呼ばない) |
| 見張り | `committed.ts` | コミットした fixture と仕分けの表を、実機なしで確かめる (CI) |
| 乱数の手順 | `from-engine.ts` | redstone-engine の `rse gen` の手順を定義へ写す。撮った run から、期待を埋めた定義も書く (下の「engine の手順から写す」。採取系ではない) |

1 本の fixture の中の流れ (`Driver`。1 行が 1 回の呼び出し):

1. 掃除: 範囲と余白 (横 8・縦 6) を無更新で空気にし、その範囲の予約 tick とブロックイベントを消し、エンティティを消す。範囲のチャンクを強制読み込みにする
2. チャンクが tick される状態になるまで待つ
3. 置く: /setblock の strict と同じフラグで置く (形状更新・設置フック・近隣更新なし)。全ブロックに、自分自身を送り元とする近隣更新を 1 回ずつ配る (今のハーネスの `fx_settle`)。コンテナの中身を入れたら、もう一度配る
4. 8 tick 待つ
5. tick -1 を撮る (settle 照合に使う) → tick 0 の入力 → tick 0 を撮る
6. tick t の入力 → tick t を撮る (t = 1 から ticks まで)
7. 結果を書き出して、もう一度掃除する。1 本の中で例外が出たら、記録して次の 1 本へ進む。次の 1 本は、掃除から 61 tick たってから始める

5 と 6 では、盤面を読んだ直後に予約の列も読む。予約順のカウンターは読むと 1 進むので、tick -1 の列の前と、最後の tick の列の後の 2 回だけ読む。

## 1 tick の中で撮る位置

GameTest の tick は、全ディメンションの tick と接続の tick の後に回る (R18 §3.1・§4.2)。
入力はテスト関数の毎 tick の呼び出しの中で入れ、同じ呼び出しの中で範囲を読む。
よって fixture の規約「state[t] は tick t の全相の後、tick t の入力の直後」(tools/mc-harness/README.md「tick 規約」) と同じ位置で撮れ、expect をそのまま比べられる。

## 撮れるもの (O1 の範囲)

| 種類 | 扱い |
|---|---|
| ブロック状態 | 範囲を毎 tick 読む。空気は持たない |
| `use` | 偽の ServerPlayer (GameTestHelper.makeMockServerPlayer。世界には入れない) から、ServerPlayerGameMode.useItemOn を呼ぶ。当たりはブロックの中心・上の面、手は空 (R18 §4.4)。結果の種類 (Success・Pass など) を記録する。狙いを外さないので、何も起きなくても失敗にしない (素手の鉄のドアは Pass が正しい) |
| `place`・`break` | プレイヤーの設置と破壊 (docs/vanilla の 04 §4.13・§4.14)。下の「置く・壊すの定義」 |
| `setblock`・`summon`・`kill`・`item` | 今のハーネスと同じコマンドの文字列を、Commands.performPrefixedCommand で実行する。失敗したら失敗にする |
| コンテナの中身 (`items`) | /item replace で入れる (今と同じ) |
| まだ写していない (起動前に止める) | `step`・`container`・`tp`・`lectern`、書見台の本、レバーとボタンの `setblock` (今のハーネスは支えブロックの隣にも更新を足している #290。写し方は O2)、`trustAuthored` と見えない状態の注入 (O4) |

## 置く・壊すの定義

定義の `inputs` は、置く・壊すに、撮る側だけの欄 `hand` を持つ。fixture には `hand` を外した残りだけを書く (#458)。

```json
{"tick": 0, "pos": [3, 1, 3], "action": "place", "block": "repeater[delay=1,facing=west,locked=false,powered=false]",
 "hand": {"on": [3, 0, 3], "face": "up", "item": "repeater", "yaw": -90}}
{"tick": 0, "pos": [3, 2, 3], "action": "place", "hand": {"on": [3, 1, 3], "face": "up", "item": "redstone", "sneak": true, "result": "Fail"}}
{"tick": 2, "pos": [2, 1, 3], "action": "break"}
{"tick": 4, "pos": [6, 1, 6], "action": "break", "hand": {"before": "air"}}
```

| 欄 | 既定 | 中身 |
|---|---|---|
| `pos` (place) | 必須 | 置いた先のマス (期待)。`on` か、`on` の面の先 |
| `block` (place) | 断られる時だけ無し | 置いた直後に読み直した状態 (期待)。書いたプロパティだけを照らす。置き場に入れる物は全部書く |
| `hand.on`・`hand.face`・`hand.item` | 必須 | 押すマス・押す面 (6 方向の名前)・利き手のアイテム (名前空間なし・1 個。成分は付けられない) |
| `hand.hit` | 面の中心 | 当たりの点 (押すマスの中の位置。0〜1 の数 3 つ)。押すマスが立方体でなければ、輪郭の上の点を書く (輪郭に乗っているかは見ない) |
| `hand.yaw`・`hand.pitch` | 0・0 | 体と頭の向き。0 = 南・90 = 西・180 = 北・-90 = 東 |
| `hand.sneak` | false | しゃがむか。押すマスが「使う」に反応する物 (レバー・リピーター・十字のダストほか) なら要る |
| `hand.result` (place) | Success | 期待する戻りの種類。Success・Fail・Pass・any (any は手元だけ) |
| `hand.before` (break) | 空気でないこと | 壊す前の状態 (期待)。空気を壊すなら `air` と書く。any は手元だけ |
| `hand.mode` (break) | creative | 壊す人のモード。survival は手元の調べだけ (掘り終わりの瞬間だけを通る) |

- 置くのは、use と同じ入口を、ブロックのアイテムを持たせた別の偽プレイヤー (サバイバル) から呼ぶ。壊すのは、破壊の入口を直に呼ぶ (手は空)。
  体と頭の向きとしゃがみは毎回入れ、手としゃがみは終わったら戻す。
- 記録と期待が違えば、写さずに失敗にする (`inputMismatch`)。戻りの Success だけでは、押したブロックの「使う」が先に効いた時・手の物を取り込んだ時と分けられないので、手が空になったことと、置いた先が変わったことも見る。壊す側は、壊した人のモードと、空気でない物が変わったことも見る (水と溶岩は、壊しても何も変わらない)。前か後の状態の記録が無い時も失敗にする。
- 形の誤りは、起動する前に止まる (`handProblems`。place か break を持つ定義の `inputs` は tick の昇順)。
- 撮れない物: 看板 (編集の画面を開くのに接続が要る)・足場・睡蓮と蛙の卵・粉雪のバケツ・置いた瞬間に別の物になる物 (電源の隣の TNT ほか)・水と溶岩を壊す手 (実機では狙えない)。
- しゃがまずにレッドストーン鉱石を押す手は書かない (「使う」が鉱石を点けたうえで設置へ進み、点いたことが入力に残らない。しゃがませる)。
- 断られた place は fixture に書かない。断られても予約か乱数が残る物 (サンゴブロック・伸びる植物の先端・dirt_path。04 §4.15) は、この形では写せないので、断られる期待の定義を置き場に入れられない。断られる place と空気を壊す break だけの定義も入れられない (fixture では、置く・壊すを何も見ていない)。

## engine の手順から写す (from-engine.ts)

redstone-engine の `rse gen` が出す乱数の手順を、この道具の定義へ写す (#458)。手順の形と呼ぶ形の約束は、redstone-engine の docs/random-circuits.md §1 が正である。
26.3 と engine の突き合わせ (束の流し方・`rse gen check`・縮め方) も、そちらに書いてある。

```bash
npx tsx tools/gt-oracle/from-engine.ts <手順のフォルダ> <定義のフォルダ>                    # 写す
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --dir <定義のフォルダ>                   # 撮る (置き場には置けない)
npx tsx tools/gt-oracle/from-engine.ts --fill <run のフォルダ> <定義のフォルダ> [名前 ...]   # 期待を埋める
```

**写す** (1 つ目の形): 手順 1 本を `<定義のフォルダ>/<名前>.json` に写す。定義のフォルダが無ければ作り、同じ名前の定義は書き直す (流し直しで止まらないため。replay.ts は定義のフォルダを先に作ってから呼ぶ)。写さなかった本と手順の無い名前の前の定義は消さない。手順か道具を変えて流し直す時は、空の定義のフォルダへ写す (replay.ts なら束を作り直す。`<束>/F` も残るため)。
手順の欄は `name`・`description`・`ticks`・`region`・`blocks`・`inputs` の 6 つだけで、写した定義はこれに `mcVersion: "26.3"` を足した物である。name の形と ticks の値は見ない (縮める台本が `-cut`・`-full`・`-rN-M` の名前と短い ticks を渡す)。
use はそのまま、break には `hand: {"before": "any"}` を足す。place には次の表で `hand` を足し、`block` を書き直す。どの place も `sneak: true` (engine の置く入力は「使う」の段を持たないので、飛ばす方が同じ意味になる)・`result: "any"` で、`pitch` と `hit` は書かない (0 と面の中心)。

| 置いた先の状態 | 押すマス・面 | 持ち物 | yaw | 定義の `block` |
|---|---|---|---|---|
| redstone_wire・redstone_lamp・redstone_block・stone・copper_bulb | 真下・上の面 | redstone (ダスト)・同じ名前 | 0 | 名前だけ |
| repeater・comparator | 真下・上の面 | 同じ名前 | facing の逆 | 名前と facing |
| lever・stone_button・oak_button の floor | 真下・上の面 | 同じ名前 | facing | 名前・face・facing |
| 同 ceiling | 真上・下の面 | 同じ名前 | facing | 同 |
| 同 wall | facing の逆の隣・facing の面 | 同じ名前 | 0 (効かない) | 同 |

- 読み直しで決まる値 (`lit`・`locked`・ダストの形と `power`・銅の電球の `powered`) は読まずに落とす。
- 次のどれかを持つ手順は、その 1 本を写さず、標準エラーに `名前: 理由` を 1 行ずつ出して、残りを写す: 表に無いブロック・`delay` が 1 でない・`mode` が compare でない・レバーとボタンと 2 つのダイオードの `powered` が true (どれもアイテムで置いた直後にはならない)・use・place・break でない入力・手順に無いはずの欄・name がファイルの名前と違う・撮る前の形の検査 (`unsupported`) で止まる物。標準出力には、写した本数と理由ごとの本数を出す。
- 終了コード: 0 = 全部写した・1 = 写さなかった本がある・2 = 引数の誤り (何も書かない)。
- 写した後の誤り (支えの無いレバーが別の面に付くなど) は、撮る時の失敗の条件で止まる。押すマスが空気でないこと・押す面が頑丈なことは、手順を出す `rse gen` が受け持つ。

**期待を埋める** (2 つ目の形。`--fill`): 撮った run から、place の `result` を Success に、`block` を読み直した状態の全部の値に、break の `before` を壊す前の状態の全部の値にした定義を書く。use とコマンド、`hand` のほかの欄はそのまま。
`rse gen` で見つけた回路を置き場に入れる時と、手で書いた定義を埋める時に使う。

- run の中の 1 本でも、撮れていない・記録が定義の期待と違う・**断られた place がある**・**use の戻りが Success でない** (place-fixture.ts の USE_RESULTS に名指しの無い物。乱数の手順に多い)・同じ名前の定義がもうある時は、何も書かずに止まる (終了コード 1)。名前を渡せば、その本だけを埋める。
- 乱数の手順の多くは、26.3 に断られる手を持つ (断りは、手順と記録の対を `rse gen check` で比べて見る)。置き場の fixture は断られた place を書かないので、置き場に入れる回路は、断られた place と、何も起きない use (戻りが Pass) を定義から落としてから撮り直し、その run を埋める。縮めた手順 (random-circuits.md §8) では、何も起きない use はふつう落ちている。何も起きないこと自体を見る use を残すなら、定義の名前を置き場の名前に付け直し、その名前で USE_RESULTS に名指ししてから撮り直す。
- 断られる手でだけ割れる誤り (`rse gen check` の (イ) だけで割れる物) は、置き場の fixture では見られない。engine の単体試験と、`result: "Fail"` を書いた手書きの定義で持つ。
- 埋めた定義を置き場に入れる手順は、下の「撮ってコミットする手順」のとおり (名前と description を付け直し、`tools/gt-oracle/definitions/` に置いて撮り直す)。
- 盤面を変えない手 (空気の break など) と定義の hand は、撮り直しの `--check` にもエンジンにも見えない。だから試験で名指しする (hand-fixtures.test.ts の入力の列の形)。`hand-` で始まる名前で置くなら、hand-fixtures.test.ts の本数 (11) と入力の列の名指しも直す。

## 出力 (どれも `tools/gt-oracle/work/` の下。コミットしない)

```
work/jars/26.3/          server.jar・本体 jar・libs/ (39 個)・version.json・fetched.json
work/classes/26.3/       起動コードの class
work/runs/<日時>-provenance.json   run.sh が最初に決めた出どころ
work/runs/<日時>-a/
  provenance.json        同じ出どころに、起動ごとの番号 (runId) を足した物
  plan.json              撮った定義と時間の上限
  packs/gt_oracle/       データパック
  server.log             サーバのログ全部
  results/<名前>.json    1 本の結果 (tick ごとのブロックと予約の列 (queue・levelTicks・packedTicks)・カウンターの両端 (counterStart・counterEnd)・入力の効き方・gameTime・所要時間・失敗)
  results/_run.json      1 回の結果 (版・起動と撮るのにかかった時間・効いている機能フラグ・ゲームルール)
  fixtures/<名前>.json   今の fixture の形式 (mcVersion・generated.oracle・startGameTime・queue・orderTotal つき)
  compare.md             1.21.1 の expect との差
```

`--solo` で撮った run は `work/runs/<日時>-solo/<名前>/` にある。

`work/` の fixture は手元で見るための物で、コミットしない。コミットする物は `conformance/26.3/` に置く (下の手順)。
fixture に足した欄は次のとおり。今の runner は読まない。

- `mcVersion`・`generated.mc`: jar から読んだ版
- `generated.carpet`: `none`
- `generated.oracle`: 採取系の名前・採取系の commit・DataVersion。commit は、採取系のファイル (provenance.ts の CAPTURE_PATHS) を develop で最後に変えた 40 桁で、置けない run では後ろに `-dirty` が付く
- `startGameTime`: 0 以上の整数。tick t (t ≧ 0) の gameTime は `startGameTime + t` で、tick -1 は tick 0 と同じ (R18 §7.2)
- `queue`・`orderTotal`: 予約の列と、使った番号の数 (読み方は conformance/26.3/README.md)。`work/` の fixture は、一覧に無い名前も、流体のある物も、いつも持つ。queue を読まない実行器に当てる時は、読む側で 2 つを外す

同じ tick の入力は、`inputs` の並びのまま続けて入れる。定義では、同じ tick のコマンド (setblock・item・summon・kill) を use・place・break より先に書く
(redstone-engine はコマンドを先に並べ替えるので、逆に書くと撮った順と違って回る。見張りが断る)。
skipUntil・skipReason は写さない。

## 撮ってコミットする手順

採取系 (道具と起動コード) が develop に入ってから撮る。squash でマージして枝を消すので、枝の commit を書くと develop から辿れなくなるためである。

```bash
# 1. develop から枝を切る (採取系を直した枝では撮らない)
#    --no-track が無いと、枝の上流が develop になり、次の push で develop に直に書く形を勧められる
git fetch origin && git switch --no-track -c <枝> origin/develop && npm ci
#    26.3 だけの定義 (gt-oracle.test.ts の ONLY_26_3 への名指しと一緒に) と、見張りの下限などは、撮る前に commit する
#    予約の列 (queue) を持たせる名前も、撮る前に committed.ts の一覧 (QUEUE_NAMES) に足して commit する

# 2. EULA に同意したうえで、2 回撮る。置いてある物は、いつも全部を一緒に撮る (新しい名前はその後ろに足す)
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --twice \
  $(cd conformance/26.3 && ls | sed -n 's/\.json$//p') <新しい名前 ...>
#    予約の列を書く物 (新しく置く・足す・上書きする) は、1 本ずつでも撮る
GT_ORACLE_ACCEPT_EULA=true tools/gt-oracle/run.sh --solo <予約の列を書く名前 ...>

# 3. 置く。仕分けの表に足す行も出る (群・判定・理由は人が書く)。--solo は、予約の列を書く時だけ
npx tsx tools/gt-oracle/place-fixture.ts \
  --run tools/gt-oracle/work/runs/<日時>-a --same tools/gt-oracle/work/runs/<日時>-b \
  --solo tools/gt-oracle/work/runs/<日時>-solo

# 4. 表の行を conformance/26.3/README.md に足し (最初に置く時は「今は 1 本も無い」の行を消す)、試験を通す。
#    撮った物として撮った後に commit するのは、conformance/26.3/ だけ
npx vitest run tools/gt-oracle tools/repo-size.test.ts tools/ip-hygiene.test.ts
```

- 置く道具は、次のどれかなら**何も書かずに**止まる (終了コード 1)。
  - 2 つの run が別の起動でない・計画 (定義) が違う・2 回目の並びが 1 回目のちょうど逆でない・今の定義と違う・2 回の結果 (予約の列と番号の合計を含む) が違う・失敗がある
  - 予約の列が正解として使えない (tick -1 が空でない・読み残しや未展開の予約がある・背後で番号を使う物がある・続き方が崩れている・結果に欄が無い)。予約の列を持たない物でも見る
  - 前の 1 本の最後の tick から、次の 1 本を置くまでが 61 gt より短い
  - 予約の列を書くのに、1 本だけで撮った結果が無いか、まとめて撮った物と同じでない (採取系・定義・盤面・入力の効き方・予約の列・番号の合計)
  - 予約の列を足すだけのはずの物で、ほかの「比べる」欄が置いてある物と違う
  - 一覧 (QUEUE_NAMES) にあるのに、撮っていない名前がある (綴りの間違いほか)
  - 入力の数か並びが定義と違う・gameTime が 1 ずつ続かない・use が Success でない (正しい物は USE_RESULTS に名指しする)・置く・壊すの記録が期待と違う
  - 結果の字と、blocks に expect を積んだ盤面が、畳まずに全マス同じでない (expect は材質を畳んで差を取るので、石 → 白い羊毛のような替わりは expect に載らない)
  - 採取系の中身が origin/develop と違う・撮った時と今で違う・作業ツリーに未コミットの変更がある (conformance/26.3 を除く。.gitignore に当たる定義と java も数える)・浅い clone・@redstone/sim が別の checkout を指す・イメージを替えた・`--dir` で撮った
  - 見張り (`committed.ts`) の規則で落ちる (定義の blocks に同じ座標が 2 つある・place の block が全部のプロパティでない、など)
  - 置いてある物を 1 本でも撮っていない・置いてある物と違う (確かめたうえで上書きする時だけ `--replace`)・コミットした物が手元に無い
- **撮り直しの確かめ**は `--check` (`--solo` は付けない)。何も書かず、同じなら終了コード 0、違えば差を出して 1。顔ぶれは、手元の置き場とコミットした物の和で見る。
- 撮り直しても同じなら、ファイルを書き換えない。比べないのは、毎回変わる `generated.at`・`startGameTime` と、採取系を変えた時だけ変わる `generated.oracle.commit` である。
- **description だけを直した時**は、撮らずに `npx tsx tools/gt-oracle/place-fixture.ts --sync-text` で定義に合わせる (EULA も Docker も要らない)。定義の description を 1 字でも変えると見張りが落ちるので、この動きを同じ PR に入れる。置いてある物が無ければ、終了コード 1 で止まる。
- EULA の印を付けて撮るのは、同意した人の手元だけである。CI は、コミットした物を見張るだけで、jar も取らない。

## 落とし穴と対処

R18 §4.5 の表のうち O1 に要る物と、動かして見つけた物。

| 落とし穴 | 対処 |
|---|---|
| ローダーの登録が遅いと、テスト関数が無い | `OracleMain` の先頭で登録する。ResourceKey もローダーが呼ばれてから作り、Bootstrap より前にゲームのクラスの初期化を起こさない |
| 同じ tick の処理の順が決まらない (runAtTickTime の登録表は順を持たない) | 毎 tick の処理を 1 つにまとめ、GameTestSequence.thenExecuteFor の毎 tick の呼び出しに載せる |
| fixture の場所が tick されない | 範囲のチャンクを強制読み込みにし、tick される状態になってから置く |
| テストの位置が乱数 (±14,999,992) | 回路はテストの構造物に置かず、fixture の絶対座標に置く (ダストの更新先の集合の順は絶対座標で決まる。docs/research/09) |
| 既定のゲームルール | テスト環境で advance_time・advance_weather・spawn_mobs・spawn_monsters を false、random_tick_speed と fire_spread_radius_around_player を 0 にする。効いた値を `_run.json` に書く |
| gameTime の位相 | tick -1 を撮った時点の gameTime を `startGameTime` に書く |
| EULA | `GT_ORACLE_ACCEPT_EULA=true` が無いと、run.sh も起動コードも止まる |
| 版ごとの API の揺れ | jar から読んだ版が `GT_ORACLE_MC_VERSION` と違えば止まる。版を上げるときは縦切りの 2 本で確かめる |
| redstone_experiments が入るとダストの更新順が変わる | GameTestServer は全部のデータパックを有効にして起動するので、効いている機能フラグを最初の tick で読む。redstone_experiments があれば止まる。実測では `trade_rebalance` と `vanilla` だけだった |
| 入力の写し方を誤ったまま進むと、「何も起きない」系列を正解として書く | コマンドが失敗したら、その 1 本を失敗にする。use は狙いを外さないので、結果の種類を記録するだけにする |
| **[実測] tick が全速で回るので、チャンクの待ちを tick の数で測れない** | GameTestServer は tick の間を待たない。チャンクの生成は別スレッドで壁時計で進むので、待ちの間に約 3,000 tick 進んだ。待ちの上限は時間 (60 秒) で決め、tick の予算は大きくとる |
| **[実測] bind mount の上のワールドは、終了時のチャンクの保存に 10 秒かかる** | ワールドはコンテナの tmpfs に作って捨てる。全体が 17 秒から 7 秒になった |
| **[実測] トーチの消灯の記録が、同じ座標のトーチを持つ次の 1 本へ持ち越される** | 記録はワールドごとに残り、掃除では消せない (docs/vanilla/08 §4.1.5)。1 本ごとに 61 tick あけ、置く道具が結果から間を確かめる。逆順の 2 回でも気づけない並びがある (repeater-clock → torch-burnout → rs-torch-latch は、間が無いと正順と逆順が同じで、1 本だけの時と違った) |
| **[実測] 初めの盤面に書くと、tick -1 に予約が残る物がある** | 溶岩 (残り 22)・ソウルサンドの真上の水源 (残り 12)。実機の正しい挙動だが、読む側が再現できないので置けない。tick 0 以降の入力で置く (動かす) |
| **[実測] ネットワークなしのコンテナでは、自分のホスト名を引けずに起動ログへ例外が出る** | `--hostname localhost` で起動する |

## 実測 (2026-11-27・WSL2・`run.sh --twice` を 3 回)

| 項目 | 値 |
|---|---|
| javac | 1.5〜1.6 秒 |
| 起動 (main の先頭からテスト関数の最初の呼び出しまで) | 5.8〜6.6 秒 |
| 撮る (2 本) | 0.5〜0.6 秒。ほとんどが最初のチャンクの待ちで、2 本目 (18 tick) は 17〜24 ms |
| コンテナ全体 (起動から終了まで) | 7.0〜7.8 秒 |
| run.sh --twice の全体 | 20.5〜21.8 秒 |
| 1.21.1 の expect との差 | lever-wire-lamp・lamp-off-delay とも無い |
| 2 回の一致 | 一致 (tick ごとのブロックと入力の効き方) |

参考に、今のハーネスの定義 134 本のうち O1 の入力の範囲に入る 130 本も `--twice` で撮った (26.3 の fixture はコミットしていない)。

| 項目 | 値 |
|---|---|
| 撮る (130 本・3,393 tick) | 1.8〜1.9 秒。R18 §5 の推定 (134 本で 1 分程度) より 1 桁速い |
| 起動・コンテナ全体 | 6.1〜6.2 秒・8.8 秒 |
| 1.21.1 の expect との差 | 130 本とも無い (canonicalize する前の expect の文字列でも同じ) |
| 2 回の一致 | 一致 |
| 入力の効き方 | use 184 (Success 182・Pass 2)・setblock 123・item 15・summon 4・kill 3。Pass の 2 件は素手で鉄のドアと鉄のトラップドアを使う door-desync と trapdoor-desync で、1.21.1 の expect とも合う |
| 外した 4 本 | pressure-plate-stone・pressure-plate-wood (step)、lever-support-break・shulker-box-conductor (レバーかボタンの setblock と trustAuthored)。撮った 130 本の setblock 123 件では、tick の境界の盤面に差が出なかった。R18 §8 が予想した /setblock の後始末の版差がどこまで盤面に出るかは、O2・O3 で外した側も撮って確かめる |

## IP の決まり

- 起動コードは自前で、公開の入口を呼ぶだけにする。GameTestServer や TestCommand の手順を写さない (R18 §4.1)。
- コメントは自分の言葉で書き、典拠は R18 と docs/vanilla の節、クラスとメソッドは「Class.method」で書く。
  tools/ip-hygiene.test.ts は .java のコメント行も見る。
- Nucleation の tools/gametest は同じ発想だが、読まない・写さない (R18 §4.1・docs/research/16 §5)。
- jar・展開した物・class・ワールド・撮った結果は `work/` に置き、コミットしない。

## 残した物 (R18 §6.2)

- O2: 入力の残り (step・container・tp・lectern)、レバーとボタンの setblock の後始末、定義 134 本を最後まで走らせる
- O3 の残り: 撮った物を conformance/26.3 に置く (置き場・道具・見張りは入った。#449)
- 置く・壊すの残り: 成分を付けたアイテム (07 §8 の P-9 の delay 4)・置いた瞬間に別の物になる物・断られても副作用の残る物 (engine の手順から写す道具は入った。#458)
- O4 の残り: コンパレーターの出力・クールダウンの記録と、見えない状態の注入 (予約の列の記録は入った。#456)
- O5: tick 内の順 (ブロックイベント・近隣更新)
- 読む用の Web (tools/docs-index) は版を見ない。`[実機 26.3: 名前]` も 1.21.1 の置き場を引くので、docs からは conformance/26.3 をまだ引けない
