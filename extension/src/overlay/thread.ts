// Sent marks stay on the page, and each opens a card with what Claude answered (`rmp-inbox.py answer`) and a box to
// reply in. Their own host, like point.ts: the annotation bar's host leaves the page when the bar is hidden.
import type { Annotation, Rect, Thread, ThreadMark } from "../types";
import { SEND_NOW_LABEL, SENT_NEXT, SENT_NOW, cueText, manualToast, replyKey, scrollOffset, startThreadWatch } from "./logic";

type Sent = { result: { ok: boolean; reason: string; ticket: string | null; via?: string; runtime?: string; deliver?: string };
  route: string; others?: (Sent & { replyIds: string[] })[] };
type Saved = { replyId: string; ticket: string; n: number; text: string };
type Hooks = { request: <T>(message: object) => Promise<T>; sendAll: () => Promise<void>; changed: () => void; room: () => boolean };

export const threadHost = document.createElement("div");
threadHost.id = "rmp-thread-root";
const shadow = threadHost.attachShadow({ mode: "open" });
shadow.innerHTML = `<style>
  :host{all:initial!important;position:static!important}
  *,*::before,*::after{box-sizing:border-box}
  button,textarea,span,div,label{font:13px/1.5 system-ui,-apple-system,"Hiragino Sans",sans-serif}
  .tag{position:fixed;z-index:2147483646;width:24px;height:24px;padding:0;border:2px solid #e5484d;border-radius:50%;background:#fff;color:#e5484d;font:700 12px/20px system-ui,sans-serif;text-align:center;cursor:pointer;box-shadow:0 1px 4px #00000040}
  .tag.answered::after{content:"";position:absolute;top:-4px;right:-4px;width:9px;height:9px;border-radius:50%;background:#f97316;border:1.5px solid #fff}
  .list{position:fixed;z-index:2147483646;right:12px;top:112px;display:flex;gap:4px}
  .list .tag{position:static}
  .card{position:fixed;z-index:2147483647;width:340px;max-width:calc(100vw - 16px);max-height:min(70vh,560px);display:flex;flex-direction:column;padding:12px;background:#202022;color:#ececec;border:1px solid #3f3f46;border-radius:14px;box-shadow:0 10px 32px #00000066}
  .head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
  .head strong{font-weight:600;margin-right:auto}
  .head .dot{width:10px;height:10px;border-radius:50%;background:#e5484d}
  .head button{border:0;background:transparent;color:#a1a1aa;font-size:15px;line-height:1;padding:4px 6px;cursor:pointer}
  .head button:hover{color:#fff}
  .log{overflow:auto;min-height:0;flex:1 1 auto}
  .msg{margin:6px 0}
  .who{color:#a1a1aa;font-size:12px}
  .text{white-space:pre-wrap;overflow-wrap:anywhere}
  .wait,.state{color:#a1a1aa;font-size:12px;margin:6px 0}
  .state button{margin-left:6px;border:1px solid #52525b;border-radius:6px;background:transparent;color:#ececec;padding:1px 8px;cursor:pointer}
  .saved{display:flex;align-items:start;gap:8px;margin:6px 0 6px 40px;padding:6px 10px;border:1.5px dashed #71717a;border-radius:10px}
  .saved .text{flex:1}
  .saved .tagline{color:#f59e0b;font-size:12px;white-space:nowrap}
  .saved button{border:0;background:transparent;color:#f59e0b;cursor:pointer;padding:0 2px}
  .box{margin-top:8px;border:1px solid #52525b;border-radius:10px;padding:6px 8px;background:#18181b}
  .box:focus-within{border-color:#60a5fa}
  textarea{display:block;width:100%;min-height:44px;resize:vertical;border:0;outline:none;background:transparent;color:#ececec}
  .foot{display:flex;align-items:center;gap:8px;margin-top:4px}
  .foot label{display:flex;align-items:center;gap:6px;margin-right:auto;color:#d4d4d8;cursor:pointer}
  .foot .send{width:76px;border:1px solid #71717a;border-radius:8px;background:#27272a;color:#fff;font-weight:600;padding:4px 0;cursor:pointer}
  .foot .send:hover{background:#3f3f46}
  .notice{position:fixed;z-index:2147483647;left:12px;bottom:12px;max-width:min(420px,calc(100vw - 24px));padding:10px 14px;background:#18181b;color:#fff;border-radius:10px;box-shadow:0 6px 20px #00000033;white-space:pre-wrap}
  .notice button{margin-left:8px;border:1px solid #52525b;border-radius:6px;background:transparent;color:#fff;cursor:pointer}
</style>`;
// Tags are drawn again on every answer; the open card is not (its reply box keeps the focus and the caret).
const layer = document.createElement("div"), cards = document.createElement("div");
shadow.append(layer, cards);

