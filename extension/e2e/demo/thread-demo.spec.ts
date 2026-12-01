import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, type Page, type Video } from "@playwright/test";
import { dragRange, RmpFixture } from "../fixtures.js";
import { initNarration, narrate } from "./narrate.js";

// 条件 1〜3 を順になぞる録画: 送った印が残り、Claude の返事 (`answer`、ここでは spec が打つ) が印の横に出て、
// 返信は @Claude ですぐ送るか、保存して次の送信と一緒に届き、最初のコメント欄の @Claude はその印だけをすぐ送り、
// 再読み込みしても戻る。
test.skip(!process.env.DEMO_NARRATE, "DEMO_NARRATE=1 の時だけ録画する");
const root = resolve("..");

test("印の横で Claude と会話する", async ({}, testInfo) => {
  test.setTimeout(10 * 60_000);
  const output = testInfo.outputPath(".");
  const rmp = new RmpFixture(output);
  let page: Page | undefined;
  let video: Video | null = null;
  const answer = (ticket: string, n: number, text: string) =>
    execFileSync("python3", [join(root, "inbox/rmp-inbox.py"), "answer", ticket, String(n)], { env: rmp.env, input: text });
  const thread = () => page!.locator("#rmp-thread-root");
  const card = (n: number) => thread().getByRole("group", { name: `送った印 ${n} の会話` });
  try {
    await rmp.start(1);
    initNarration(output, "web");
    page = await rmp.open();
    video = page.video();
    const overlay = page.locator("#rmp-overlay-root");
    await narrate(page, "印を 2 つ付けて送ります。");
    await dragRange(page, 100, 100);
    await overlay.locator("textarea").fill("ここの言い回しを直したい");
    await dragRange(page, 300, 175);
    await overlay.locator("textarea").fill("この段落は要る?");
    await rmp.send(page);
    await rmp.closeSidePanel();
    const ticket = await rmp.ticket();
    await narrate(page, "送った印はページに残ります。");

    answer(ticket, 1, ["言い回しの案を 3 つ出します。", "1. 設定を開いて、通知の欄で切り替えます。", "2. 通知は設定の中にあります。".repeat(5), "3. 迷ったら 1 を選んでください。".repeat(5)].join("\n"));
    await expect(card(1)).toBeVisible({ timeout: 10_000 });
    await narrate(page, "Claude の返事は、その印の横に出ます。");
    await card(1).getByRole("checkbox").check();
    await card(1).locator("textarea").fill("1 にします。もう少し短くできる?");
    await narrate(page, "@Claude に印を付けると、返信はすぐ元の会話に届きます。");
    await card(1).locator("textarea").press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(2);
    answer(ticket, 1, "短くすると『通知は設定で切り替えます』です。");
    await expect(card(1).locator(".msg .text").last()).toHaveText("短くすると『通知は設定で切り替えます』です。", { timeout: 10_000 });
    await narrate(page, "2 通目の返事も同じカードに並びます。");

    answer(ticket, 2, "要ります。前の段落の理由になっています。");
    await expect(card(2)).toBeVisible({ timeout: 10_000 });
    await narrate(page, "印 2 への返事は、印 2 のカードにだけ出ます。");
    await card(2).getByRole("checkbox").uncheck();
    await card(2).locator("textarea").fill("なら残す。理由を一文足して");
    await card(2).locator("textarea").press("Enter");
    await expect(card(2).locator(".saved")).toContainText("未送信");
    await narrate(page, "印を外したまま Enter で、返信はカードに保存されます。まだ届いていません。");
    await dragRange(page, 120, 260);
    await overlay.locator("textarea").fill("ここも見て");
    await overlay.locator("textarea").press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(3);
    await narrate(page, "次に送る時、新しい印と一緒に 1 通で届きます。");

    // The bar's comment box has the same @Claude: ticked, ⌘Enter sends that mark alone; the other unsent mark stays.
    const before = await rmp.tickets();
    await dragRange(page, 40, 340);
    await overlay.locator("textarea").fill("ここは、あとでまとめて送る");
    await dragRange(page, 40, 470);
    await narrate(page, "最初のコメント欄にも @Claude があります。");
    await overlay.getByRole("checkbox").check();
    await overlay.locator("textarea").fill("ここだけ先に聞きたい");
    await overlay.locator("textarea").press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(4);
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1);
    await narrate(page, "この印だけがすぐ届き、もう一つの印は残ったままです。");
    const alone = (await rmp.tickets()).find((value) => !before.includes(value))!;
    answer(alone, 5, "先に答えます。ここは前の段落と同じ意味です。");
    await expect(card(5)).toBeVisible({ timeout: 10_000 });
    await narrate(page, "その返事も、印の横に出ます。");

    await page.reload();
    await rmp.trigger(page);
    await expect(thread().getByRole("button", { name: "送った印 1 の会話" })).toBeVisible({ timeout: 10_000 });
    await thread().getByRole("button", { name: "送った印 1 の会話" }).click();
    await narrate(page, "再読み込みして注釈キーを押すと、印と会話が戻ります。");
    await page.waitForTimeout(800);
  } finally {
    await rmp.stop();
    if (video) writeFileSync(join(output, "videos.json"), JSON.stringify([{ file: await video.path(), segments: "segments-web.json" }], null, 2));
  }
});
