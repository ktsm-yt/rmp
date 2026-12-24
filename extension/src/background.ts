import {
  INBOX_AFTER_RMV, INBOX_BASE_URL, buildTargetList, closeMark, deliverViaInbox, deliverViaRmv, fetchInboxSessions, fetchPoint,
  fetchThreads, fetchTicketStatus, lastTargetAfterSend, pageUrl, parseLastTarget, postAnnotationsToInbox, postReply, probeRmvDeliver,
} from "./inboxSend";
import type { InboxSendReason, InboxSession, InboxSendResult, SessionsReply, TargetDelivery, TargetList } from "./inboxSend";
import type { Annotation } from "./types";
import { VIEWER, validMessage } from "./messages";

type Ways = { rmv: boolean; inbox: boolean };
export type DeliveryRoute = TargetDelivery | "pending";

export function deliveryRoute(
  result: Pick<InboxSendResult, "delivered" | "deliver">,
  session?: InboxSession,
): DeliveryRoute {
  if (result.delivered) return "now";
  if (result.deliver === "rmv_timeout" || result.deliver === "inbox_deliver_timeout") return "pending";
  // rmv's refusal describes the live terminal; don't also enqueue a hook delivery.
  if (result.deliver) return "manual";
  return session?.delivery === "next" ? "next" : "manual";
}

const unsent = (ok: boolean, reason: InboxSendReason): InboxSendResult => ({ ok, ticket: null, where: null, delivered: false, reason });

