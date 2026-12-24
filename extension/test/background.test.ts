import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackground } from "../src/background";

const sid = "11111111-1111-1111-1111-111111111111";
const sender = { id: "extension", tab: { id: 12, windowId: 3 }, frameId: 0 };
function fixture() {
  const session: Record<string, unknown> = {};
  const api = {
    runtime: { id: "extension", getURL: (path: string) => `chrome-extension://extension/${path}`, getContexts: vi.fn().mockResolvedValue([]) },
    tabs: { sendMessage: vi.fn().mockRejectedValue(new Error("absent")), captureVisibleTab: vi.fn().mockResolvedValue("data:image/jpeg;base64,YQ=="), create: vi.fn(), query: vi.fn().mockResolvedValue([sender.tab]) },
    scripting: { executeScript: vi.fn().mockResolvedValue([{ result: false }]) },
    storage: {
      local: { get: vi.fn().mockResolvedValue({}), set: vi.fn(), remove: vi.fn() },
      session: {
        get: vi.fn(async (key: string) => ({ [key]: session[key] })),
        set: vi.fn(async (items) => { Object.assign(session, structuredClone(items)); }),
      },
    },
  };
  const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [{ sid, name: "会話", cwd: "/repo", updatedAt: 1, delivery: "next" }] }));
    if (input.endsWith("/ext/deliver")) return new Response("", { status: 403 });
    if (input.endsWith("/done")) return new Response(JSON.stringify({ ticket: "20261025-223344-123456", where: "new" }));
    return new Response("{}");
  });
  const restart = () => createBackground(api as unknown as typeof chrome, fetchImpl as typeof fetch);
  return { api, fetchImpl, background: restart(), restart };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("background", () => {
  it("injects once and then asks the existing content script to toggle", async () => {
    const { api, background } = fixture();
    await background.activate({ id: 12, windowId: 3, url: "https://example.com" }, false);
    expect(api.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 12 }, files: ["overlay.js"] });
    api.tabs.sendMessage.mockResolvedValue({ active: false });
    await background.activate({ id: 12, url: "https://example.com" }, false);
    expect(api.scripting.executeScript.mock.calls.filter(([arg]) => "files" in arg)).toHaveLength(1);
  });
  it("opens viewer for a PDF path without injecting the overlay", async () => {
    const { api, background } = fixture();
    const url = "https://example.com/document.PDF?q=1";
    await background.activate({ id: 12, url }, false);
    expect(api.tabs.create).toHaveBeenCalledWith({ url: `chrome-extension://extension/pdfjs/web/viewer.html?file=${encodeURIComponent(url)}` });
    expect(api.scripting.executeScript).not.toHaveBeenCalled();
  });
  it("detects a PDF content type and routes it to viewer", async () => {
    const { api, background } = fixture();
    api.scripting.executeScript.mockResolvedValue([{ result: true }]);
    await background.activate({ id: 12, url: "https://example.com/download" }, false);
    expect(api.tabs.create).toHaveBeenCalledOnce();
    expect(api.scripting.executeScript.mock.calls.some(([arg]) => "files" in arg)).toBe(false);
  });
  it("copy command injects first without toggling an active overlay off", async () => {
    const { api, background } = fixture();
    api.tabs.sendMessage.mockRejectedValueOnce(new Error("absent")).mockResolvedValue({ active: true });
    await background.activate({ id: 12, url: "https://example.com" }, true);
    expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(12, { type: "rmp:copy-tab-id" });
    expect(api.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 12 }, files: ["overlay.js"] });
  });
  it("captures the sender's window with JPEG quality 80", async () => {
    const { api, background } = fixture();
    expect(await background.handle({ type: "rmp:capture" }, sender)).toEqual({ image: "data:image/jpeg;base64,YQ==" });
    expect(api.tabs.captureVisibleTab).toHaveBeenCalledWith(3, { format: "jpeg", quality: 80 });
  });
  it("uses the sender tab ID for drafts and never trusts a page-supplied ID", async () => {
    const { fetchImpl, background } = fixture();
    await background.handle({ type: "rmp:draft", url: "https://example.com", title: "題", annotations: [] }, sender);
    expect(JSON.parse(fetchImpl.mock.calls[0][1]!.body as string)).toEqual({ tabId: 12, url: "https://example.com", title: "題", annotations: [] });
    await expect(background.handle({ type: "rmp:draft", tabId: 99, url: "x", title: "", annotations: [] }, sender)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("uses the exact viewer document context and rejects an unresolved viewer tab", async () => {
    const { api, background } = fixture();
    api.runtime.getContexts.mockResolvedValue([{ tabId: 41 }]);
    const viewer = { id: "extension", url: "chrome-extension://extension/pdfjs/web/viewer.html", documentId: "viewer-doc", frameId: 0 };
    await expect(background.handle({ type: "rmp:init", url: viewer.url }, viewer)).resolves.toMatchObject({ tabId: 41 });
    expect(api.runtime.getContexts).toHaveBeenCalledWith({ documentIds: ["viewer-doc"] });
    api.runtime.getContexts.mockResolvedValue([{ tabId: 41 }, { tabId: 42 }]);
    await expect(background.handle({ type: "rmp:init", url: viewer.url }, viewer)).rejects.toThrow("タブ ID");
    api.runtime.getContexts.mockResolvedValue([{ tabId: -1 }]);
    await expect(background.handle({ type: "rmp:init", url: viewer.url }, viewer)).rejects.toThrow("タブ ID");
  });
  it("returns a picker on first send, then stores to the explicit target and uses its hook", async () => {
    const { api, fetchImpl, background } = fixture();
    const request = { type: "rmp:send", url: "https://example.com", annotations: [{ kind: "dom", displayNumber: 1 }] };
    expect(await background.handle(request, sender)).toMatchObject({ kind: "pick", list: { decision: { action: "pick" } } });
    expect(fetchImpl.mock.calls.some(([url]) => url.endsWith("/done"))).toBe(false);
    expect(await background.handle({ ...request, picked: { sid } }, sender)).toMatchObject({ kind: "sent", result: { reason: "stored" }, route: "next" });
    expect(api.storage.local.set).toHaveBeenCalledWith({ lastTarget: { sid, cwd: "/repo", label: "会話" } });
    const done = fetchImpl.mock.calls.find(([url]) => url.endsWith("/done"));
    expect(done?.[1]?.headers).toEqual({ "X-RMP-To": sid });
  });
  it("persists an empty-mark destination choice", async () => {
    const { api, background } = fixture();
    expect(await background.handle({ type: "rmp:pick", url: "https://example.com", sid }, sender)).toEqual({ ok: true });
    expect(api.storage.local.set).toHaveBeenCalledWith({ lastTarget: { sid, cwd: "/repo", label: "会話" } });
  });
});

describe("delivery route", () => {
  it("uses next only for a registered hook when no immediate attempt failed", async () => {
    const { deliveryRoute } = await import("../src/background");
    const session = { sid, name: "", cwd: "", updatedAt: 0, match: null, last: false, delivery: "next" as const };
    expect(deliveryRoute({ delivered: true }, session)).toBe("now");
    expect(deliveryRoute({ delivered: false }, session)).toBe("next");
    expect(deliveryRoute({ delivered: false })).toBe("manual");
    for (const deliver of ["stale", "permission_pending", "draft", "unverified", "not_live", "not_enabled", "rmv_unreachable"] as const) {
      expect(deliveryRoute({ delivered: false, deliver }, session)).toBe("manual");
    }
    expect(deliveryRoute({ delivered: false, deliver: "rmv_timeout" }, session)).toBe("pending");
  });
});


describe("stored-send delivery integration", () => {
  const request = { type: "rmp:send", url: "https://example.com", picked: { sid }, annotations: [{ kind: "dom", displayNumber: 1 }] };
  it.each([
    [200, '{"ok":true,"via":"orca"}', "now", "delivered"],
    [409, "stale", "manual", "stale"],
    [409, "permission pending", "manual", "permission_pending"],
    [409, "draft", "manual", "draft"],
    [409, "unverified", "manual", "unverified"],
    [409, "not live", "manual", "not_live"],
    [403, "forbidden", "manual", "not_enabled"],
  ])("stores before rmv delivery: %s %s", async (status, body, route, deliver) => {
    const { background, fetchImpl } = fixture();
    const calls: string[] = [];
    fetchImpl.mockImplementation(async (url, init) => {
      calls.push(url.endsWith("/ext/deliver") ? (init?.body === "{}" ? "probe" : "deliver") : url.split("/").pop()!);
      if (url.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [{ sid, deliverable: true, delivery: "next" }] }));
      if (url.endsWith("/done")) return new Response(JSON.stringify({ ticket: "20261025-223344-123456" }));
      return new Response(init?.body === "{}" ? "" : String(body), { status: init?.body === "{}" ? 400 : Number(status) });
    });
    expect(await background.handle(request, sender)).toMatchObject({ kind: "sent", result: { ok: true, deliver }, route });
    expect(calls.indexOf("done")).toBeLessThan(calls.indexOf("deliver"));
  });
  it("returns pending after eight seconds, never retries the send", async () => {
    vi.useFakeTimers();
    const { background, fetchImpl } = fixture();
    fetchImpl.mockImplementation(async (url, init) => {
      if (url.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [{ sid, deliverable: true }] }));
      if (url.endsWith("/done")) return new Response(JSON.stringify({ ticket: "20261025-223344-123456" }));
      if (init?.body === "{}") return new Response("", { status: 400 });
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("abort"))));
    });
    const pending = background.handle(request, sender);
    await vi.advanceTimersByTimeAsync(7999);
    let finished = false;
    void pending.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ route: "pending", result: { ok: true, deliver: "rmv_timeout" } });
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/done"))).toHaveLength(1);
  });
  it("an inbox timeout preserves uncertainty and does not call rmv delivery or retry", async () => {
    vi.useFakeTimers();
    const { background, fetchImpl, api } = fixture();
    fetchImpl.mockImplementation(async (url, init) => {
      if (url.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [{ sid }] }));
      if (url.endsWith("/ext/deliver")) return new Response("", { status: 403 });
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("abort"))));
    });
    const pending = background.handle(request, sender);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ result: { ok: false, reason: "inbox_timeout" } });
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/done"))).toHaveLength(1);
    expect(api.storage.local.set).not.toHaveBeenCalled();
  });
});

