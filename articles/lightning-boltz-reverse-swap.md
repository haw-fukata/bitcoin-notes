---
title: "BoltzのReverse Swapをregtestで追う — HODL invoiceとオンチェーンBTCをつなぐpreimage"
emoji: "🔁"
type: "tech"
topics: ["bitcoin", "lightning", "blockchain"]
published: false
---

## はじめに

[HODL invoice](https://zenn.dev/bitcoin_notes/articles/lightning-hodl-invoice)では、支払いが届いても、preimageを出すまで決済を保留できます。では、この性質をオンチェーンのBTCとの交換に使うとどうなるのでしょうか。

その具体例がBoltzのReverse Submarine Swapです。利用者のLightning支払いを保留し、Boltzが用意したオンチェーンBTCの受け取りと結び付けます。

この記事では、仕組みを説明した後、regtestで実際に交換します。通常の共同署名経路ではなく、**preimageを検証するスクリプトが実行されるscript path**を使います。正しい秘密を渡すケースだけでなく、秘密や署名を間違えるケースもBitcoin Coreで確認します。

## Boltzとは

Boltzは、オンチェーンとLightningの間などで資金を交換するサービスと、そのためのオープンソースソフトウェアです。

| 方向 | 名称 |
| --- | --- |
| オンチェーン → Lightning | Submarine Swap |
| Lightning → オンチェーン | Reverse Submarine Swap |
| チェーン → 別のチェーン | Chain Swap |

今回はBitcoinのregtestとLightningの間のReverse Swapだけを扱います。LiquidやEVM側の交換は検証対象に含めません。

Boltzが両側の流動性を用意する交換相手になります。利用者のチャネルを閉じてBTCを取り出す操作ではなく、利用者がLightningで払い、Boltz側のオンチェーンBTCを受け取る操作です。実際の受取額には交換手数料やオンチェーン手数料が反映されます。

## 支払う利用者がpreimageを持つ

まず利用者側で32バイトのランダムな値 `s` を作ります。

```text
s = preimage
H = SHA256(s) = payment hash
```

Boltzへ渡すのは最初は `H` だけです。Boltzは `H` を使ってHODL invoiceを作りますが、`s` はまだ知りません。

```mermaid
sequenceDiagram
    participant U as 利用者
    participant B as Boltz
    participant C as Bitcoin regtest
    U->>B: H = SHA256(s) と受取用公開鍵
    B-->>U: Hを使うHODL invoice
    U->>B: Lightning支払いを開始
    Note over U,B: 支払いは保留。Boltzはsを知らない
    B->>C: 条件付き出力にBTCをロック
    U->>C: sと利用者の署名でscript pathの受取txを送信
    C-->>B: 受取txのwitnessからsを取得可能
    B->>B: sでHODL invoiceをsettle
    Note over U,B: Lightning支払いが成功
```

オンチェーンBTCを使うために明かした秘密が、Lightningの保留を解除する鍵にもなります。両側が同じ瞬間に確定するという意味ではなく、片側の受け取りに必要な秘密がもう片側の決済を可能にする構造です。

実際のクライアントは、invoiceのpayment hashと金額、ロック先のスクリプト・公開鍵・期限、導出したアドレスが期待どおりであることを確認します。サーバーが返したアドレスへ無条件に送金する設計ではありません。

## オンチェーンBTCは何でロックされるのか

今回のTaproot出力には、以下の経路があります。

```text
Taproot出力
├─ key path：利用者とBoltzが共同署名して支出
└─ script path
   ├─ claim：preimage ＋ 利用者の署名
   └─ refund：期限到来 ＋ Boltzの署名
```

出力に直接記録される `scriptPubKey` は次の形です。

```text
OP_1 <Taproot出力公開鍵>
```

2つのスクリプトはTaprootの木に組み込まれ、その木へのコミットメントが出力公開鍵に反映されます。実際にscript pathで使うときに、選んだスクリプトと、そのスクリプトが出力に含まれることを示すcontrol blockを公開します。

### 利用者が受け取るclaimスクリプト

Boltzの `reverseSwapTree` が作るBitcoin側のclaim leafをScript表記にすると、次のようになります。

```text
OP_SIZE <32> OP_EQUALVERIFY
OP_HASH160 <RIPEMD160(H)> OP_EQUALVERIFY
<利用者のx-only公開鍵> OP_CHECKSIG
```

渡すスタックは下から順に、利用者の署名、preimage `s` です。

| 処理 | 確認内容 |
| --- | --- |
| `OP_SIZE <32> OP_EQUALVERIFY` | preimageが32バイトである |
| `OP_HASH160 <RIPEMD160(H)> OP_EQUALVERIFY` | preimageのハッシュが約束した値と一致する |
| `<利用者の公開鍵> OP_CHECKSIG` | この支出に対する利用者の署名が正しい |

長さの検査は、Lightningで使う32バイトのpreimageに合わせるための条件です。秘密だけでは支出できず、利用者の秘密鍵による署名も必要です。公開されたpreimageを見た第三者が、その値だけでBTCを横取りできるわけではありません。

### なぜOP_SHA256ではなくOP_HASH160なのか

`OP_HASH160` は次の合成です。

```text
HASH160(s) = RIPEMD160(SHA256(s))
           = RIPEMD160(H)
```

Boltzは `s` を知らなくても、渡されたpayment hash `H` にRIPEMD160を適用して比較対象を作れます。

| 方式 | 比較部分 | 埋め込むハッシュ |
| --- | --- | --- |
| SHA256 | `OP_SHA256 <H> OP_EQUALVERIFY` | 32バイト |
| HASH160 | `OP_HASH160 <RIPEMD160(H)> OP_EQUALVERIFY` | 20バイト |

どちらのハッシュ命令も1バイトで、この長さのデータを積むpush命令も1バイトです。そのためHASH160版はスクリプトが12バイト短くなります。Boltz開発者の解説でも、RIPEMD160を加える理由をトランザクションサイズの削減と説明しています。LightningのBOLT #3のオンチェーンHTLCも同じ形を使います。

これは「二重にハッシュすればSHA256単独より安全」という説明ではありません。比較対象を160ビットに短くする設計であり、SHA256の256ビット比較と暗号学的に完全に同一の条件ではありません。通常の正しいpreimageでは、両方の比較が成立します。

Taprootでは、サイズ差がオンチェーンに現れるのはこのleafを公開するscript pathの支出です。key pathではleafを公開しないため、この12バイト差による手数料差は生じません。

### Boltzが回収するrefundスクリプト

```text
<Boltzのx-only公開鍵> OP_CHECKSIGVERIFY
<期限のブロック高> OP_CHECKLOCKTIMEVERIFY
```

`OP_CHECKLOCKTIMEVERIFY` は自動返金する命令ではありません。回収トランザクションの `nLockTime` に期限以上の値を要求します。入力の `nSequence` をfinal値以外に設定し、チェーンが必要な高さに達することも必要です。

**期限後にclaim経路が消えるわけではありません。** refund経路が使えるようになるだけで、未使用の出力に対してはclaim条件も引き続き成立します。実際にどちらかが出力を使うと、もう一方は同じ出力を使えなくなります。

この期限とLightning側の期限は、回収と決済を安全に進めるために調整される別々の条件です。

## 通常のkey pathと今回のscript path

BoltzのTaproot swapでは、通常はMuSig2の共同署名によるkey pathを優先します。スクリプトを公開せず、witnessを小さくできるためです。

key pathでは、利用者がBoltzから受取トランザクションへの部分署名を取得する過程でpreimageを渡します。したがって、**Boltzの全swapでpreimageが必ずオンチェーンに載るわけではありません**。

今回はclaim leafを観測するため、Boltzへの共同署名依頼を使わず、公式 `boltz-core` の `constructClaimTransaction` でscript pathの受取トランザクションを構成します。

```text
witness
  <利用者のSchnorr署名>
  <preimage>
  <claimスクリプト>
  <control block>
```

この経路なら、Boltzの追加署名なしでオンチェーンBTCを受け取れます。今回サーバー自体は稼働させたままであり、サーバー停止・復旧の検証ではありません。

## regtestでの検証

検証日：2026-12-07。以下は実際に実行して得た結果です。

| 項目 | 使用した環境 |
| --- | --- |
| ホスト | macOS 27.2.1 / arm64 |
| Docker | Docker Desktop 4.101.0 / Engine 29.10.1 |
| コンテナ | linux/amd64 |
| Bitcoin Core | 31.1.0 |
| 送金側LND | 0.21.1-beta |
| Boltz backend | 3.13.0-4d131ef8 |
| boltz-core | 5.0.0 |
| Node.js | 22.2.0 |
| 公式regtest構成 | `ae600ed3190a7f1f8859d2dc6da0c8c85a245a59` |

Dockerイメージのdigestとnpmのlockfileも検証ディレクトリに保存しています。実資産は使っていません。

### 1. Reverse Swapを作り、Lightning支払いを保留する

利用者側でpreimageと受取用鍵を生成し、100,000 satのReverse Swapを作成しました。支払い前に、返されたinvoiceのpayment hashと金額、claim/refund leaf、Taprootアドレスを検証しています。

```text
Lightning invoiceの金額: 100,000 sat
Boltzのロック額:          99,346 sat
送金側LNDの支払い状態:    IN_FLIGHT
Boltzの状態:              transaction.mempool
```

この時点では、Boltzはオンチェーンにロック用トランザクションを送信していますが、Lightningの支払いはまだ成功していません。ここでロック用トランザクションを1ブロックに取り込みました。

### 2. 誤った秘密・署名を渡す

同じロック出力に対し、受取トランザクションを作り分け、Bitcoin Coreの `testmempoolaccept` で確認しました。このRPCは受理可否を調べるもので、トランザクションを配信しません。

| ケース | `allowed` | 拒否理由の要点 |
| --- | --- | --- |
| 別の32バイトのpreimage | `false` | `Script failed an OP_EQUALVERIFY operation` |
| 31バイトのpreimage | `false` | `Script failed an OP_EQUALVERIFY operation` |
| 正しいpreimage・別の秘密鍵による署名 | `false` | `Invalid Schnorr signature` |
| 正しいpreimage・正しい署名 | `true` | 拒否なし |

32バイトなら何でもよいわけではなく、正しい秘密と正しい署名の両方が必要でした。

### 3. script pathで受け取り、Lightning側も成功する

正しい受取トランザクションを `sendrawtransaction` で配信し、さらに1ブロック生成しました。

```text
送金側LND:   IN_FLIGHT → SUCCEEDED
Boltz:       transaction.mempool → … → invoice.settled
受取tx:      1 confirmation
```

最初と最後の状態を記録したもので、中間の全イベントを列挙しているわけではありません。LNDが返した決済preimageと、最初に生成した秘密の一致も確認しています。

受取トランザクションのwitnessは、実測で次の4要素でした。

```text
[64, 32, 61, 65] バイト
  │   │   │   └─ control block
  │   │   └───── claimスクリプト
  │   └───────── preimage
  └───────────── Schnorr署名
```

witnessのpreimageも最初に作った `s` と一致しました。key pathの単一署名ではなく、目的のclaim leafを公開して支出したことが確認できます。

この検証では受取トランザクションの手数料を固定で1,000 satにしたため、受取先出力は98,346 satです。手数料の最適化を調べる実験ではなく、実際のサービスで常にこの額になるという意味でもありません。

### 4. 返金条件を別のUTXOで確かめる

Boltzサーバーの返金用秘密鍵は利用者側にはありません。そこで、公式 `reverseSwapTree` と同じ構造を使い、受取用・返金用の両方の鍵を検証コード側で生成した別のUTXOを作りました。これは**Boltz API経由のswapとは別の、スクリプト条件の単体検証**です。

期限をブロック高208に設定した同じ返金トランザクションについて、次を観測しました。

| 条件 | `testmempoolaccept` の結果 |
| --- | --- |
| チェーンの高さが期限前 | `allowed: false`、`non-final` |
| チェーンの高さを208まで進める | `allowed: true` |
| 期限後、同じ未使用UTXOのclaim経路も試す | `allowed: true` |

最後に返金トランザクションを配信し、1確認まで進めました。期限到来は、claimの無効化ではなくrefund経路の解禁であることが観察できます。

### 5. HASH160によるサイズ差

同じ受取公開鍵とサイズ検査を使い、ハッシュ比較だけをSHA256へ置き換えて、生成したスクリプトの長さを比較しました。

```text
HASH160版のclaim leaf: 61バイト
SHA256版のclaim leaf:  73バイト
差:                   12バイト
```

この比較はシリアライズしたスクリプト長の比較です。SHA256版で別のswapを完遂したという意味ではありません。

公開用の [results.json](https://github.com/haw-fukata/bitcoin-notes/blob/main/research/lightning/boltz-regtest/results.json) には、各RPCの判定、状態、トランザクションID、実際のScript ASMを残しています。regtestのトランザクションIDなので、mainnetのエクスプローラーでは検索できません。

## 再現方法

検証コードは、この記事のリポジトリの [research/lightning/boltz-regtest](https://github.com/haw-fukata/bitcoin-notes/tree/main/research/lightning/boltz-regtest) に置いています。アプリケーションを作るのではなく、公式regtest環境と検証用スクリプトを動かします。

Docker Compose、Git、Python 3、Node.jsとnpmが必要です。公式環境には今回使わないチェーンのノードも含まれるため、初回のイメージ取得と起動には時間がかかります。

リポジトリのルートで実行します。

```bash
python3 research/lightning/boltz-regtest/prepare.py /tmp/boltz-article-regtest
cd /tmp/boltz-article-regtest
docker compose -f compose.local.json up -d boltz-backend-nginx boltz-web-app scripts
docker compose -f compose.local.json ps
curl --fail http://127.0.0.1:19001/version
```

準備スクリプトは公式環境のコミットを固定し、検証時のイメージdigestを使い、専用のボリューム名を割り当てます。ホスト公開ポートはAPIの `127.0.0.1:19001` とWeb UIの `127.0.0.1:19080` だけに絞っています。既存の同名コンテナがある場合は上書きせず停止します。

続いて別のターミナルでbitcoin-notesのリポジトリルートに戻り、検証ディレクトリで実行します。

```bash
cd research/lightning/boltz-regtest
npm ci --ignore-scripts
npm run verify
```

`verify.mjs` は接続したBitcoin Coreがregtestであることを確認してから進みます。秘密鍵は実行時に生成し、ファイルに保存しません。公開用の観測結果を `results.json` に記録します。実行のたびに結果は上書きされます。

終了後は、準備した環境のディレクトリで停止できます。

```bash
cd /tmp/boltz-article-regtest
docker compose -f compose.local.json stop
```

公式環境のcleanupサービスは新規起動時にその環境のデータを初期化します。継続利用中の別のBoltz環境に、この構成や起動スクリプトを流用しないでください。

## この検証で分かること・分からないこと

HODL invoiceの保留、preimageによるオンチェーン受け取り、Lightning決済への連動を、実際のノードで観察できます。また、秘密だけでなく署名が必要なことと、タイムロックが返金を可能にする条件であることをBitcoin Coreで確かめられます。

一方、mainnetの混雑や再編、実ネットワークの障害、Boltz停止中の回収、手数料急騰時の挙動は検証していません。refundの単体検証は、こちらが両方の鍵を持つ別のUTXOで行うもので、Boltzサーバーによる期限切れswapの自動回収を検証するものではありません。

## 参考資料

確認日：2026-12-07。

- [Boltz: Swap Types & States](https://api.docs.boltz.exchange/lifecycle.html)
- [Boltz: Claims & Refunds](https://api.docs.boltz.exchange/claiming-swaps.html)
- [Boltz: Don't trust. Verify!](https://api.docs.boltz.exchange/dont-trust-verify.html)
- [Boltz公式regtest環境（検証コミット）](https://github.com/BoltzExchange/regtest/tree/ae600ed3190a7f1f8859d2dc6da0c8c85a245a59)
- [boltz-core: ReverseSwapTree.ts](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/lib/swap/ReverseSwapTree.ts)
- [boltz-core: SwapTree.ts](https://github.com/BoltzExchange/boltz-core/blob/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1/lib/swap/SwapTree.ts)
- [Boltz開発者によるSubmarine Swapsの説明](https://medium.com/boltzhq/submarine-swaps-c509ce0fb1db)
- [BOLT #3: Bitcoin Transaction and Script Formats](https://github.com/lightning/bolts/blob/master/03-transactions.md)

## 更新履歴

- 2026-12-07: 初版。
