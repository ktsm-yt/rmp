import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { dragRange, RmpFixture, sids } from "./fixtures.js";

test.setTimeout(150_000);
const root = resolve("..");

async function withFixture(body: (rmp: RmpFixture) => Promise<void>, setup?: (rmp: RmpFixture) => Promise<void>): Promise<void> {
  const rmp = new RmpFixture();
  try {
    await setup?.(rmp);
    await rmp.start(1);
    await body(rmp);
  } finally {
    await rmp.stop();
  }
}

/** Claude's `answer` beside mark n of send T, as the skill runs it (text on stdin). */
function answer(rmp: RmpFixture, ticket: string, n: number, text: string): string {
  return execFileSync("python3", [join(root, "inbox/rmp-inbox.py"), "answer", ticket, String(n)], { env: rmp.env, input: text }).toString();
}

/** Two marks with comments, sent: their tags stay. */
async function sendTwo(rmp: RmpFixture, page: Page): Promise<string> {
  const overlay = page.locator("#rmp-overlay-root");
  await dragRange(page, 100, 100);
  await overlay.locator("textarea").fill("一つ目");
  await dragRange(page, 300, 175);
  await overlay.locator("textarea").fill("二つ目");
  await rmp.send(page);
  return rmp.ticket();
}

const tag = (page: Page, n: number) => page.locator("#rmp-thread-root").getByRole("button", { name: `送った印 ${n} の会話` });
const card = (page: Page, n: number) => page.locator("#rmp-thread-root").getByRole("group", { name: `送った印 ${n} の会話` });
async function boxes(locators: Locator[]): Promise<number[]> {
  const out: number[] = [];
  for (const locator of locators) { const box = (await locator.boundingBox())!; out.push(box.x, box.y); }
  return out;
}
function near(after: number[], before: number[]): void {
  expect(after.length).toBe(before.length);
  after.forEach((value, index) => expect(Math.abs(value - before[index])).toBeLessThanOrEqual(1));
}

test("会話 1 送った印 2 つが残り、返事は各印のカードに文字のまま積まれ、開閉とチェックで何も動かず、再読み込みで戻る", async () => {
  await withFixture(async (rmp) => {
    const page = await rmp.open();
    const overlay = page.locator("#rmp-overlay-root");
    const ticket = await sendTwo(rmp, page);
    await expect(tag(page, 1)).toBeVisible();
    await expect(tag(page, 2)).toBeVisible();
    const sent = await rmp.annotations(ticket) as Array<{ pageRect?: object }>;
    expect(sent.every((a) => a.pageRect)).toBe(true);

    // A 3-line answer over 200 characters opens beside mark 1.
    const long = ["一行目: " + "設定は左の歯車から開きます。".repeat(8), "二行目: 通知の欄で切り替えます。", "三行目: " + "保存を押すと反映されます。".repeat(6)].join("\n");
    expect(long.length).toBeGreaterThan(200);
    expect(answer(rmp, ticket, 1, long)).toContain("受け取りました");
    await expect(card(page, 1)).toBeVisible({ timeout: 8_000 });
    await expect(card(page, 1).locator(".msg .text").last()).toHaveText(long);
    expect(await card(page, 1).locator(".msg .text").last().evaluate((e) => e.getClientRects().length && e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight))).toBeGreaterThanOrEqual(3);
    await expect(tag(page, 1)).toHaveClass(/answered/);
    await expect(tag(page, 2)).not.toHaveClass(/answered/);

    // Opening and closing the card moves neither tag nor the bar's buttons; the checkbox moves nothing in the box.
    const still = [tag(page, 1), tag(page, 2), overlay.getByRole("button", { name: "撮影" })];
    const open = await boxes(still);
    await card(page, 1).getByRole("button", { name: "畳む" }).click();
    await expect(card(page, 1)).toBeHidden();
    near(await boxes(still), open);
    await tag(page, 1).click();
    await expect(card(page, 1)).toBeVisible();
    near(await boxes(still), open);
    const box = [card(page, 1).locator("textarea"), card(page, 1).getByRole("checkbox"), card(page, 1).locator(".send")];
    const unticked = await boxes(box);
    await expect(card(page, 1).getByRole("checkbox")).not.toBeChecked();
    await expect(card(page, 1).locator(".foot label")).toHaveText("@Claude");
    await card(page, 1).getByRole("checkbox").check();
    await expect(card(page, 1).locator(".send")).toHaveText("↑ 送る");
    near(await boxes(box), unticked);
    await card(page, 1).getByRole("checkbox").uncheck();
    await expect(card(page, 1).locator(".send")).toHaveText("保存");

    // A second answer stacks in the same card; mark 2's answer shows on mark 2 only, as text.
    answer(rmp, ticket, 1, "二通目の返事");
    await expect(card(page, 1).locator(".msg .text")).toHaveText(["一つ目", long, "二通目の返事"], { timeout: 8_000 });
    const html = "<img src=x onerror=alert(1)>";
    answer(rmp, ticket, 2, html);
    await expect(card(page, 2)).toBeVisible({ timeout: 8_000 });
    await expect(card(page, 2).locator(".msg .text")).toHaveText(["二つ目", html]);
    expect(await page.locator("#rmp-thread-root img").count()).toBe(0);
    await tag(page, 1).click();
    await expect(card(page, 1).locator(".msg .text")).toHaveText(["一つ目", long, "二通目の返事"]);

    // Reload, then the annotation key (the toolbar button here): both marks and their conversations come back.
    await page.reload();
    await rmp.trigger(page);
    await expect(tag(page, 1)).toBeVisible({ timeout: 8_000 });
    await expect(tag(page, 2)).toBeVisible();
    await tag(page, 2).click();
    await expect(card(page, 2).locator(".msg .text")).toHaveText(["二つ目", html]);
    await tag(page, 1).click();
    await expect(card(page, 1).locator(".msg .text")).toHaveText(["一つ目", long, "二通目の返事"]);
    await rmp.screenshot(page, "thread-1");
  });
});

