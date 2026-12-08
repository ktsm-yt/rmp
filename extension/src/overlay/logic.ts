import type { Annotation, PointReply, PointResult, Rect } from "../types.js";

export type Mode = "element" | "pen";
export const MODES: Mode[] = ["element", "pen"];

export function nextMode(mode: Mode, step = 1): Mode {
  return MODES[(MODES.indexOf(mode) + step + MODES.length) % MODES.length] ?? "element";
}

export function selectMark(selected: number[], number: number, extend: boolean): number[] {
  return extend ? (selected.includes(number) ? selected : [...selected, number]) : [number];
}

export function keyAction(event: {
  key: string;
  metaKey: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  isComposing: boolean;
  keyCode: number;
  isTrusted: boolean;
  inComment: boolean;
  /** Focus is in a page input, textarea or contenteditable (not ours). */
  editing?: boolean;
  /** A mark is selected (its comment may be closed). */
  selected?: boolean;
  listOpen: boolean;
  /** The pen (📷) is on: Enter / Esc / ⌘Z belong to it. */
  drawing?: boolean;
}): "list" | "save" | "send" | "mode" | "mode-back" | "cancel" | "delete" | "pen-finish" | "pen-undo" | "pen-cancel" | null {
  if (!event.isTrusted || event.isComposing || event.keyCode === 229) return null;
  const command = event.metaKey || event.ctrlKey === true;
  if (event.listOpen && (["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"].includes(event.key) ||
      (/^[0-9]$/.test(event.key) && !command))) return "list";
  if (event.key === "Enter" && command) return "send";
  if (event.key === "Enter" && event.inComment && !event.shiftKey) return "save";
  if (event.drawing && !event.inComment && !event.editing) {
    if (event.key === "Enter") return "pen-finish";
    if (event.key === "Escape") return "pen-cancel";
    if (event.key.toLowerCase() === "z" && command) return "pen-undo";
  }
  if (event.key === "Escape" && (event.inComment || event.selected)) return "cancel";
  if (event.inComment || event.editing) return null;
  if (event.key === "Tab") return event.shiftKey ? "mode-back" : "mode";
  if ((event.key === "Delete" || event.key === "Backspace") && event.selected) return "delete";
  return null;
}