describe("rmv first, then the inbox's own herdr delivery", () => {
  const request = { type: "rmp:send", url: "https://example.com", picked: { sid }, annotations: [{ kind: "dom", displayNumber: 1 }] };
  // rmv: "off" = not running / "on" = opted in, answering /ext/deliver with status + body
  function run(rmv: "off" | { status: number; body: string } | "hang", session: Record<string, unknown>, inbox = { status: 200, body: '{"ok":true,"via":"herdr"}' }) {
    const { background, fetchImpl } = fixture();
    const calls: string[] = [];
    fetchImpl.mockImplementation(async (url, init) => {
      if (url.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [{ sid, delivery: "next", ...session }] }));
      if (url.endsWith("/done")) return new Response(JSON.stringify({ ticket: "20261025-223344-123456" }));
      if (url.endsWith("/ext/deliver")) {
        if (rmv === "off") throw new TypeError("Failed to fetch");
        if (init?.body === "{}") return new Response("", { status: 400 });
        calls.push("rmv");
        if (rmv === "hang") return new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("abort"))));
        return new Response(rmv.body, { status: rmv.status });
      }
      if (url.endsWith("/deliver")) { calls.push("inbox"); return new Response(inbox.body, { status: inbox.status }); }
      return new Response("{}");
    });
    return { pending: background.handle(request, sender), calls };
  }

  it("rmv not running: the inbox types into the herdr pane", async () => {
    const { pending, calls } = run("off", { direct: true });
    expect(await pending).toMatchObject({ route: "now", result: { delivered: true, deliver: "delivered", via: "herdr" } });
    expect(calls).toEqual(["inbox"]);
  });

  it("rmv running and able to reach it: only rmv types", async () => {
    const { pending, calls } = run({ status: 200, body: '{"ok":true,"via":"herdr"}' }, { direct: true, deliverable: true });
    expect(await pending).toMatchObject({ route: "now", result: { delivered: true } });
    expect(calls).toEqual(["rmv"]);
  });

  it.each([
    ["stale", "stale"], ["permission pending", "permission_pending"], ["draft", "draft"], ["unverified", "unverified"], ["not live", "not_live"],
  ])("rmv's 409 %s goes to 手で without asking the inbox", async (body, deliver) => {
    const { pending, calls } = run({ status: 409, body }, { direct: true, deliverable: true });
    expect(await pending).toMatchObject({ route: "manual", result: { delivered: false, deliver } });
    expect(calls).toEqual(["rmv"]);
  });

  it("rmv's timeout is pending and never handed to the inbox (rmv may still type it)", async () => {
    vi.useFakeTimers();
    const { pending, calls } = run("hang", { direct: true, deliverable: true });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toMatchObject({ route: "pending", result: { deliver: "rmv_timeout" } });
    expect(calls).toEqual(["rmv"]);
  });

  it("rmv does not know the session (404): the inbox tries", async () => {
    const { pending, calls } = run({ status: 404, body: "unknown session" }, { direct: true, deliverable: true });
    expect(await pending).toMatchObject({ route: "now", result: { delivered: true } });
    expect(calls).toEqual(["rmv", "inbox"]);
  });

  it("the inbox refusing (draft) falls back to 手で", async () => {
    const { pending, calls } = run("off", { direct: true }, { status: 409, body: "draft: 宛先の入力欄に書きかけがある" });
    expect(await pending).toMatchObject({ route: "manual", result: { delivered: false, deliver: "draft" } });
    expect(calls).toEqual(["inbox"]);
  });

  it("not direct and rmv off: nobody types", async () => {
    const { pending, calls } = run("off", { direct: false });
    expect(await pending).toMatchObject({ route: "next", result: { delivered: false } });
    expect(calls).toEqual([]);
  });
});