export function createBackground(api: typeof chrome, fetchImpl: typeof fetch = fetch) {
  // Finish injection before processing another action or command on the same tab.
  const activating = new Map<number, Promise<void>>();

  async function activateTab(tab: chrome.tabs.Tab, copy: boolean) {
    const tabId = tab.id;
    if (tabId === undefined) return;
    const url = tab.url ?? "";
    const pdfPath = (() => {
      try { return new URL(url).pathname.toLowerCase().endsWith(".pdf"); }
      catch { return false; }
    })();
    let pdf = pdfPath;
    if (!pdfPath) {
      try {
        const results = await api.scripting.executeScript({
          target: { tabId }, func: () => document.contentType === "application/pdf",
        });
        pdf = results[0]?.result === true;
      } catch { /* Restricted pages will report their injection error below. */ }
    }
    if (pdf) {
      await api.tabs.create({ url: api.runtime.getURL(`${VIEWER}?file=${encodeURIComponent(url)}`) });
      return;
    }
    try {
      const answer = await api.tabs.sendMessage(tabId, { type: copy ? "rmp:copy-tab-id" : "rmp:toggle" });
      if (answer && typeof answer.active === "boolean") return;
    } catch { /* No listener yet: inject once. */ }
    await api.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
    if (copy) await api.tabs.sendMessage(tabId, { type: "rmp:copy-tab-id" });
  }

  async function activate(tab: chrome.tabs.Tab, copy: boolean) {
    if (tab.id === undefined) return;
    const previous = activating.get(tab.id);
    const current = (previous ?? Promise.resolve()).catch(() => {}).then(() => activateTab(tab, copy));
    activating.set(tab.id, current);
    try { await current; }
    finally { if (activating.get(tab.id) === current) activating.delete(tab.id); }
  }

  async function targets(url: string, picked?: { sid: string | null }) {
    const last = parseLastTarget((await api.storage.local.get("lastTarget")).lastTarget);
    const [reply, extDeliver] = await Promise.all([
      fetchInboxSessions(url, last?.sid ?? "", { fetchImpl }),
      probeRmvDeliver({ fetchImpl }),
    ]);
    // The worker can stop while a comment is being written. Keep only how to reach a
    // known sid across restarts. Both delivery endpoints recheck the live conversation.
    let ways: Record<string, Ways> = {};
    if (reply.available) {
      ways = Object.fromEntries(reply.sessions.map((s) => [
        s.sid, { rmv: extDeliver && s.deliverable === true, inbox: s.direct === true },
      ]));
      try {
        // A late rmv response can hide every route. Keep the last one only for listed
        // sessions with no current route, and only for a future list failure.
        const previous: Record<string, Ways> = (await api.storage.session.get("ways")).ways ?? {};
        const saved = { ...ways };
        for (const [sid, way] of Object.entries(ways)) {
          // equivalent: !way.rmv && !way.inbox && previous[sid] → (!way.rmv && !way.inbox) because: without a previous route this keeps undefined, and a send treats a missing way like { rmv: false, inbox: false }.
          if (!way.rmv && !way.inbox && previous[sid]) saved[sid] = previous[sid];
        }
        await api.storage.session.set({ ways: saved });
      } catch { /* The fresh list still works for this send. */ }
    } else {
      try { ways = (await api.storage.session.get("ways")).ways ?? {}; }
      catch { /* Still store the send for manual delivery. */ }
    }
    return { reply, ways, rmvUp: extDeliver, list: buildTargetList(reply, last, picked ?? null, extDeliver) };
  }

  async function remember(result: Pick<InboxSendResult, "reason">, to: string | null, reply: SessionsReply, noTarget: boolean) {
    const session = reply.available ? reply.sessions.find((s) => s.sid === to) : undefined;
    const change = lastTargetAfterSend(result, {
      to, toCwd: session?.cwd, toLabel: session?.label || session?.name, noTarget,
    });
    if (change === "clear") await api.storage.local.remove("lastTarget");
    else if (change) await api.storage.local.set({ lastTarget: change.set });
  }

  type Targets = { reply: SessionsReply; list: TargetList; ways: Record<string, Ways>; rmvUp: boolean };

  async function post(annotations: Annotation[], to: string | null, context: Targets) {
    const result = await postAnnotationsToInbox(annotations, { to, fetchImpl });
    if (result.reason !== "stored") return { kind: "sent", result, route: "manual" as DeliveryRoute };
    return deliver(result, to, context);
  }

  // A stored send (marks, or one reply from its card) handed to its target the same way.
  async function deliver(result: InboxSendResult, to: string | null, { reply, ways, rmvUp }: Targets) {
    const session = reply.available ? reply.sessions.find((s) => s.sid === to) : undefined;
    // equivalent: to && result.ticket → (to) because: both callers return before this unless the inbox stored the send, and a stored send always has a ticket.
    if (to && result.ticket) {
      const way = ways[to];
      // rmv first, as before. The inbox types into the herdr pane itself only when rmv is not there
      // to (not running, not opted in, does not know the session); never after rmv may have typed.
      let delivery = way?.rmv && (rmvUp || !way.inbox) ? await deliverViaRmv(to, result.ticket, { fetchImpl }) : null;
      if (way?.inbox && (!delivery || INBOX_AFTER_RMV.has(delivery.reason)))
        delivery = await deliverViaInbox(to, result.ticket, { fetchImpl });
      if (delivery) {
        result.delivered = delivery.delivered;
        result.deliver = delivery.reason;
        result.via = delivery.via;
      }
    }
    return { kind: "sent", result, route: deliveryRoute(result, session) };
  }

  async function handle(raw: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> {
    if (!validMessage(raw, sender, api.runtime.id, api.runtime.getURL(VIEWER))) throw new Error("拡張への依頼が不正です");
    let tabId = sender.tab?.id;
    if (tabId === undefined && sender.url?.startsWith(api.runtime.getURL(VIEWER))) {
      const documentId = (sender as chrome.runtime.MessageSender & { documentId?: string }).documentId;
      const contexts = documentId && api.runtime.getContexts ? await api.runtime.getContexts({ documentIds: [documentId] }) : [];
      if (contexts.length === 1 && Number.isInteger(contexts[0].tabId) && contexts[0].tabId! >= 0) tabId = contexts[0].tabId;
    }
    switch (raw.type) {
      case "rmp:init": {
        if (tabId === undefined) throw new Error("PDF ビューアのタブ ID を取得できませんでした");
        return { tabId, list: (await targets(raw.url)).list };
      }
      case "rmp:targets": return (await targets(raw.url, raw.picked)).list;
      case "rmp:pick": {
        const { reply } = await targets(raw.url, { sid: raw.sid });
        await remember({ reason: "stored" }, raw.sid, reply, raw.sid === null);
        return { ok: true };
      }
      case "rmp:send": {
        // A saved reply may only speak in this page's conversations: its URL is the sender's (the inbox compares).
        const page = pageUrl(sender.url);
        const annotations = raw.annotations.map((a) => a.kind === "reply" ? { ...a, url: page } : a);
        const replies = annotations.filter((a) => a.kind === "reply");
        // Each conversation's own target. Judgment 4 = B: a saved reply always goes back to the target its
        // conversation was sent to, as a reply sent from its card does; only one for the bar's target rides along.
        const own = new Map<string, string>();
        if (replies.length) {
          const threads = await fetchThreads(page, { fetchImpl });
          if (!Array.isArray(threads)) return { kind: "sent", result: unsent(false, "inbox_error"), route: "manual" };
          for (const thread of threads) own.set(thread.ticket, thread.sid);
        }
        const away = (a: Annotation) => a.kind === "reply" && own.has(a.thread!);
        let main = annotations.filter((a) => !away(a));
        const context = await targets(raw.url, raw.picked);
        let to: string | null = null;
        if (main.length) {
          if (context.list.decision.action === "pick") return { kind: "pick", list: context.list };
          to = context.list.decision.to;
        }
        const groups = new Map<string | null, Annotation[]>();
        for (const a of replies.filter(away)) {
          const sid = own.get(a.thread!) || null;
          if (main.length && sid === to) main.push(a);
          else groups.set(sid, [...groups.get(sid) ?? [], a]);
        }
        main = [...main.filter((a) => a.kind !== "reply"), ...main.filter((a) => a.kind === "reply")];
        const sent = main.length ? await post(main, to, context) : { kind: "sent", result: unsent(true, "empty"), route: "manual" as DeliveryRoute };
        if (main.length && sent.result.reason === "stored") await remember(sent.result, to, context.reply, raw.picked?.sid === null).catch(() => {});
        // One send per other target, sent whatever became of the first: never resent by itself (Plans 13),
        // the page shows which arrived and keeps the replies that did not.
        const others = [];
        for (const [sid, group] of groups) others.push({ replyIds: group.map((a) => a.replyId!), ...await post(group, sid, context) });
        return { ...sent, others };
      }
      case "rmp:threads": return { threads: await fetchThreads(pageUrl(sender.url), { fetchImpl }) };
      case "rmp:reply": {
        const { result, sid } = await postReply({ ticket: raw.ticket, n: raw.n, text: raw.text, url: pageUrl(sender.url), replyId: raw.replyId }, { fetchImpl });
        if (!result.ok) return { kind: "sent", result, route: "manual" };
        return deliver(result, sid || null, await targets(pageUrl(sender.url)));
      }
      case "rmp:close": return { ok: await closeMark({ ticket: raw.ticket, n: raw.n, url: pageUrl(sender.url) }, { fetchImpl }) };
      case "rmp:draft": {
        if (tabId === undefined) throw new Error("PDF ビューアのタブ ID を取得できませんでした");
        const response = await fetchImpl(`${INBOX_BASE_URL}/draft`, {
          method: "POST", body: JSON.stringify({ tabId, url: raw.url, title: raw.title, annotations: raw.annotations }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("下書きを保存できませんでした");
        return { ok: true };
      }
      case "rmp:capture": {
        if (tabId === undefined) throw new Error("PDF ビューアの撮影はページ側で行います");
        const [active] = await api.tabs.query({ active: true, windowId: sender.tab!.windowId });
        if (active?.id !== tabId) throw new Error("撮影するタブを開いてください");
        return { image: await api.tabs.captureVisibleTab(sender.tab!.windowId!, { format: "jpeg", quality: 80 }) };
      }
      case "rmp:status": return fetchTicketStatus(raw.ticket, { fetchImpl });
      // Wrapped: a bare null reply cannot be told from "no listener".
      case "rmp:point": return { point: await fetchPoint(raw.ticket, { fetchImpl }) };
    }
  }
  return { activate, handle };
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) {
  const background = createBackground(chrome);
  const report = (error: unknown) => console.error("Red Marker Page:", error);
  // A page the extension may not enter (Web Store, sign-in, Chrome's PDF viewer...) shows no toast,
  // so mark the toolbar icon for a few seconds instead of failing silently.
  const failed = (tabId: number | undefined) => (error: unknown) => {
    report(error);
    if (tabId === undefined) return;
    void chrome.action.setBadgeText({ tabId, text: "×" });
    void chrome.action.setTitle({ tabId, title: "このページでは注釈できません (拡張が入れないページです)" });
    setTimeout(() => {
      void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
      void chrome.action.setTitle({ tabId, title: "Red Marker Page" }).catch(() => {});
    }, 4_000);
  };
  // rmv side panel. sidePanel.open needs the user gesture, so it runs before any await.
  // ponytail: Dia may refuse the open on ⌘Enter; then the shortcut opens it.
  const panels = new Map<number, chrome.runtime.Port>();
  let lastWindowId: number | undefined;
  // ego's agent Spaces open tabs in their own windows, so the event's window is not the user's.
  // Ask the browser which window the user touched last instead.
  const trackWindow = () => {
    void chrome.windows.getLastFocused().then((window_) => { lastWindowId = window_.id; }).catch(() => {});
  };
  chrome.windows.onFocusChanged.addListener(trackWindow);
  chrome.tabs.onActivated.addListener(trackWindow);
  trackWindow();
  chrome.runtime.onConnect.addListener((port) => {
    const windowId = Number(/^rmp-panel:(\d+)$/.exec(port.name)?.[1]);
    if (port.sender?.id !== chrome.runtime.id || !Number.isInteger(windowId)) return;
    panels.set(windowId, port);
    port.onDisconnect.addListener(() => { if (panels.get(windowId) === port) panels.delete(windowId); });
  });
  const openPanel = (windowId: number | undefined) => {
    // Firefox has no sidePanel; its sidebar opens from the toolbar or _execute_sidebar_action.
    if (windowId !== undefined) chrome.sidePanel?.open({ windowId }).catch(report);
  };

  chrome.action.onClicked.addListener((tab) => { void background.activate(tab, false).catch(failed(tab.id)); });
  chrome.commands.onCommand.addListener((command, commandTab) => {
    if (command === "open-rmv-panel") {
      // Dia may hand the shortcut no tab; then use the window focused last.
      const windowId = commandTab?.windowId ?? lastWindowId;
      const open = windowId === undefined ? undefined : panels.get(windowId);
      if (open) open.postMessage("close");
      else openPanel(windowId);
      return;
    }
    if (command !== "toggle-annotate" && command !== "copy-tab-id") return;
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (tab) return background.activate(tab, command === "copy-tab-id").catch(failed(tab.id));
    }).catch(report);
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === "rmp:send" && sender.id === chrome.runtime.id) openPanel(sender.tab?.windowId);
    void background.handle(message, sender).then(respond, (error) => {
      respond({ error: error instanceof Error ? error.message : "処理できませんでした" });
    });
    return true;
  });
}
