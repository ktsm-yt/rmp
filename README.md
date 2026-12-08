# rmp (Red Marker Page)

<img src="docs/rmp-icon.svg" alt="RMP" width="112">

いつものブラウザで見ている Web ページや PDF に赤ペンで印とコメントを付け、ターミナルで動く Claude Code へそのまま送る Chrome / Firefox 拡張機能です。

表示の崩れや文言の修正を言葉だけで説明する手間を省き、気になる場所を直接指して伝えられます。普段お使いのターミナルで動かす Claude Code だけで使えます。

ターミナルツールの [herdr](https://herdr.dev) の画面（pane）で Claude Code を動かしている場合は、送った瞬間にその画面へ `/rmp <ticket>` が自動入力されてすぐ会話に届きます。宛先の一覧には pane 名が並びます。さらに姉妹ツールの [rmv](https://github.com/ktsm-yt/rmv)（Claude Code の返事を別画面で見やすく表示するビューア）を足すと、返事をブラウザのサイドパネルで読めます。rmv が返事に赤を入れるのに対し、rmp は見ているページに赤を入れる役割です。

![ページに赤を入れ、宛先を選び、rmv で受信を確認するデモ](docs/demo.gif)

[高画質の動画 (mp4)](docs/demo.mp4)（1.5 倍速。操作の一部と待ち時間は省略しています）

## なぜ作ったか

AI といつものブラウザの連携が、なんか使いづらいな、という漠然とした思いがありました。

| ブラウザ | 良い点 | 困る点 |
| --- | --- | --- |
| いつものブラウザ (Chrome / Dia) | 拡張機能・プロファイル・ブックマークが揃っている | AI にブラウザを操作させられない。<br>手元のハーネスを活かせない |
| GPT デスクトップの内蔵ブラウザ | 拡張機能ごと AI に見せられる | GPT に閉じ込められる<br>並べて表示できない |
| ADE (Orca / T3 Code / ghostex 等) の内蔵ブラウザ | 注釈との連携が良い | Adblock / PassManager / Monkey 系などの拡張機能が使えない |

特定のアプリや AI に閉じ込められるロックインから逃れるため、いつものブラウザに注釈機能だけを足すことにしました。

課題は、付けた注釈がどこへ届くかです。多くの拡張機能は自分の中継サーバや専用のチャットへ注釈を送るため、手元の Claude Code ハーネスに乗れません。いま動いている Claude Code のセッションに届かず、自動実行機能（hook）やコマンド（skill）、出力スタイル、返事を見るビューア [rmv](https://github.com/ktsm-yt/rmv) も使えないままです。

rmp は、注釈を手元の受信箱 (`127.0.0.1`) に置くだけにして、届け方を会話側で受け取る仕組みにしました。宛先はいま動いている自分のセッションです。会話への届き方は 2 通りです。rmv か受信箱が会話へ直接打ち込むか（herdr の pane など）、あなたが会話で `/rmp`（skill）と打って受け取るかです（hook を入れておくと、届いていることを Claude が知らせます）。


「赤ペン」という発想は、まさおさんの [akapen](https://github.com/AI-Driven-R-D-Dept/akapen) へのリスペクトです。akapen は、作る前に 1 案を人に見せて赤（回答・訂正）をもらってから作る skill です。rmp では、その赤を入れる体験を、いつものブラウザで見ているページへ持ち込んでいます。

## 使い方

入れたら（入れ方は下の『セットアップ』）、普段の Claude Code とブラウザで 1 回送ってみます。

1. **注釈モードを開く**
   ブラウザで任意のページを開き、ツールバーの拡張のボタン、または `⌘⇧.`（Mac 以外は `Ctrl+Shift+.`）を押します。
2. **赤ペンとコメントを付ける**
   気になる場所をクリックしてコメントを書き、`Enter` で保存します（何箇所か続けて付けられます。日本語の変換中の `Enter` は保存や送信に使いません）。
3. **宛先を選んで送る**
   `⌘Enter` または『送る』を押します。宛先を決めずに送ると一覧が出るので、送りたい Claude Code の行を選びます。
   - **herdr や rmv を使っている場合**: 送るとすぐ、その会話へ `/rmp <ticket>` が届きます（rmv は、下の『rmv と連携する』の設定を済ませた時）。
   - **通常のターミナルだけで使っている場合**: 宛先の行に『/rmp で受信』と出ます。送った後、その会話で `/rmp` と打つと読まれます（hook を入れていれば、次にその会話で何か打った時に、Claude が赤ペンが届いていると知らせます）。
4. **Claude Code で読む**
   会話で `/rmp` による読み取りが実行されると既読になり、ページに『読まれた』と出ます。読んだ注釈は受信箱の `new/` から `read/` に移ります。

もう一度 `⌘⇧.` を押して注釈モードを引っ込めている間は、ページを普通に操作できます。同じページにいる間は、もう一度出すと送る前の注釈がそのまま戻ります（再読み込みや別のページへの移動で消えます。送った印と会話は、再読み込みの後に注釈キーを押すと戻ります）。

![注釈モードでページの 2 か所に赤とコメントを付けたところ](docs/annotate.png)

### 赤入れの操作一覧

ショートカットキーは `chrome://extensions/shortcuts` で変更できます。『タブ ID』は同画面で自分で割り当てるか、ツールバーの『タブ ID』ボタンを使います。

| 操作 | 動作 |
|---|---|
| クリック | 要素に注釈を付け、コメント欄を開く |
| ⌘ + クリック | 重なった要素のうち小さいものを選ぶ |
| Shift + クリック | 複数の注釈を選び、同じコメントを付ける |
| 欄外で Tab | 要素 (矢印のアイコン) ⇄ 撮影 (四隅のアイコン) を切り替える |
| 要素モードで文字の上からドラッグ | なぞった文字に注釈を付ける |
| 要素モードで余白から、または ⌥ を押してドラッグ | 赤い矩形を付ける (離すと要素モードのまま) |
| 撮影で描く | 押した時の画面が止まり、その上に四角・矢印・手描き (3 色) を何個でも描く。Enter / ✓ で描いた所を 1 枚の画像付きの注釈にする。何も描かずに Enter なら画面全体の注釈。⌘Z / 戻すのアイコン で 1 つ戻す、Esc / × で描きかけを消す (何も無ければ要素モードへ)。各モードの操作はモードのボタンに指を置くと出る。ペンの道具バーは画面の中央下に出る。メインバーと道具バーは、ボタン以外の所をドラッグすると動かせる |
| コメント欄で Enter | コメントを保存する |
| ⌘Enter / 『送る』 | 書きかけのコメントを保存し、全部送る |
| 『タブ ID』 | 送信前の下書きを読むための ID をコピーする |
| 右端の × | 注釈と下書きを消して注釈モードを閉じる |

描き終わっただけでは送信しません。

### 宛先の一覧と届き方

『宛先』の一覧で行を選ぶと、宛先だけを決めます。送るのは `⌘Enter` か『送る』です（宛先を決めずに送って一覧が出た時だけは、選ぶとそのまま送ります）。

一覧の 1 行には、名前・フォルダ・最新の返事の書き出しが並びます。送った後に自分で `/rmp` と打つ行には『/rmp で受信』と出ます。名前には herdr の pane 名（rmv が無くても出ます）、フォルダにはそのセッションの作業 dir の名前が出るため、同じ repo で並べた会話も見分けられます。最新の返事の書き出しは rmv がある時だけ出ます。宛先を推測できた行と前回の宛先の行には、その理由（『前回の宛先』など）も出ます。

![宛先の一覧。各行に herdr の pane 名、作業 dir の名前、最新の返事の書き出しが並ぶ](docs/targets.png)

送った後の届き方は、行によって 2 通りです。

- **何も付いていない行**: 送るとすぐ、rmv か受信箱（herdr の pane）が会話へ `/rmp <ticket>` を打ち込みます（宛先の入力欄に書きかけがある時や、許可・質問の返事を待っている時は打ち込みません。その時は、会話で `/rmp` と打ってください）。
- **『/rmp で受信』の行**: 会話には何も打ち込まれません。その会話で `/rmp` と打つと読まれます。Claude Code の hook を入れていると、次にその会話で何か打った時に、Claude が赤ペンが届いていると知らせます（届くのは知らせだけです）。『宛先なし』で送った分は、どの会話の `/rmp` でも読めます。

### 印の横で Claude と会話する

送った印はページに残り、Claude が `rmp-inbox.py answer` で返した返事は、その印の横のカードに出ます。印の札を押すとカードが開閉します。

- **返信の保存と送信**: 返信欄の `Enter` は返信を保存し、『未送信』としてカードに残します。保存した返信は、次に送る時 (`⌘Enter` / 『送る』) に新しい印と一緒に届きます。返信は、その印を送った会話に届きます（注釈バーの宛先が違う時は、別の 1 通になります）。
- **その印だけすぐ送る (`@Claude`)**: 返信欄や最初のコメント欄にある『@Claude』にチェックを入れると（読み込んだ時はいつも外れています。チェックはページで 1 つで、両方で同じ物を使います）、`⌘Enter` と『↑ 送る』でその印や返信だけをすぐ送ります（印は注釈バーの宛先へ届きます）。ほかの未送信の印・書きかけのコメント・保存した返信は送らずに残り、注釈も続けられます。チェックが外れている時の返信欄の `⌘Enter` は、保存してから全部を送ります。
- **入力中の保護と閉じる**: 注釈のコメント欄やページの入力欄に打っている間と、開いているカードの返信欄に文字がある間は、返事が届いてもカードは開かず、印の札の点で知らせます。`✓` でその印と会話を閉じます。

PDF から送った印と、古い版の拡張から送った印には会話がありません。使うには、受信箱を動かし直し（`bash inbox/install.sh` をもう一度実行すると `/rmp` の skill も新しくなります）、拡張を再読み込みしてください。受信箱が古いままだと、送った印は今までどおり消え、ページに『会話には受信箱を動かし直す必要があります』と出ます。

### Claude に場所を示してもらう

送るたびに、そのページの見出し・リンク・ボタン・入力欄の文字に番号を振った一覧（部品一覧）も一緒に届きます。スクロールした先の部品も先頭から 300 個まで入ります（入力欄に打った中身は送りません）。PDF には一覧を付けません。

「この設定どこ?」のように場所を聞くと、Claude が一覧から番号を選んで `rmp-inbox.py point` で返し、ページのその部品に赤枠が出てそこまでスクロールします。赤枠はその部品を押すか、枠の札の `×` を押すまで残ります。

- 赤枠が出るのは、送ったタブが同じページを開いたままの時で、送ってから 30 分までです（注釈モードを引っ込めていても出ます）。`point` はページが受け取ったかを数秒待って返します。
- 拡張を更新した（`npm run build` や zip の展開）後は、拡張の画面で再読み込みしてください。忘れると、ページの部品は新しい版で集まるのに赤枠を受け取る側が古い版のまま動き、ページの右上に『Claude の赤枠を受け取れません』と出ます。

<details>
<summary>部品一覧のデータ量目安（実測値）</summary>

一覧の大きさは、2026-11-17 に 7 ページで測って 12〜300 個、`/rmp` で読む文字数で 300〜13,000 字ほどでした。

</details>

### PDF に赤入れする

仕様書・論文・請求書などの PDF にも赤を入れて会話へ送れます。PDF のタブで注釈を起動すると、拡張に同梱した pdf.js の viewer（Firefox と同じもの。拡大縮小・ページ送り・検索・目次付き）が開きます。

URL から取得できない PDF は viewer の『ファイルを開く』から選ぶか、ファイルをドラッグ＆ドロップします。範囲印と撮影には、見えているページと赤枠を合成した JPEG を付けます。

<details>
<summary>開発者向け：同梱の pdf.js を更新する</summary>

pdf.js を更新する時は `extension/scripts/vendor-pdfjs.sh <版>` を叩きます。

</details>

## 仕組み

送った注釈は受信箱に溜まり、会話で `/rmp` が実行された時に読まれます。何も付いていない宛先には rmv か受信箱が `/rmp <ticket>` を打ち込み、『/rmp で受信』の宛先ではあなたが `/rmp` と打ちます。

```mermaid
flowchart LR
  user[User] -- 『送る』を押す --> ext[rmp 拡張]
  ext == 注釈を置く ==> inbox[(受信箱<br>~/.rmp-inbox/new)]
  inbox -- "herdr の pane に /rmp ticket を打つ (トリガー)" --> cc[Claude Code の会話]
  inbox -. hook: 通知 .-> cc
  inbox == /rmp skill が注釈を読む ==> cc
  inbox -- 既読に移す --> read[(read/)]
  cc -- point: この番号に赤枠を --> inbox
  ext -- /point を 3 秒ごとに見て赤枠を出す --> inbox
  ext -- rmv が届けない時: /deliver --> inbox
  user -. "『/rmp で受信』の時: /rmp と打つ (トリガー)" .-> cc
  ext -- 打ち込みを頼む: /ext/deliver --> rmv[rmv]
  rmv -- "端末に /rmp ticket を打つ (トリガー)" --> cc
```

太い線が注釈の通り道です。`/rmp` を打つ線はトリガーで、注釈そのものは運びません。

誰がいつ何をするかを順に追った図は [docs/flow.md](docs/flow.md) にあります（開発者向け）。

会話で `/rmp` と打つと、自分宛ての注釈を読みます。送信後に出る `/rmp <ticket>` を貼ると、その 1 件だけを読みます。手で読むときは次のコマンドです。

```sh
python3 inbox/rmp-inbox.py read --ticket 20261025-223344-123456
python3 inbox/rmp-inbox.py read --session <自分のセッションID>
python3 inbox/rmp-inbox.py read --draft <タブID>
python3 inbox/rmp-inbox.py point 20261025-223344-123456 12   # 部品一覧の 12 番に赤枠を出す
```

送った注釈を読むと `new/` から `read/` に移ります。下書きの `read --draft` は表示だけで、既読にしません。

## セットアップ

macOS 前提で、Claude Code を使います。Chrome 系ブラウザ（Chrome / Dia など）から始めるのが一番かんたんです。（Firefox 系も対応しています。）

### Claude Code に入れてもらう（おすすめ）

Claude Code を開き、次の文をそのまま貼ってください。ターミナルの作業と設定は Claude Code が行います。あなたが手で行うのは、最後のブラウザでの読み込みだけです。

```text
rmp (https://github.com/ktsm-yt/rmp) を入れて。手順は次のとおり。
1. ~/rmp に git clone する (もうあれば git pull)。
2. bash ~/rmp/inbox/install.sh を実行する。
3. 表示された hook の JSON を ~/.claude/settings.json の "hooks" に足す。先にファイルを ~/.claude/settings.json.bak に写し、今ある設定は消さずに配列へ並べる。
4. https://github.com/ktsm-yt/rmp/releases/latest/download/rmp-chrome.zip を落とし、~/rmp/extension/dist に展開する (manifest.json が dist の直下に来るように)。
5. rmv を入れていれば、rmv の README『rmp とつなぐ』のとおり rmv の state/env に 1 行足して rmv を再起動する。入れていなければ飛ばす。
6. 最後に、Chrome で拡張を読み込む手順を私に 1 手ずつ案内する。読み込むフォルダは ~/rmp/extension/dist。Firefox / Zen を使うと私が言ったら、rmp の README『Firefox / Zen に入れる』の手順を代わりに案内する。
途中でエラーが出たら、直そうとする前に何が起きたかを教えて。
```

Claude Code が最後に案内するブラウザでの操作は、次の 3 つです。

1. Chrome 系ブラウザで `chrome://extensions` を開き、デベロッパーモードを ON にする。
2. 『パッケージ化されていない拡張機能を読み込む』を押し、`~/rmp/extension/dist` を選ぶ。
3. PDF に赤を入れる場合は、拡張の「詳細」を開き『ファイルの URL へのアクセスを許可する』を ON にする。

※`git` や `python3` を初めて使う Mac では、途中で『コマンドライン・デベロッパ・ツール』を入れるか聞かれます。『インストール』を押し、終わったら Claude Code に「続けて」と伝えてください。

### 手で入れる

自分でコマンドを打って入れる場合は、Node.js 22.12 以降と npm、Python 3.9 以降 (`/usr/bin/python3`) を使います（Node.js を使わない場合は、`npm` の行の代わりに [Releases](https://github.com/ktsm-yt/rmp/releases) の `rmp-chrome.zip` を `extension/dist` に展開します）。

```sh
git clone https://github.com/ktsm-yt/rmp.git
cd rmp
bash inbox/install.sh          # 受信箱 (127.0.0.1:8766 の常駐) と /rmp skill を入れる
cd extension && npm ci && npm run build
```

ブラウザでの読み込み方は、上の『Claude Code に入れてもらう（おすすめ）』の 1〜3 と同じです（選ぶフォルダは clone した場所の `extension/dist` です）。

`install.sh` の最後に、Claude Code の hook の設定（任意）が表示されます。`~/.claude/settings.json` に貼ると、赤ペンが届いていることを、次の入力の時に Claude が知らせます（注釈を読むのは `/rmp` と打った時です）。スクリプトは `settings.json` を書き換えません。

外すときは `bash inbox/install.sh uninstall` を実行します。受け取った注釈 (`~/.rmp-inbox`) は残ります。

<details>
<summary>拡張機能の ID・権限・通信先を見る</summary>

- 拡張の ID は manifest の `key`（公開鍵）で `kgdkanfbaiakfcncpfdllehhenoplheg` に固定されており、受信箱はこの ID からの送信だけを受け付けます。
- 権限は `activeTab`、`scripting`、`storage`、`sidePanel` です。
- 通信先は手元の `127.0.0.1:8766`（受信箱）と `127.0.0.1:4310`（rmv）だけです。

</details>

### Firefox / Zen に入れる

Firefox 140 以降（Zen など Firefox 系を含む）は、Mozilla の署名を受けた `.xpi` を入れます（ストアには公開していません）。

1. [Releases](https://github.com/ktsm-yt/rmp/releases) から最新の `red-marker-page-<版>.xpi` を落とす。
2. ブラウザの窓へドラッグ＆ドロップするか、`about:addons` の歯車 →『ファイルからアドオンをインストール』で選ぶ。
3. `about:config` の `extensions.webextensions.uuids` で、`red-marker-page@ktsm-yt.github.io` の値を `e9f3dda0-0bd4-4cb6-b23c-243a430e4c3c` にしてブラウザを再起動する。

rmv を入れている場合、Firefox ではサイドバーに開きます（`⌘⇧,`）。キーは `about:addons` の歯車→『拡張機能のショートカットキーを管理』で変えられます。新しい版は自動で入ります（Firefox が 1 日 1 回 Releases の `updates.json` を見に行きます。すぐ確かめる時は `about:addons` の歯車→『更新を確認』を押します）。

※v0.1.8 以前を入れている人は、1〜2 の手順で最新の xpi を 1 回だけ上から入れ直してください（確かめ先は v0.1.9 から入れたため、それより前の版は自分では上がりません。3 の設定は残ります）。

<details>
<summary>手順 3 で UUID を固定する理由・別 UUID を使う場合・版を出す人向け</summary>

- **UUID を固定する理由**: Firefox は送り元 (`moz-extension://<UUID>`) をプロファイルごとにランダムに決めるため、固定しないと受信箱が 403 で断ります。別の UUID を使う時は、受信箱の `RMP_INBOX_ORIGINS` に `chrome-extension://kgdkanfbaiakfcncpfdllehhenoplheg,moz-extension://<UUID>` を渡してください（断った送り元は受信箱のログに出ます）。
- **版を出す人向け**: `v<版>` のタグを push した後に次を叩くと、Mozilla の非公開署名（人の審査を待たず数分で済む）を受けて、その版の Release に `red-marker-page-<版>.xpi` と `updates.json` を添付します。AMO の API キーはキーチェーンの `amo-jwt-issuer` / `amo-jwt-secret` から読みます。

```sh
cd extension && npm run release:firefox
```

</details>

## 外部ツールとつなぐ

### rmv と連携する

[rmv](https://github.com/ktsm-yt/rmv) は無くても動きますが、一緒に使うのがおすすめです。入れていると、herdr 以外の端末 (Orca) でも、送った注釈をすぐ会話へ打ち込めて、rmv をサイドパネルで開けます（`⌘⇧,` / Mac 以外は `Ctrl+Shift+,`）。

サイドパネルには、いま動いている全部の Claude Code のセッションが並ぶため、ブラウザから離れずにどの agent の返事も見られ、宛先も選べます。赤を入れる → 直る → 返事を見る → また赤を入れる、が 1 画面で回ります。

![ページに赤を入れながら、サイドパネルの rmv で返事を読んでいるところ](docs/sidepanel.png)

rmv に打ち込ませるには、rmv の `state/env` に次の 1 行を書いて rmv を再起動します（[rmv の『外部ツールとつなぐ』](https://github.com/ktsm-yt/rmv#外部ツールとつなぐ)）。

```sh
RMV_EXT_ORIGINS=chrome-extension://kgdkanfbaiakfcncpfdllehhenoplheg
```

Firefox / Zen から使う時は、カンマで続けて `moz-extension://e9f3dda0-0bd4-4cb6-b23c-243a430e4c3c` も足します。

<details>
<summary>Codex の会話に送る（試作・rmv 経由）</summary>

rmv で herdr の Codex のペインに専用の Codex App Server を割り当てていると（[rmv の『Codex の返事を載せて赤ペンを返す』](https://github.com/ktsm-yt/rmv/blob/main/docs/config.md)）、rmv がそのペインで今開いている会話を確かめられた時だけ、宛先の一覧に『Codex · <ペイン名>』が出ます。rmp 側の設定は要りません。

- 送ると、rmv が送る直前に会話をもう一度確かめ、「`~/.claude/skills/rmp/SKILL.md` の手順でチケットを読む」という知らせを Codex のキューに積みます (`codex queue`)。Codex は手が空いた時にそれを読みます。
- 承認待ちの時、会話が変わった時、キューに積めなかった時は打ち込まず、同じ知らせの文がコピーされます。Codex の入力欄に貼ってください。積めたか分からない時は 60 秒待って、未読ならコピーします。
- Codex が読むのは受信箱の `read --ticket` です。rmp スキルの手順書は `inbox/install.sh` が入れるものをそのまま使うため、Codex 側の設定は要りません。
- Codex 宛ての未読は、Claude Code の `/rmp` (引数なし) では読まれません。

</details>

## テスト

<details>
<summary>開発者向け：試験を実行する・デモを録画する</summary>

repo のルートで実行します。

```sh
python3 -m unittest inbox/test_rmp_inbox.py
cd extension
npm ci
npx playwright install chromium   # e2e 用のブラウザ (初回だけ)
npm run build
npm run build:test                # 単体試験が試験用ビルドの manifest も見るため
npm run test
npm run typecheck
npm run e2e
```

E2E は実拡張、実受信箱、模擬 rmv、偽セッションを使い、ポート・HOME・ブラウザのプロファイルを隔離します。ヘッドレスのため、注釈の起動は CDP の `Extensions.triggerAction` を使います。製品のショートカット自体の動作確認にはなりません。

スクリーンショットと生ログは `extension/e2e-results/` に保存し、Git には入れません。デモは通常試験から外し、`DEMO_NARRATE=1 npx playwright test e2e/demo` で録画します。`scripts/e2e-demo-video.sh <録画の出力ディレクトリ> e2e-results/demo.mp4` で `say` と ffmpeg の音声を重ねます。

</details>

## ライセンス

MIT ([LICENSE](LICENSE))。同梱の pdf.js は Apache-2.0 ([NOTICE](NOTICE))。