test("会話 2 返信欄: 変換中の Enter は何もせず、欄のキーは注釈バーに届かず、@Claude の ⌘Enter は返信だけを送り、外した Enter は未送信で残って次の送信と一緒に届く", async () => {
  await withFixture(async (rmp) => {
    const page = await rmp.open();
    const overlay = page.locator("#rmp-overlay-root");
    const tabId = await rmp.tabId(page);
    await dragRange(page, 100, 100);
    await overlay.locator("textarea").fill("一つ目");
    await rmp.send(page);
    const ticket = await rmp.ticket();
    answer(rmp, ticket, 1, "返事です");
    await expect(card(page, 1)).toBeVisible({ timeout: 8_000 });
    const field = card(page, 1).locator("textarea");

    // A composing Enter neither saves nor sends.
    const cdp = await page.context().newCDPSession(page);
    await field.focus();
    await cdp.send("Input.imeSetComposition", { text: "へんしん", selectionStart: 4, selectionEnd: 4 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await expect(field).toHaveValue("へんしん");
    await page.waitForTimeout(500);
    await expect(card(page, 1).locator(".saved")).toHaveCount(0);
    expect(await rmp.tickets()).toHaveLength(1);
    // The Enter after the composition is committed saves only (unticked), and sends nothing. A CDP composition does
    // not end on the 229 Enter (the next key still says isComposing), so commit it as an IME does.
    await cdp.send("Input.insertText", { text: "へんしん" });
    await page.keyboard.press("Enter");
    await expect(card(page, 1).locator(".saved .text")).toHaveText("へんしん");
    expect(await rmp.tickets()).toHaveLength(1);
    await card(page, 1).getByRole("button", { name: "この返信を消す" }).click();
    await expect(card(page, 1).locator(".saved")).toHaveCount(0);

    // An unsent mark on the bar; keys typed in the reply box do not reach the bar (mode, delete, cancel, send).
    await dragRange(page, 300, 175);
    await overlay.locator("textarea").fill("新しい印");
    await overlay.locator("textarea").press("Enter");
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1);
    // Selected: the bar's Backspace would delete it, its Escape would deselect it.
    const selected = overlay.locator(".rmp-mark[aria-pressed=true]");
    await expect(selected).toHaveCount(1);
    const mode = overlay.locator(".rmp-modes button[aria-pressed=true]");
    const modeBefore = await mode.textContent();
    await tag(page, 1).click();
    if (!(await card(page, 1).isVisible())) await tag(page, 1).click();
    await field.fill("");
    await field.press("Tab");
    await field.focus();
    await field.press("Backspace");
    await expect(mode).toHaveText(modeBefore!);
    await expect(selected).toHaveCount(1);
    await field.press("Escape");
    await expect(card(page, 1)).toBeHidden();
    await expect(selected).toHaveCount(1);
    await expect(overlay.locator(".rmp-toolbar")).toBeVisible();

    // Ticked: ⌘Enter sends this reply alone, now; the unsent mark stays.
    await tag(page, 1).click();
    await card(page, 1).getByRole("checkbox").check();
    await field.fill("すぐ送る返信");
    await field.press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(2);
    const replyTicket = (await rmp.tickets()).find((value) => value !== ticket)!;
    expect(await rmp.annotations(replyTicket)).toMatchObject([{ kind: "reply", thread: ticket, displayNumber: 1, comment: "すぐ送る返信" }]);
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1);
    await expect(card(page, 1).locator(".msg .text")).toHaveText(["一つ目", "返事です", "すぐ送る返信"], { timeout: 8_000 });

    // Unticked: Enter keeps it in the card as 未送信, not in the inbox's unread but in the tab's draft and the bar's count.
    await card(page, 1).getByRole("checkbox").uncheck();
    await field.fill("あとで送る返信");
    await field.press("Enter");
    await expect(card(page, 1).locator(".saved")).toContainText("あとで送る返信");
    await expect(card(page, 1).locator(".saved")).toContainText("未送信");
    await expect(overlay.locator(".rmp-toolbar")).toContainText("印 1 件・返信 1 件");
    await expect.poll(() => rmp.read(["--draft", String(tabId)])).toContain(`印 1 への返信 (会話 ${ticket}、未送信)`);
    expect(await rmp.tickets()).toHaveLength(2);

    // ⌘Enter on the new mark: one send carries the mark and the reply, which shows as あなた in mark 1's card.
    await overlay.getByRole("button", { name: "注釈 2 のコメント" }).click();
    await overlay.locator("textarea").press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(3);
    const both = (await rmp.tickets()).find((value) => value !== ticket && value !== replyTicket)!;
    expect(await rmp.annotations(both)).toMatchObject([{ comment: "新しい印", displayNumber: 2 }, { kind: "reply", thread: ticket, comment: "あとで送る返信" }]);
    await expect(overlay.locator(".rmp-mark")).toHaveCount(0, { timeout: 15_000 });
    await tag(page, 1).click();
    if (!(await card(page, 1).isVisible())) await tag(page, 1).click();
    await expect(card(page, 1).locator(".saved")).toHaveCount(0);
    await expect(card(page, 1).locator(".msg").last()).toContainText("あなた");
    await expect(card(page, 1).locator(".msg .text").last()).toHaveText("あとで送る返信");
    await expect(tag(page, 2)).toBeVisible();
    await rmp.screenshot(page, "thread-2");
  });
});