export function selectorFor(element: Element): string {
  if (element.id) return `#${escapeId(element.id)}`;
  const parts: string[] = [];
  let current: Element | null = element;
  while (current) {
    if (current.id) {
      parts.unshift(`#${escapeId(current.id)}`);
      break;
    }
    let index = 1;
    for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.tagName === current.tagName) index += 1;
    }
    parts.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${index})`);
    current = current.parentElement;
  }
  return parts.join(" > ");
}

function escapeId(id: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

export function documentRect(rect: { left: number; top: number; width: number; height: number }): Rect {
  return { x: rect.left + scrollOffset("x"), y: rect.top + scrollOffset("y"), width: rect.width, height: rect.height };
}

export function rangeText(rect: Rect, elements: Iterable<Element>, limit = 500): string {
  const words: string[] = [];
  const intersects = (box: DOMRect) => {
    const x = box.left + scrollOffset("x"), y = box.top + scrollOffset("y");
    return box.width > 0 && box.height > 0 && x + box.width >= rect.x &&
      x <= rect.x + rect.width && y + box.height >= rect.y && y <= rect.y + rect.height;
  };
  for (const element of elements) {
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
    }
    if (!intersects(element.getBoundingClientRect())) continue;
    // Read direct text nodes so ancestors cannot pull in text outside the rectangle.
    for (const node of element.childNodes) {
      if (node.nodeType !== 3 || !node.textContent?.trim()) continue;
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(node);
      if (intersects(range.getBoundingClientRect())) words.push(node.textContent.replace(/\s+/g, " ").trim());
    }
    if (words.join(" ").length >= limit) break;
  }
  return words.join(" ").slice(0, limit);
}

// The PDF viewer scrolls its own container instead of the window; it names that container here.
export function scrollOffset(axis: "x" | "y"): number {
  if (typeof window === "undefined") return 0;
  const root = (window as Window & { __rmpScrollRoot?: Element }).__rmpScrollRoot;
  return axis === "x" ? window.scrollX + (root?.scrollLeft ?? 0) : window.scrollY + (root?.scrollTop ?? 0);
}

export function newAnnotation(
  annotations: Annotation[],
  annotation: Omit<Annotation, "displayNumber" | "url" | "title">,
  /** The page's highest sent mark: new marks go on after it. */
  sent = 0,
): Annotation {
  // After every mark, not after their count: a mark sent alone (@Claude) leaves a gap among the unsent ones.
  return { ...annotation, displayNumber: Math.max(sent, ...annotations.map((a) => a.displayNumber)) + 1, url: location.href, title: document.title };
}

export type Clock = {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
};

export class DraftDebouncer {
  private handle: ReturnType<typeof setTimeout> | undefined;
  private running = Promise.resolve();

  constructor(private readonly clock: Clock, private readonly write: (annotations: Annotation[]) => Promise<void>) {}

  schedule(annotations: Annotation[]): void {
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle);
    const snapshot = annotations.map((annotation) => ({
      ...annotation,
      element: annotation.element && { ...annotation.element },
      imageRect: annotation.imageRect && { ...annotation.imageRect },
    }));
    this.handle = this.clock.setTimeout(() => {
      this.handle = undefined;
      void this.queue(snapshot);
    }, 300);
  }

  clear(): Promise<void> {
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle);
    this.handle = undefined;
    return this.queue([]);
  }

  private queue(annotations: Annotation[]): Promise<void> {
    this.running = this.running.then(() => this.write(annotations)).catch(() => {});
    return this.running;
  }
}

export function startTicketWatch(
  ticket: string,
  status: (ticket: string) => Promise<"new" | "read" | "missing" | null>,
  onRead: () => void,
  onPendingNew: () => void,
  clock: Clock = window,
): () => void {
  let stopped = false;
  const handles: ReturnType<typeof setTimeout>[] = [];
  const later = (callback: () => void, ms: number) => handles.push(clock.setTimeout(callback, ms));
  const stop = () => {
    stopped = true;
    handles.forEach((handle) => clock.clearTimeout(handle));
  };
  const readStatus = async () => {
    try { return await status(ticket); }
    catch { return null; }
  };
  const check = async () => {
    if (stopped) return;
    const result = await readStatus();
    if (stopped) return;
    if (result === "read") { stop(); onRead(); }
    else later(() => void check(), 3000);
  };
  later(() => void check(), 3000);
  later(() => {
    if (stopped) return;
    void readStatus().then((result) => {
      if (stopped) return;
      if (result === "read") { stop(); onRead(); }
      else if (result === "new") onPendingNew();
    });
  }, 60_000);
  later(stop, 600_000);
  return stop;
}

/** What the user pastes to hand a send over: `/rmp <ticket>` for Claude Code. Codex has no /rmp command, so it gets
 *  a sentence pointing at the rmp skill's instructions (the same words rmv queues). */
export function cueText(ticket: string, runtime?: string): string {
  return runtime === "codex"
    ? `rmp で赤ペンの注釈が届きました (チケット ${ticket})。~/.claude/skills/rmp/SKILL.md の手順で、このチケットの注釈を読んでください。`
    : `/rmp ${ticket}`;
}

export function startDeliveryWatch(
  ticket: string,
  route: string,
  status: (ticket: string) => Promise<"new" | "read" | "missing" | null>,
  onRead: () => void,
  copyText: (text: string, success: string) => Promise<void> | void,
  clock: Clock = window,
  runtime?: string,
): () => void {
  return startTicketWatch(ticket, status, onRead, () => {
    if (route === "pending") void copyText(cueText(ticket, runtime),
      runtime === "codex" ? "手で: 未読のためコピーしました" : `未読のため /rmp をコピーしました。${PASTE}`);
  }, clock);
}

// Why rmv did not type /rmp into the target (its 409 / 403 / 404 reason), so a manual copy says what to fix.
const MANUAL_WHY: Record<string, string> = {
  draft: "宛先の入力欄に書きかけがある",
  permission_pending: "宛先が許可か質問の返事を待っている",
  stale: "宛先の端末で別の会話が開かれている",
  unverified: "宛先の今の会話か入力欄を確かめられない",
  not_live: "宛先の端末が閉じているか動いていない",
  not_enabled: "rmv がこの拡張からの打ち込みを受け付けていない",
  unknown_session: "rmv がこの会話を知らない",
  rmv_unreachable: "rmv が動いていない",
  rmv_error: "rmv がエラーを返した (Codex ならキューに積めなかった)",
  inbox_deliver_error: "受信箱が herdr の pane に打ち込めなかった",
};

/** The badge on a row of the target list: none when the send arrives by itself, else what the user types to read it. */
export function rowBadge(delivery: string): string {
  return delivery === "now" ? "" : " [/rmp で受信]";
}

/** After a send that arrives by itself. */
export const SENT_NOW = "届けました";
/** After a send the conversation reads only when /rmp is typed there. */
export const SENT_NEXT = "受信箱に置きました。会話で /rmp と打つと読めます";
const PASTE = "会話に貼ると読めます";

/** After a send copied for the user to paste: what was copied, why it was not typed in, and what to do. */
export function manualToast(deliver?: string, ticket?: string, runtime?: string): string {
  const why = deliver ? MANUAL_WHY[deliver] : undefined;
  // ponytail: Codex keeps its old words (it copies a sentence, not /rmp) until its row and toasts are decided.
  if (runtime === "codex") return why ? `手で: ${why}ためコピーしました` : "手で: コピーしました";
  // 1-A as approved: the draft case says 入力欄 without 宛先の; the other reasons keep MANUAL_WHY's words.
  const said = deliver === "draft" ? "入力欄に書きかけがある" : why;
  return said ? `${said}ため打ち込まず、/rmp をコピーしました。${PASTE}` : `/rmp${ticket ? ` ${ticket}` : ""} をコピーしました。${PASTE}`;
}

/**
 * Asks the inbox for Claude's latest `point` on a send every 3 s for 30 min, and once more whenever `poke()` is called
 * (a tab back in view: background tabs' timers are slowed). A newer one is handed to onPoint. An inbox that does not
 * know /point stops the watch. The first failed ask goes to onFail (the asking goes on): a service worker older than
 * this page's script refuses rmp:point, and swallowing that left the user waiting for a frame that never came.
 */
export function startPointWatch(
  fetchPoint: () => Promise<PointResult>,
  onPoint: (point: PointReply) => void,
  onFail: (error: unknown) => void = () => {},
  clock: Clock = window,
): { stop: () => void; poke: () => void } {
  let stopped = false;
  let failed = false;
  let seen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = clock.setTimeout(() => stop(), 30 * 60_000);
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clock.clearTimeout(timer);
    clock.clearTimeout(deadline);
  };
  const check = async () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    let result: PointResult = null;
    try { result = await fetchPoint(); }
    catch (error) {
      if (!failed && !stopped) { failed = true; onFail(error); }
    }
    if (stopped) return;
    if (result === "unsupported") { stop(); return; }
    if (result && result.seq > seen) { seen = result.seq; onPoint(result); }
    timer = clock.setTimeout(() => void check(), 3000);
  };
  timer = clock.setTimeout(() => void check(), 3000);
  return { stop, poke: () => { if (!stopped) void check(); } };
}

/** The label of the reply box's checkbox: ticked, a reply goes to Claude at once (POST /reply); unticked
 *  (the default), it is saved and sent with the next marks. The only place the word is written. */
export const SEND_NOW_LABEL = "@Claude";

/** A key in the reply box under a sent mark. Shift+Enter is a new line (null, the browser's own);
 *  a key that commits a composition never saves or sends. */
export function replyKey(event: { key: string; metaKey: boolean; ctrlKey?: boolean; shiftKey?: boolean;
  isComposing: boolean; keyCode: number }, sendNow: boolean): "save" | "send-one" | "send-all" | null {
  if (event.isComposing || event.keyCode === 229 || event.key !== "Enter") return null;
  if (event.metaKey || event.ctrlKey === true) return sendNow ? "send-one" : "send-all";
  return event.shiftKey ? null : "save";
}

/** Asks for the page's conversations every 3 s while the page is visible, for as long as the bar's script lives:
 *  one ask at a time (a poke during one is kept for right after it), and a failed ask keeps what is shown. */
export function startThreadWatch<T>(
  ask: () => Promise<T | null>,
  show: (value: T) => void,
  clock: Clock & { hidden?: () => boolean } = window,
): { stop: () => void; poke: () => void } {
  let stopped = false, busy = false, again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hidden = clock.hidden ?? (() => document.visibilityState === "hidden");
  const check = async () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    if (busy) { again = true; return; }
    if (!hidden()) {
      busy = true;
      try { const value = await ask(); if (value !== null && !stopped) show(value); }
      catch { /* keep the last display */ }
      busy = false;
    }
    if (stopped) return;
    if (again) { again = false; void check(); return; }
    timer = clock.setTimeout(() => void check(), 3000);
  };
  void check();
  return { stop: () => { stopped = true; if (timer !== undefined) clock.clearTimeout(timer); }, poke: () => void check() };
}
