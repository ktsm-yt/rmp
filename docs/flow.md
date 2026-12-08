# 注釈が会話に届くまで（開発者向け）

『送る』を押してから Claude Code が注釈を読むまでに、誰がいつ何をするかを順に追った図です。
使い方は [README](../README.md) にあります。

```mermaid
sequenceDiagram
  participant U as User
  participant E as rmp 拡張
  participant R as rmv
  participant I as 受信箱
  participant C as Claude Code の会話
  U->>E: 『送る』を押す
  E->>I: 注釈を置く (~/.rmp-inbox/new)
  Note over U,C: 何も付いていない宛先 (herdr の pane か、rmv とつないだ端末の会話)
  E->>R: /ext/deliver
  R->>C: 端末に /rmp ticket を打つ
  E->>I: rmv が届けない時は /deliver
  I->>C: herdr の pane に /rmp ticket を打つ
  Note over U,C: 『/rmp で受信』の宛先 (hook を入れた会話)
  U->>C: 別の用件を何か打つ
  C->>I: hook が未読を聞く
  I-->>C: 「あなた宛ての赤ペン N 件」とだけ返す
  C-->>U: 返事の最後に 1 行で知らせる
  U->>C: /rmp と打つ
  Note over U,C: 『/rmp で受信』の宛先 (hook の無い会話と、宛先なし)
  E-->>U: /rmp ticket をコピー
  U->>C: 貼る (/rmp と打ってもよい)
  Note over U,C: どの道でも、注釈を読むのは /rmp
  C->>I: /rmp skill が read
  I->>I: new/ から read/ へ移す (既読)
  Note over U,C: 場所を示してもらう時
  C->>I: point (この番号に赤枠を)
  E->>I: /point を 3 秒ごとに見て赤枠を出す
```

- 注釈そのものは、どの宛先に送っても受信箱（`~/.rmp-inbox/new`）に入ります。宛先によって変わるのは、会話で `/rmp` が実行されるまでの道だけです。
- hook（`rmp-inbox.py hook-prompt`）が会話に渡すのは「あなた宛ての赤ペン N 件」という知らせだけで、注釈の中身は渡しません。
- 『宛先なし』で送った分は、どの会話の `/rmp` でも読めます。