test("会話 3 別のタブの URL では返信が受信箱に断られる", async () => {
  await withFixture(async (rmp) => {
    let page = await rmp.open();
    await dragRange(page, 100, 100);
    await page.locator("#rmp-overlay-root textarea").fill("一つ目");
    await rmp.send(page);
    const ticket = await rmp.ticket();
    page = await rmp.open("/other");
    await expect(page.locator("#rmp-thread-root .tag")).toHaveCount(0);
    // The page's content script asks for mark 1 of a send from another page: background uses this tab's URL.
    const cdp = await page.context().newCDPSession(page);
    const worlds: number[] = [];
    cdp.on("Runtime.executionContextCreated", ({ context }) => { if (context.auxData?.type === "isolated") worlds.push(context.id); });
    await cdp.send("Runtime.enable");
    await expect.poll(() => worlds.length).toBeGreaterThan(0);
    const { result } = await cdp.send("Runtime.evaluate", {
      contextId: worlds[0], awaitPromise: true, returnByValue: true,
      expression: `chrome.runtime.sendMessage({ type: "rmp:reply", ticket: "${ticket}", n: 1, text: "よそから", replyId: crypto.randomUUID() })`,
    });
    expect(result.value).toMatchObject({ result: { ok: false } });
    expect(await rmp.tickets()).toHaveLength(1);
  });
});