/** Out of a capture. The host's `all:initial!important` beats an inline style on it (as point.ts), so this hides inside. */
export function hideThreads(hidden: boolean): void {
  for (const element of shadow.children) if (element instanceof HTMLElement) element.style.visibility = hidden ? "hidden" : "";
}
// Our clicks must not reach the page (a menu closing on an outside click); the bar's own handlers capture on document.
for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click"]) threadHost.addEventListener(type, (event) => event.stopPropagation());

let hooks: Hooks | undefined;
let threads: Thread[] = [];
// Sent from this tab but not yet back from /threads: shown at once, so the marks do not blink away on a send.
let pending: Thread[] = [];
let saved: Saved[] = [];
// The marked elements of this tab's sends: they follow the page better than a selector looked up again.
const live = new Map<string, Element>();
const answers = new Map<string, number>();
const status = new Map<string, { text: string; copy?: string }>();
// One choice for every box of the page (the cards' reply boxes, the bar's comment box), never stored: each page load starts unticked (save, send with the marks).
let sendNow = false;
let open: { key: string; card: HTMLElement; log: HTMLElement; field: HTMLTextAreaElement; replyId: string; warned: boolean } | null = null;
let watch: { stop: () => void; poke: () => void } | undefined;
let first: Promise<void> | undefined;
let told = false, unsupported = false;

const keyOf = (ticket: string, n: number) => `${ticket}:${n}`;
// crypto.randomUUID is only there on https pages.
const uuid = () => "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
  (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0]! & (15 >> (Number(c) / 4)))).toString(16));
const shown = () => [...threads, ...pending.filter((p) => !threads.some((t) => t.ticket === p.ticket))];
const find = (key: string) => {
  for (const thread of shown()) for (const mark of thread.marks) if (keyOf(thread.ticket, mark.n) === key) return { thread, mark };
  return null;
};

/** Starts asking for the page's conversations (once per page) and resolves after the first answer, so new marks
 *  are numbered after the sent ones. ponytail: an inbox that hangs is given 1.5 s, then marks may share numbers. */
export function startThreads(with_: Hooks): Promise<void> {
  hooks = with_;
  if (!threadHost.isConnected) document.documentElement.append(threadHost);
  if (first) return first;
  let loaded = () => {};
  first = Promise.race([new Promise<void>((done) => { loaded = done; }), new Promise<void>((done) => setTimeout(done, 1500))]);
  let initial = true;
  watch = startThreadWatch(async () => {
    try { return (await hooks!.request<{ threads: Thread[] | null | "unsupported" }>({ type: "rmp:threads" })).threads; }
    finally { loaded(); }
  }, (value) => {
    if (value === "unsupported") {
      watch?.stop();
      unsupported = true;
      pending = [];
      render();
      return;
    }
    show(value, initial);
    initial = false;
  });
  addEventListener("scroll", place, true);
  addEventListener("resize", place);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") watch?.poke(); });
  return first;
}

