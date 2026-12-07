---
topic: "Boltz Reverse SwapのpreimageとTaproot script path"
status: "verified"
created: "2026-12-07"
updated: "2026-12-07"
related_articles: ["lightning-boltz-reverse-swap"]
---

# Boltz Reverse Swapのregtest検証

## 問いと結論

HODL invoiceを使ったReverse Swapを、実際のBitcoin CoreとLightningノードで追えるか。

100,000 satの支払いを開始し、IN_FLIGHTの間にBoltzがオンチェーンBTCをロックすること、利用者のscript-path claim後に支払いがSUCCEEDED、swapがinvoice.settledになることを確認した。結果は `results.json` に記録。

## 検証環境

- ホスト: macOS 27.2.1 / arm64、Node.js 22.2.0
- Docker Desktop 4.101.0 / Engine 29.10.1、linux/amd64イメージ
- Bitcoin Core 31.1.0、送金側LND 0.21.1-beta、Boltz 3.13.0-4d131ef8
- boltz-core 5.0.0（npm package-lock.json固定）
- regtest構成: https://github.com/BoltzExchange/regtest/tree/ae600ed3190a7f1f8859d2dc6da0c8c85a245a59
- 参照ソース: https://github.com/BoltzExchange/boltz-core/tree/a932d49c4daaeae3d7940dc1519bf77ef92e6dc1
- Dockerイメージdigest: `images.json`
- 使用ネットワーク: regtestのみ

## 再現手順

Git、Python 3、Docker Compose、Node.js、npmが必要。

bitcoin-notesのルートから:

```bash
python3 research/lightning/boltz-regtest/prepare.py /tmp/boltz-article-regtest
cd /tmp/boltz-article-regtest
docker compose -f compose.local.json up -d boltz-backend-nginx boltz-web-app scripts
curl --fail http://127.0.0.1:19001/version
```

別のターミナルでbitcoin-notesのルートから:

```bash
cd research/lightning/boltz-regtest
npm ci --ignore-scripts
npm run verify
```

- API: http://127.0.0.1:19001
- Web UI: http://127.0.0.1:19080
- 公式構成の初期化でLiquid/Anvilノードも起動するが、この検証コードはBTC/LNだけを使う。
- `verify.mjs` はBoltz APIで交換を作り、公式boltz-coreでscript leaf・アドレスを検証し、受取txを構成する。
- 実行ごとに鍵・秘密を生成。秘密鍵をファイルに保存せず、結果JSONには秘密鍵・seed・macaroon・preimageを出力しない。
- 正常終了まで動かすこと。途中停止したregtest swapは保留状態が残りうる。
- `results.json` は再実行時に上書きされる。
- 起動用データと公式リポジトリに含まれるテストseedは、記事リポジトリ外に保持する。
- 既存のboltzコンテナ名と競合する場合、prepare.pyは上書きせず終了する。
- 環境の停止は準備先ディレクトリで `docker compose -f compose.local.json stop`。
- cleanupサービスはその環境のデータを初期化する。別用途の既存環境で実行しない。

## 実測結果と限界

1. 実際のBoltz Reverse Swap: lockup 99,346 sat、claim手数料1,000 sat、受取98,346 sat。
2. Bitcoin Coreのtestmempoolaccept: 異なる32バイトpreimage、31バイトpreimage、別鍵の署名を拒否。正しいclaimは受理し、配信後1確認。
3. witnessの要素長は64/32/61/65バイト。preimageが実際に公開されたことを確認。
4. refundは別UTXOの単体検証。公式と同じ木を使用し、期限前non-final、期限後受理、期限後のclaimも受理。refundを配信して1確認。
5. claim leafのサイズはHASH160が61バイト、SHA256が73バイト。SHA256版のswap完遂は未検証。

通常のMuSig2 key-path swap、Boltz停止時、mainnet、再編、手数料急騰、期限切れswapに対するサーバーの自動回収は検証対象外。失敗したclaim候補は配信せず、testmempoolacceptだけで確認した。

## 一次資料（2026-12-07確認）

- https://api.docs.boltz.exchange/lifecycle.html
- https://api.docs.boltz.exchange/claiming-swaps.html
- https://api.docs.boltz.exchange/dont-trust-verify.html
- 上記コミットのReverseSwapTree.ts、SwapTree.ts、Claim.ts、Refund.ts
- https://github.com/lightning/bolts/blob/master/03-transactions.md
- https://medium.com/boltzhq/submarine-swaps-c509ce0fb1db

## 記事化

`articles/lightning-boltz-reverse-swap.md`。preimage/payment hash、HASH160の12バイト節約、Taprootのclaim/refundとkey pathの違いを説明する。実際の交換と別UTXOでの返金条件検証を混同しない。