test("会話 4 /threads を知らない古い受信箱では、送ると印が消え、案内が 1 回だけ出る", async () => {
  const old = join(resolve("e2e-results"), "old-rmp-inbox.py");
  await withFixture(async (rmp) => {
    const page = await rmp.open();
    await dragRange(page, 100, 100);
    await page.locator("#rmp-overlay-root textarea").fill("一つ目");
    await rmp.send(page);
    const notice = page.locator("#rmp-thread-root .notice");
    await expect(notice).toHaveText("会話には受信箱を動かし直す必要があります");
    await expect(page.locator("#rmp-thread-root .tag")).toHaveCount(0);
    await dragRange(page, 300, 175);
    await page.locator("#rmp-overlay-root textarea").fill("二つ目");
    await page.evaluate(() => document.querySelector("#rmp-thread-root")!.shadowRoot!.querySelector(".notice")?.remove());
    await rmp.send(page);
    await page.waitForTimeout(1_000);
    await expect(notice).toHaveCount(0);
    await expect(page.locator("#rmp-thread-root .tag")).toHaveCount(0);
    expect(await rmp.tickets()).toHaveLength(2);
  }, async (rmp) => {
    // This inbox without the conversation routes: an inbox from before them answers 403 there.
    await writeFile(old, [
      "import importlib.util",
      `spec = importlib.util.spec_from_file_location("inbox", ${JSON.stringify(join(root, "inbox/rmp-inbox.py"))})`,
      "inbox = importlib.util.module_from_spec(spec); spec.loader.exec_module(inbox)",
      'inbox.POST_ROUTES = ("/done", "/draft", "/status", "/deliver", "/point")',
      "inbox.main()",
    ].join("\n"));
    rmp.inboxScript = old;
  });
});