/** The highest mark number sent from this page: new marks are numbered after it. */
export const sentTop = () => Math.max(0, ...shown().flatMap((t) => t.marks.map((m) => m.n)));
/** Replies saved in the cards, sent after the marks with the next send. */
export const savedReplies = (): Annotation[] => saved.map((s) => ({ kind: "reply", displayNumber: s.n, thread: s.ticket,
  comment: s.text, replyId: s.replyId, url: location.href, title: document.title }));
export const savedCount = () => saved.length;
export function discardSaved(): void { saved = []; render(); }

/** A send went through: its marks stay, drawn from what was sent until /threads has them. */
export function addSent(ticket: string, marks: Annotation[], elements: (Element | undefined)[]): void {
  // An inbox from before conversations: the marks go as they always did, and the page says why, once.
  if (unsupported) { if (!told) { told = true; notice("会話には受信箱を動かし直す必要があります"); } return; }
  pending.push({ ticket, title: document.title, sid: "", marks: marks.map((a) => ({ n: a.displayNumber, kind: a.kind, comment: a.comment ?? "",
    selector: a.element?.selector ?? "", pageRect: a.pageRect, waiting: false, messages: [] })) });
  marks.forEach((a, index) => { const element = elements[index]; if (element) live.set(keyOf(ticket, a.displayNumber), element); });
  render();
  watch?.poke();
}

/** What became of the saved replies of a send (`ids`): the ones that arrived leave the cards and come back as the
 *  user's words from /threads; the ones a failed send carried stay saved. Replies for another target went as their
 *  own send (judgment 4 = B): their result goes in their card. */
export function afterSend(ids: string[], sent: Sent): void {
  const others = sent.others ?? [];
  const away = new Set(others.flatMap((o) => o.replyIds));
  const gone = new Set(sent.result.ok ? ids.filter((id) => !away.has(id)) : []);
  const lines: string[] = [];
  let copy: string | undefined;
  for (const other of others) {
    const line = routeText(other);
    if (other.result.ok) for (const id of other.replyIds) gone.add(id);
    for (const s of saved) if (other.replyIds.includes(s.replyId)) status.set(keyOf(s.ticket, s.n), line);
    lines.push(`返信 → 元の宛先: ${line.text}`);
    copy ??= line.copy;
  }
  saved = saved.filter((s) => !gone.has(s.replyId));
  if (lines.length) notice(lines.join("\n"), copy);
  render();
  hooks?.changed();
  watch?.poke();
}

// The words of the bar's send result, for one reply (its card) or the replies of another target.
function routeText(sent: Sent): { text: string; copy?: string } {
  const { result, route } = sent;
  if (!result.ok) return { text: result.reason === "inbox_timeout" ? "届いたか分からない。/rmp で確かめてから送り直す" : "送れませんでした。未送信のまま残しています" };
  const cue = result.ticket ? cueText(result.ticket, result.runtime) : "";
  if (route === "now") return { text: result.via === "codex" ? "今すぐ: Codex のキューに積みました" : SENT_NOW };
  if (route === "next") return { text: SENT_NEXT };
  if (route === "pending") return { text: "配送の返事を待っています", copy: cue || undefined };
  const codex = result.runtime === "codex";
  return { text: codex ? `${manualToast(result.deliver, undefined, "codex")} (${cue})` : manualToast(result.deliver, result.ticket ?? undefined), copy: cue || undefined };
}

function show(value: Thread[] | null, initial: boolean): void {
  if (!value) return;
  threads = value;
  pending = pending.filter((p) => !threads.some((t) => t.ticket === p.ticket));
  let arrived: string | null = null;
  for (const thread of threads) for (const mark of thread.marks) {
    const key = keyOf(thread.ticket, mark.n), count = mark.messages.filter((m) => m.from === "claude").length;
    if (!initial && count > (answers.get(key) ?? 0)) arrived = key;
    answers.set(key, count);
  }
  // A new answer opens its card (one at a time), unless a reply is being written in the open one or the user is typing
  // elsewhere (the bar's comment box, a field of the page): then only the tag's dot tells, and the caret stays.
  if (arrived && arrived !== open?.key && !open?.field.value.trim() && !typingElsewhere()) openCard(arrived);
  render();
}

