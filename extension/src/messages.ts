import { isSessionId, isTicket } from "./inboxSend";
import type { Annotation } from "./types";

// The vendored pdf.js viewer (public/pdfjs); PDFs open here instead of Chrome's own viewer.
export const VIEWER = "pdfjs/web/viewer.html";

export type PageMessage =
  | { type: "rmp:init"; url: string }
  | { type: "rmp:targets"; url: string; picked?: { sid: string | null } }
  | { type: "rmp:pick"; url: string; sid: string | null }
  | { type: "rmp:send"; url: string; annotations: Annotation[]; picked?: { sid: string | null } }
  | { type: "rmp:draft"; url: string; title: string; annotations: Annotation[] }
  | { type: "rmp:capture" }
  | { type: "rmp:status"; ticket: string }
  | { type: "rmp:point"; ticket: string }
  // The page's conversations: the URL is the sender's own (sender.url), never one the page names.
  | { type: "rmp:threads" }
  | { type: "rmp:reply"; ticket: string; n: number; text: string; replyId: string }
  | { type: "rmp:close"; ticket: string; n: number };

const kinds = new Set(["dom", "range", "text", "pen", "capture", "reply"]);
/** A reply's words: 1–4000 characters (code points, as the inbox counts), not only blanks. */
export const MAX_REPLY = 4000;
export const replyText = (value: unknown) => typeof value === "string" && value.trim() !== "" && Array.from(value).length <= MAX_REPLY;
const mark = (value: unknown) => Number.isInteger(value) && Number(value) >= 1;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string";
const optionalText = (value: unknown) => value === undefined || text(value);
const picked = (value: unknown) => value === undefined ||
  (record(value) && (value.sid === null || isSessionId(value.sid)));

function validRect(value: unknown): boolean {
  return record(value) && ["x", "y", "width", "height"].every((key) => Number.isFinite(value[key])) &&
    Number(value.width) >= 0 && Number(value.height) >= 0;
}

export function validAnnotations(value: unknown): value is Annotation[] {
  return Array.isArray(value) && value.length <= 200 && value.every((a) => {
    if (!record(a) || !kinds.has(String(a.kind)) || !Number.isInteger(a.displayNumber) ||
        Number(a.displayNumber) < 1) return false;
    if (![a.comment, a.text, a.url, a.title].every(optionalText)) return false;
    if (a.element !== undefined && (!record(a.element) ||
        ![a.element.selector, a.element.text].every(optionalText))) return false;
    if (a.image !== undefined && (typeof a.image !== "string" ||
        !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(a.image))) return false;
    if (a.imageRect !== undefined && !validRect(a.imageRect)) return false;
    if (a.parts !== undefined && !(Array.isArray(a.parts) && a.parts.length <= 1000 && a.parts.every((part) =>
      record(part) && Number.isInteger(part.n) && text(part.kind) && text(part.text)))) return false;
    if (a.partsTotal !== undefined && !(Number.isInteger(a.partsTotal) && Number(a.partsTotal) >= 0)) return false;
    if (a.pageRect !== undefined && !validRect(a.pageRect)) return false;
    // A saved reply names its conversation and carries its words; it is no mark of its own.
    if (a.kind === "reply" && !(isTicket(a.thread) && isSessionId(a.replyId) && replyText(a.comment) &&
        a.pageRect === undefined && a.image === undefined && a.element === undefined)) return false;
    return true;
  });
}

export function validMessage(
  value: unknown,
  sender: chrome.runtime.MessageSender,
  extensionId: string,
  // Firefox pages live at moz-extension://<per-profile UUID>/, not at the extension ID.
  viewerUrl = `chrome-extension://${extensionId}/${VIEWER}`,
): value is PageMessage {
  let extensionPage = false;
  try {
    const url = new URL(sender.url ?? "");
    extensionPage = `${url.protocol}//${url.host}${url.pathname}` === viewerUrl;
  } catch { /* page messages still require a tab */ }
  if (sender.id !== extensionId || (!extensionPage && (!Number.isInteger(sender.tab?.id) || sender.tab!.id! < 0)) ||
      (sender.frameId !== undefined && sender.frameId !== 0) || !record(value) || "tabId" in value) return false;
  switch (value.type) {
    case "rmp:init": return text(value.url);
    case "rmp:targets": return text(value.url) && picked(value.picked);
    case "rmp:pick": return text(value.url) && (value.sid === null || isSessionId(value.sid));
    case "rmp:send": return text(value.url) && picked(value.picked) && validAnnotations(value.annotations);
    case "rmp:draft": return text(value.url) && text(value.title) && validAnnotations(value.annotations);
    case "rmp:capture": return true;
    case "rmp:status": case "rmp:point": return isTicket(value.ticket);
    case "rmp:threads": return true;
    // replyId is a UUID like a session id (crypto.randomUUID).
    case "rmp:reply": return isTicket(value.ticket) && mark(value.n) && replyText(value.text) && isSessionId(value.replyId);
    case "rmp:close": return isTicket(value.ticket) && mark(value.n);
    default: return false;
  }
}
