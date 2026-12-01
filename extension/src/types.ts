export type Rect = { x: number; y: number; width: number; height: number };

/** One of the page's headings and controls, numbered for Claude to point at. */
export type Part = { n: number; kind: string; text: string };

/** Claude's latest `rmp-inbox.py point` on a send: the parts to frame. */
export type PointReply = { seq: number; numbers: number[]; note: string };
export type PointResult = PointReply | null | "unsupported";

export type Annotation = {
  /** "reply": a reply saved beside a sent mark (overlay/thread.ts), sent with the next marks; never a mark itself. */
  kind: "dom" | "range" | "text" | "pen" | "capture" | "reply";
  displayNumber: number;
  comment?: string;
  text?: string;
  element?: { selector?: string; text?: string };
  image?: string;
  imageRect?: Rect;
  displayRect?: Rect;
  /** Where the mark sat on the page when sent (document px): sent marks are drawn there again. */
  pageRect?: Rect;
  /** A reply's conversation (the ticket of the send its mark came in) and its id against double sends. */
  thread?: string;
  replyId?: string;
  url?: string;
  title?: string;
  // Only on the first annotation of a send (overlay/point.ts).
  parts?: Part[];
  partsTotal?: number;
};

/** One sent mark and what was said beside it (POST /threads). */
export type ThreadMessage = { from: "user" | "claude"; at: number; text: string };
export type ThreadMark = {
  n: number; kind: string; comment: string; selector: string; pageRect?: Rect;
  /** Claude has not answered the last word yet. */
  waiting: boolean;
  messages: ThreadMessage[];
};
export type Thread = { ticket: string; title: string; sid: string; marks: ThreadMark[] };