function typingElsewhere(): boolean {
  let at = document.activeElement;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  // A checkbox or a button has no caret (selectionStart is null): the @Claude box is not typing.
  return at !== open?.field && (at instanceof HTMLTextAreaElement || (at instanceof HTMLInputElement && at.selectionStart !== null) ||
    (at instanceof HTMLElement && at.isContentEditable));
}

/** The @Claude checkbox for a box whose button `go` saves (unticked) or sends now (ticked). Every box's checkbox
 *  (a card's reply box, the bar's comment box) shows the one choice of the page. A change gives the caret back to
 *  `field`, so the next ⌘Enter is the box's (not the bar's send-all from a focused checkbox). */
const toggles = new Set<{ check: HTMLInputElement; caption: () => void }>();
export function sendNowToggle(go: HTMLButtonElement, field: HTMLTextAreaElement): HTMLLabelElement {
  const label = document.createElement("label"), check = document.createElement("input");
  check.type = "checkbox";
  check.checked = sendNow;
  const caption = () => { go.textContent = sendNow ? "↑ 送る" : "保存"; go.setAttribute("aria-label", go.textContent); };
  check.onchange = () => {
    sendNow = check.checked;
    for (const t of toggles) if (t.check.isConnected || t.check === check) { t.check.checked = sendNow; t.caption(); } else toggles.delete(t);
    field.focus({ preventScroll: true });
  };
  caption();
  toggles.add({ check, caption });
  label.append(check, SEND_NOW_LABEL);
  return label;
}
export const isSendNow = () => sendNow;

function rectOf(thread: Thread, mark: ThreadMark): Rect | undefined {
  let element = live.get(keyOf(thread.ticket, mark.n));
  if (mark.kind === "dom" && !element?.isConnected && mark.selector) {
    try { element = document.querySelector(mark.selector) ?? undefined; } catch { element = undefined; }
  }
  if (element?.isConnected) {
    const box = element.getBoundingClientRect();
    return { x: box.left + scrollOffset("x"), y: box.top + scrollOffset("y"), width: box.width, height: box.height };
  }
  return mark.pageRect;
}

function render(): void {
  layer.replaceChildren();
  const list = document.createElement("div");
  list.className = "list";
  for (const thread of shown()) for (const mark of thread.marks) {
    const key = keyOf(thread.ticket, mark.n), rect = rectOf(thread, mark);
    const tag = document.createElement("button");
    tag.className = mark.messages.some((m) => m.from === "claude") ? "tag answered" : "tag";
    tag.textContent = String(mark.n);
    tag.dataset.key = key;
    tag.setAttribute("aria-label", `送った印 ${mark.n} の会話`);
    tag.onclick = (event) => { if (event.isTrusted) { if (open?.key === key) closeCard(); else openCard(key); } };
    // A mark with no place on the page (its element gone, no rect) is listed under the bar instead.
    if (rect) { tag.dataset.x = String(rect.x); tag.dataset.y = String(rect.y); layer.append(tag); }
    else list.append(tag);
  }
  if (list.childElementCount) layer.append(list);
  if (open && !find(open.key)) closeCard();
  fill();
  place();
}

// Tags sit in the left margin of their mark, as the unsent ones do; the open card under its tag. Opening or closing
// a card never moves a tag.
function place(): void {
  for (const tag of layer.querySelectorAll<HTMLElement>(".tag[data-x]")) {
    const left = Number(tag.dataset.x) - scrollOffset("x"), top = Number(tag.dataset.y) - scrollOffset("y");
    tag.style.left = `${left >= 30 ? left - 30 : left + 3}px`;
    tag.style.top = `${top + (left >= 30 ? 0 : 3)}px`;
  }
  if (!open) return;
  const tag = layer.querySelector<HTMLElement>(`.tag[data-key="${CSS.escape(open.key)}"]`)?.getBoundingClientRect();
  const x = tag ? tag.left : innerWidth - 352, y = tag ? tag.bottom + 6 : 150;
  open.card.style.left = `${Math.max(8, Math.min(innerWidth - open.card.offsetWidth - 8, x))}px`;
  open.card.style.top = `${Math.max(8, Math.min(innerHeight - open.card.offsetHeight - 8, y))}px`;
}