describe("delivery when the session list times out", () => {
  const other = "22222222-2222-2222-2222-222222222222";
  const url = "https://example.com";
  const request = { type: "rmp:send", url, annotations: [{ kind: "dom", displayNumber: 1 }] };
  const picked = { ...request, picked: { sid } };
  const ticket = "20261025-223344-123456";
  const manual = { route: "manual", result: { reason: "stored", delivered: false } };
  const routes = [
    { via: "rmv", session: { sid, deliverable: true, direct: true } },
    { via: "inbox", session: { sid, direct: true } },
  ];

  function setup(status = 200, probe = 400) {
    vi.useFakeTimers();
    const f = fixture();
    const stored: (string | null)[] = [];
    const deliveries: { via: string; sid: string; ticket: string }[] = [];
    const lists: unknown[][] = [];
    let slowProbe = false;
    f.fetchImpl.mockImplementation(async (input, init) => {
      if (input.includes("/sessions?") && lists.length) return Response.json({ sessions: lists.shift() });
      if (init?.body === "{}" && !slowProbe) return new Response("", { status: probe });
      if (input.includes("/sessions?") || init?.body === "{}")
        return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("abort"))));
      if (input.endsWith("/done")) {
        stored.push(new Headers(init?.headers).get("X-RMP-To"));
        return Response.json({ ticket });
      }
      if (input.endsWith("/reply")) return Response.json({ ticket, sid });
      if (!input.endsWith("/deliver")) throw new Error(input);
      const via = input.endsWith("/ext/deliver") ? "rmv" : "inbox";
      deliveries.push({ via, ...JSON.parse(init!.body as string) });
      return status === 409 ? new Response("not live", { status }) : Response.json({ ok: true });
    });
    async function load(...sessions: unknown[]) {
      lists.push(sessions);
      return f.background.handle({ type: "rmp:targets", url }, sender);
    }
    async function send(message: unknown) {
      const pending = f.restart().handle(message, { ...sender, url });
      await vi.advanceTimersByTimeAsync(800);
      return pending;
    }
    return { load, send, stored, deliveries, lists, storage: f.api.storage.session, delayProbe: () => { slowProbe = true; } };
  }

  it.each(["slow probe", "not deliverable"])("keeps the last route across a list with no route: %s", async (cause) => {
    const { load, send, deliveries, delayProbe } = setup();
    await load({ sid, deliverable: true });
    if (cause === "slow probe") delayProbe();
    const refresh = load({ sid, deliverable: cause === "slow probe" });
    await vi.advanceTimersByTimeAsync(600);
    await refresh;
    expect(await send(picked)).toMatchObject({ route: "now", result: { delivered: true } });
    expect(deliveries).toEqual([{ via: "rmv", sid, ticket }]);
  });

  it("uses only the inbox when the current rmv probe times out", async () => {
    const { load, send, deliveries, delayProbe } = setup();
    await load({ sid, deliverable: true, direct: true });
    delayProbe();
    expect(await send(picked)).toMatchObject({ route: "now", result: { delivered: true } });
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it("replaces both old routes when the newer list offers only the inbox", async () => {
    const { load, send, deliveries } = setup();
    await load({ sid, deliverable: true, direct: true });
    await load({ sid, direct: true });
    expect(await send(picked)).toMatchObject({ route: "now" });
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it("drops the old inbox route when the newer list offers only rmv", async () => {
    const { load, send, deliveries, delayProbe } = setup();
    await load({ sid, deliverable: true, direct: true });
    await load({ sid, deliverable: true });
    delayProbe();
    await send(picked);
    expect(deliveries).toEqual([{ via: "rmv", sid, ticket }]);
  });

  it("remembers a route from a first list that also has a conversation without one", async () => {
    const { load, send, deliveries } = setup();
    await load({ sid: other }, { sid, direct: true });
    expect(await send(picked)).toMatchObject({ route: "now" });
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it("keeps each conversation's own route", async () => {
    const { load, send, deliveries } = setup();
    await load({ sid: other, deliverable: true }, { sid, direct: true });
    await load({ sid: other }, { sid });
    await send(picked);
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it.each([[400, "now"], [403, "next"]])("offers and uses rmv only when it accepts the extension: probe %i", async (probe, route) => {
    const { load, send, deliveries, lists } = setup(200, probe);
    const session = { sid, delivery: "next", deliverable: true };
    expect(await load(session)).toMatchObject({ options: [{ sid, delivery: route }] });
    lists.push([session]);
    expect(await send(picked)).toMatchObject({ route });
    expect(deliveries).toEqual(route === "now" ? [{ via: "rmv", sid, ticket }] : []);
  });

  it("does not use a kept route while the current list answers", async () => {
    const { load, send, deliveries, lists } = setup();
    await load({ sid, deliverable: true });
    lists.push([{ sid }]);
    expect(await send(picked)).toMatchObject(manual);
    expect(deliveries).toEqual([]);
  });

  it.each(routes)("delivers via $via after background restart", async ({ via, session }) => {
    const { load, send, deliveries } = setup();
    await load(session);
    expect(await send(picked)).toMatchObject({ route: "now", result: { delivered: true } });
    expect(deliveries).toEqual([{ via, sid, ticket }]);
  });

  it("stores for manual delivery without a previous list", async () => {
    const { send, deliveries } = setup();
    expect(await send(picked)).toMatchObject(manual);
    expect(deliveries).toEqual([]);
  });

  it.each(routes)("keeps a stored send manual when $via refuses a closed conversation", async ({ via, session }) => {
    const { load, send, deliveries } = setup(409);
    await load(session);
    expect(await send(picked)).toMatchObject(manual);
    expect(deliveries).toEqual([{ via, sid, ticket }]);
  });

  it("stores and delivers only to the selected second conversation", async () => {
    const { load, send, stored, deliveries } = setup();
    await load({ sid: other, deliverable: true }, { sid, direct: true });
    expect(await send(picked)).toMatchObject({ route: "now" });
    expect(stored).toEqual([sid]);
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it("does not type if the selected conversation disappeared from the last list", async () => {
    const { load, send, stored, deliveries } = setup();
    await load({ sid, direct: true });
    await load({ sid: other, direct: true });
    expect(await send(picked)).toMatchObject(manual);
    expect(stored).toEqual([sid]);
    expect(deliveries).toEqual([]);
  });

  it("never chooses a destination from the last list", async () => {
    const { load, send, stored, deliveries } = setup();
    await load({ sid, direct: true });
    expect(await send(request)).toMatchObject(manual);
    expect(stored).toEqual([null]);
    expect(deliveries).toEqual([]);
  });

  it("delivers a card reply to the conversation returned by /reply", async () => {
    const { load, send, deliveries } = setup();
    await load({ sid: other, deliverable: true }, { sid, direct: true });
    const reply = { type: "rmp:reply", ticket: "20261025-223344-111111", n: 1, text: "続き", replyId: other };
    expect(await send(reply)).toMatchObject({ route: "now", result: { delivered: true } });
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });

  it("still sends when session storage fails", async () => {
    const { lists, send, deliveries, storage } = setup();
    storage.set.mockRejectedValueOnce(new Error("write failed"));
    lists.push([{ sid, direct: true }]);
    expect(await send(picked)).toMatchObject({ route: "now", result: { delivered: true } });
    storage.get.mockRejectedValueOnce(new Error("read failed"));
    expect(await send(picked)).toMatchObject(manual);
    expect(deliveries).toEqual([{ via: "inbox", sid, ticket }]);
  });
});

describe("conversations next to marks", () => {
  const other = "22222222-2222-2222-2222-222222222222";
  const T1 = "20261025-223344-111111", T2 = "20261025-223344-222222";
  const page = { ...sender, url: "https://example.com/a#top" };
  const reply = (thread: string, n: number) => ({ kind: "reply", displayNumber: n, thread, replyId: `0f3c5e4a-1111-4222-8333-44445555666${n}`, comment: "返信", url: "https://evil.example/" });
  function withThreads(status = 200) {
    const f = fixture();
    const base = f.fetchImpl.getMockImplementation()!;
    f.fetchImpl.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/threads")) return status === 200
        ? new Response(JSON.stringify({ threads: [{ ticket: T1, title: "", sid, marks: [] }, { ticket: T2, title: "", sid: other, marks: [] }] }))
        : new Response("", { status });
      if (url.includes("/sessions?")) return new Response(JSON.stringify({ sessions: [sid, other].map((s) => ({ sid: s, name: "", cwd: "", updatedAt: 1, delivery: "next" })) }));
      if (url.endsWith("/reply")) return new Response(JSON.stringify({ ticket: "20261025-223344-333333", sid: other, where: "new" }));
      return base(url, init);
    });
    const dones = () => f.fetchImpl.mock.calls.filter(([url]) => url.endsWith("/done"))
      .map(([, init]) => ({ to: (init!.headers as Record<string, string> | undefined)?.["X-RMP-To"] ?? null, annotations: JSON.parse(init!.body as string) }));
    return { ...f, dones };
  }
  it("sends each saved reply to its own conversation's target: the bar's one rides along, others go separately", async () => {
    const { background, dones } = withThreads();
    const result = await background.handle({ type: "rmp:send", url: page.url, picked: { sid },
      annotations: [reply(T1, 2), { kind: "dom", displayNumber: 3 }, reply(T2, 1)] }, page);
    const sends = dones();
    expect(sends).toHaveLength(2);
    expect(sends[0].to).toBe(sid);
    expect(sends[0].annotations.map((a: { kind: string }) => a.kind)).toEqual(["dom", "reply"]);
    expect(sends[1].to).toBe(other);
    expect(sends[1].annotations).toMatchObject([{ kind: "reply", thread: T2, url: "https://example.com/a" }]);
    expect(result).toMatchObject({ kind: "sent", result: { reason: "stored" }, others: [{ replyIds: [reply(T2, 1).replyId], result: { reason: "stored" } }] });
  });
  it("a send of replies only needs no target pick and makes no main send", async () => {
    const { background, dones } = withThreads();
    const result = await background.handle({ type: "rmp:send", url: page.url, annotations: [reply(T2, 1)] }, page);
    expect(result).toMatchObject({ kind: "sent", result: { reason: "empty" }, others: [{ result: { reason: "stored" } }] });
    expect(dones().map((s) => s.to)).toEqual([other]);
  });
  it("sends nothing when the conversations cannot be read", async () => {
    const { background, dones } = withThreads(500);
    expect(await background.handle({ type: "rmp:send", url: page.url, picked: { sid }, annotations: [reply(T1, 1)] }, page))
      .toMatchObject({ kind: "sent", result: { ok: false, reason: "inbox_error" } });
    expect(dones()).toHaveLength(0);
  });
  it("asks the inbox with the sender's page, delivers a reply to its conversation's target, and reports an old inbox", async () => {
    const { background, fetchImpl } = withThreads();
    // "next" only comes from the session the inbox named (other); an unknown target would be 手で.
    expect(await background.handle({ type: "rmp:reply", ticket: T2, n: 1, text: "続き", replyId: reply(T2, 1).replyId }, page))
      .toMatchObject({ kind: "sent", result: { ok: true }, route: "next" });
    const sent = fetchImpl.mock.calls.find(([url]) => url.endsWith("/reply"))!;
    expect(JSON.parse(sent[1]!.body as string)).toMatchObject({ ticket: T2, n: 1, url: "https://example.com/a" });
    expect(await withThreads(403).background.handle({ type: "rmp:threads" }, page)).toEqual({ threads: "unsupported" });
  });
});