test("会話 5 最初のコメント欄: @Claude の ⌘Enter はその印だけを今送り、他の印・書きかけ・保存した返信・注釈モードは残り、返事が来ても打っている欄を動かさない", async () => {
  await withFixture(async (rmp) => {
    const page = await rmp.open();
    const overlay = page.locator("#rmp-overlay-root");
    const tabId = await rmp.tabId(page);
    await dragRange(page, 100, 100);
    await overlay.locator("textarea").fill("一つ目");
    await rmp.send(page);
    const ticket = await rmp.ticket();
    answer(rmp, ticket, 1, "返事です");
    await expect(card(page, 1)).toBeVisible({ timeout: 8_000 });
    await card(page, 1).locator("textarea").fill("保存した返信");
    await card(page, 1).locator("textarea").press("Enter");
    await expect(card(page, 1).locator(".saved")).toContainText("未送信");
    await card(page, 1).getByRole("button", { name: "畳む" }).click();

    // Mark 2 is left half-written; mark 3's comment box has the reply box's @Claude, unticked, and ⌘Enter sends it alone.
    await dragRange(page, 300, 175);
    await overlay.locator("textarea").fill("書きかけの印");
    await dragRange(page, 120, 260);
    const box = overlay.getByRole("group", { name: "注釈 3 のコメント欄" });
    await expect(box.locator(".rmp-card-foot label")).toHaveText("@Claude");
    await expect(box.getByRole("checkbox")).not.toBeChecked();
    await expect(box.locator(".rmp-primary")).toHaveText("保存");
    // Typed first, then ticked from the keyboard (Tab to it, Space): the caret is back in the box, so ⌘Enter is its own.
    await box.locator("textarea").fill("ここだけ先に聞きたい");
    await box.getByRole("checkbox").focus();
    await page.keyboard.press("Space");
    await expect(box.locator(".rmp-primary")).toHaveText("↑ 送る");
    await expect(box.locator("textarea")).toBeFocused();
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => rmp.tickets()).toHaveLength(2);
    const one = (await rmp.tickets()).find((value) => value !== ticket)!;
    const sent = await rmp.annotations(one);
    expect(sent).toHaveLength(1);
    expect(sent).toMatchObject([{ displayNumber: 3, comment: "ここだけ先に聞きたい" }]);
    await expect(tag(page, 3)).toBeVisible({ timeout: 8_000 });
    await expect(overlay.locator(".rmp-toolbar")).toBeVisible();
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1);
    await expect(overlay.locator(".rmp-toolbar")).toContainText("印 1 件・返信 1 件");
    await expect.poll(() => rmp.read(["--draft", String(tabId)])).toContain(`印 1 への返信 (会話 ${ticket}、未送信)`);
    expect(rmp.read(["--draft", String(tabId)])).toContain("書きかけの印");

    // Typing in mark 2's comment box: mark 3's answer marks its tag, opens no card, and the caret stays.
    await overlay.getByRole("button", { name: "注釈 2 のコメント" }).click();
    const comment = overlay.locator("textarea");
    await expect(comment).toHaveValue("書きかけの印");
    await comment.press("End");
    await page.keyboard.type("の続き");
    answer(rmp, one, 3, "三への返事");
    await expect(tag(page, 3)).toHaveClass(/answered/, { timeout: 8_000 });
    await expect(card(page, 3)).toBeHidden();
    await page.keyboard.type("も");
    await expect(comment).toHaveValue("書きかけの印の続きも");
    await expect(comment).toBeFocused();
    await rmp.screenshot(page, "thread-5");

    // Typing in mark 1's reply box: an answer to mark 3 neither closes it nor takes its words.
    await comment.press("Enter");
    await tag(page, 1).click();
    await expect(card(page, 1).locator(".saved")).toContainText("保存した返信");
    const field = card(page, 1).locator("textarea");
    await field.fill("打ちかけの返信");
    answer(rmp, one, 3, "三への二通目");
    await page.waitForTimeout(4_000);  // past the next ask of /threads (every 3 s)
    await expect(card(page, 1)).toBeVisible();
    await expect(field).toHaveValue("打ちかけの返信");
    await expect(field).toBeFocused();
    await expect(card(page, 3)).toBeHidden();
  });
});

test("会話 6 @Claude の ⌘Enter を押したままにしても、1 つ送った後の繰り返しのキーで残りの印を送らない", async () => {
  await withFixture(async (rmp) => {
    const page = await rmp.open();
    const overlay = page.locator("#rmp-overlay-root");
    await dragRange(page, 100, 100);
    await overlay.locator("textarea").fill("書きかけの印");
    await dragRange(page, 300, 175);
    const box = overlay.getByRole("group", { name: "注釈 2 のコメント欄" });
    await box.locator("textarea").fill("これだけ");
    await box.getByRole("checkbox").check();
    await box.locator("textarea").focus();
    await page.keyboard.press("Meta+Enter");
    await overlay.locator(`.rmp-list button[data-sid="${sids[0]}"]`).click();
    await expect.poll(() => rmp.tickets(), { timeout: 15_000 }).toHaveLength(1);
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1, { timeout: 15_000 });
    await expect(overlay.locator(".rmp-toolbar")).not.toContainText("送信中", { timeout: 15_000 });
    // The OS's auto-repeat of the still-held ⌘Enter, after the comment box has closed.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 4, autoRepeat: true });
    await page.waitForTimeout(3_000);
    expect(await rmp.tickets()).toHaveLength(1);
    await expect(overlay.locator(".rmp-mark")).toHaveCount(1);
  });
});