function openCard(key: string): void {
  const found = find(key);
  if (!found) return;
  closeCard();
  const { mark } = found;
  const card = document.createElement("div");
  card.className = "card";
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", `送った印 ${mark.n} の会話`);
  const head = document.createElement("div");
  head.className = "head";
  head.innerHTML = `<span class="dot"></span><strong></strong>`;
  head.querySelector("strong")!.textContent = `印 ${mark.n}`;
  const done = button("✓", "済み (印と会話を消す)", () => void finish());
  const fold = button("×", "畳む", () => closeCard());
  head.append(done, fold);
  const log = document.createElement("div");
  log.className = "log";
  const box = document.createElement("div");
  box.className = "box";
  const field = document.createElement("textarea");
  field.placeholder = "返信を入力…";
  field.setAttribute("aria-label", `印 ${mark.n} への返信`);
  // Out of the shadow root the target is our host, so page shortcuts (and the bar) would take the key.
  for (const type of ["keydown", "keypress", "keyup"]) field.addEventListener(type, (event) => event.stopPropagation());
  field.addEventListener("keydown", (event) => {
    if (!event.isTrusted) return;
    if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); closeCard(); return; }
    const action = replyKey(event, sendNow);
    if (!action) return;
    event.preventDefault();
    if (action === "send-one") void sendOne();
    else if (save() && action === "send-all") void hooks?.sendAll();
  });
  const foot = document.createElement("div");
  foot.className = "foot";
  const go = button("", "", () => { if (sendNow) void sendOne(); else save(); });
  go.className = "send";
  foot.append(sendNowToggle(go, field), go);
  box.append(field, foot);
  card.append(head, log, box);
  open = { key, card, log, field, replyId: uuid(), warned: false };
  cards.append(card);
  fill();
  place();
  field.focus({ preventScroll: true });
}

function closeCard(): void { open?.card.remove(); open = null; }

// The card's conversation: the mark's own comment, then Claude and the user in turn, then the saved replies.
function fill(): void {
  if (!open) return;
  const found = find(open.key);
  if (!found) return;
  const { mark } = found;
  const rows: HTMLElement[] = [];
  const say = (who: string, text: string) => {
    const row = document.createElement("div");
    row.className = "msg";
    const name = document.createElement("div");
    name.className = "who";
    name.textContent = who;
    const body = document.createElement("div");
    body.className = "text";
    body.textContent = text;  // never HTML: Claude's words and the page's are text
    row.append(name, body);
    rows.push(row);
  };
  if (mark.comment.trim()) say("あなた", mark.comment);
  for (const m of mark.messages) say(m.from === "claude" ? "Claude" : "あなた", m.text);
  if (mark.waiting) rows.push(line("wait", "返事待ち"));
  for (const s of saved.filter((x) => keyOf(x.ticket, x.n) === open!.key)) {
    const row = document.createElement("div");
    row.className = "saved";
    const body = document.createElement("div");
    body.className = "text";
    body.textContent = s.text;
    const tag = document.createElement("span");
    tag.className = "tagline";
    tag.textContent = "未送信";
    tag.append(button("×", "この返信を消す", () => { saved = saved.filter((x) => x !== s); render(); hooks?.changed(); }));
    row.append(body, tag);
    rows.push(row);
  }
  const state = status.get(open.key);
  if (state) {
    const row = line("state", state.text);
    if (state.copy) row.append(button("コピー", "コピー", () => void navigator.clipboard.writeText(state.copy!).catch(() => {})));
    rows.push(row);
  }
  if (open.warned) rows.push(line("state", "未送信の返信も消えます。もう一度 ✓ で閉じます"));
  const end = open.log.scrollTop + open.log.clientHeight >= open.log.scrollHeight - 4;
  open.log.replaceChildren(...rows);
  if (end) open.log.scrollTop = open.log.scrollHeight;
}

function line(className: string, text: string): HTMLElement {
  const row = document.createElement("div");
  row.className = className;
  row.textContent = text;
  return row;
}

function button(text: string, label: string, action: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = text;
  if (label) { b.title = label; b.setAttribute("aria-label", label); }
  b.onclick = (event) => { if (event.isTrusted) action(); };
  return b;
}

function words(): string | null {
  const text = open?.field.value ?? "";
  return text.trim() && Array.from(text).length <= 4000 ? text : null;
}

// Saved in the card, sent with the next send (the bar's button or a ⌘Enter anywhere).
function save(): boolean {
  const found = open && find(open.key), text = words();
  if (!open || !found || !text) return false;
  if (!hooks?.room()) { notice("注釈は200件までです。送ってから追加してください"); return false; }
  saved.push({ replyId: open.replyId, ticket: found.thread.ticket, n: found.mark.n, text });
  open.field.value = "";
  open.replyId = uuid();
  status.delete(open.key);
  fill();
  hooks?.changed();
  return true;
}

// This reply alone, now, to its conversation's target (POST /reply, then the same delivery as a send).
async function sendOne(): Promise<void> {
  const current = open, found = current && find(current.key), text = words();
  if (!current || !found || !text || !hooks) return;
  current.field.disabled = true;
  try {
    const sent = await hooks.request<Sent>({ type: "rmp:reply", ticket: found.thread.ticket, n: found.mark.n, text, replyId: current.replyId });
    const result = routeText(sent);
    status.set(current.key, result);
    if (sent.result.ok) {
      current.field.value = "";
      current.replyId = uuid();
      if (result.copy && sent.route !== "pending") {
        await navigator.clipboard.writeText(result.copy).then(() => status.set(current.key, { text: sent.result.runtime === "codex" ? `手で: ${result.copy} をコピー済み` : result.text }), () => {});
      }
    }
  } catch (error) {
    status.set(current.key, { text: `送れませんでした (${error instanceof Error ? error.message : String(error)})` });
  } finally {
    current.field.disabled = false;
    if (open === current) { fill(); current.field.focus({ preventScroll: true }); }
    watch?.poke();
  }
}

// ✓: the mark and its conversation leave the page (and the inbox closes it). Saved replies to it go too, after a warning.
async function finish(): Promise<void> {
  const current = open, found = current && find(current.key);
  if (!current || !found || !hooks) return;
  if (saved.some((s) => keyOf(s.ticket, s.n) === current.key) && !current.warned) { current.warned = true; fill(); return; }
  const { ok } = await hooks.request<{ ok: boolean }>({ type: "rmp:close", ticket: found.thread.ticket, n: found.mark.n });
  if (!ok) { status.set(current.key, { text: "閉じられませんでした。受信箱を確認してください" }); fill(); return; }
  saved = saved.filter((s) => keyOf(s.ticket, s.n) !== current.key);
  for (const list of [threads, pending]) for (const t of list) t.marks = t.marks.filter((m) => keyOf(t.ticket, m.n) !== current.key);
  closeCard();
  render();
  hooks.changed();
}

function notice(text: string, copy?: string): void {
  shadow.querySelector(".notice")?.remove();
  const box = line("notice", text);
  box.setAttribute("role", "status");
  if (copy) box.append(button("コピー", "コピー", () => void navigator.clipboard.writeText(copy).then(() => box.remove(), () => {})));
  shadow.append(box);
  setTimeout(() => box.remove(), copy ? 60_000 : 7000);
}
