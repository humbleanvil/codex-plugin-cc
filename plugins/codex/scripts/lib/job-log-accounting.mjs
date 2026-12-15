import { createHash } from "node:crypto";
import path from "node:path";

// The job log is a best-effort progress trail: a line can fail to write, and past the log cap
// every later line is dropped. This module makes that visible. Each tool call a job makes is
// counted when it is seen, again when its record line is logged, and as dropped when it is not;
// the counts are kept next to the job record (`logAccounting`), which does not depend on the log
// file, so a reader can tell whether the log is complete without trusting the log itself.

// Characters of a call's text kept verbatim in its record line; the byte count and SHA-256 cover all of it.
export const CALL_TEXT_SHOWN_CHARS = 2048;

// Thread items that are tool calls. Anything else (messages, reasoning, review markers) is not counted.
const TOOL_ITEM_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch"
]);

function jsonText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

// The full text that identifies what a tool call did, or null when the item is not a tool call.
// `ids` ({ threadId, turnId }) says whose item it is: item ids are only unique within a turn, and
// subagent threads report their own.
export function toolCallOf(item, ids = {}) {
  if (!item || typeof item !== "object" || !TOOL_ITEM_TYPES.has(item.type)) return null;
  let text;
  switch (item.type) {
    case "commandExecution":
      text = jsonText(item.command);
      break;
    case "webSearch":
      text = jsonText(item.query);
      break;
    case "fileChange":
      text = (Array.isArray(item.changes) ? item.changes : [])
        .map((change) => `${jsonText(change?.kind?.type ?? change?.kind)} ${jsonText(change?.path)}`.trim()).join("\n");
      break;
    case "mcpToolCall":
      text = `${jsonText(item.server)}/${jsonText(item.tool)} ${jsonText(item.arguments)}`.trim();
      break;
    case "dynamicToolCall":
      text = `${jsonText(item.tool)} ${jsonText(item.arguments)}`.trim();
      break;
    default:
      text = `${jsonText(item.tool)} ${jsonText(item.prompt)}`.trim();
  }
  const itemId = typeof item.id === "string" && item.id ? item.id : null;
  return {
    kind: item.type,
    itemId,
    // The identity of the call for counting it once: thread, turn and item together. Null when the item has no id.
    key: itemId ? `${ids.threadId ?? ""}:${ids.turnId ?? ""}:${itemId}` : null,
    text
  };
}

// JSON, with the characters that JSON leaves raw but that a reader may treat as a line break (the regex
// `^` with the m flag, and line splitters, break on U+2028 and U+2029; U+0085 is escaped for safety) written as escapes.
function quote(text) {
  return JSON.stringify(text).replace(/[\u{85}\u{2028}\u{2029}]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// One line per call. The text and the item id are quoted, so a command or id that contains a newline, a
// line separator or something that looks like a log line cannot forge another entry; the hash and byte
// count cover the whole text.
export function formatCallRecord(sequence, call) {
  const shown = Array.from(call.text).slice(0, CALL_TEXT_SHOWN_CHARS).join("");
  const sha256 = createHash("sha256").update(call.text, "utf8").digest("hex");
  const item = call.itemId === null ? "-" : quote(call.itemId);
  return `Call record #${sequence} ${call.kind} item=${item} bytes=${Buffer.byteLength(call.text, "utf8")} sha256=${sha256} shown=${Array.from(shown).length} text=${quote(shown)}`;
}

const books = new Map();

function bookFor(logFile) {
  const key = path.resolve(logFile);
  let book = books.get(key);
  if (!book) {
    book = { seenItems: new Set(), toolCallsSeen: 0, toolCallsLogged: 0, toolCallsDropped: 0, linesLogged: 0, linesDropped: 0 };
    books.set(key, book);
  }
  return book;
}

// Counts one line attempt: whole, or dropped (not written, cut by the cap, or the write failed).
export function noteLine(logFile, written) {
  if (!logFile) return;
  const book = bookFor(logFile);
  if (written) book.linesLogged += 1;
  else book.linesDropped += 1;
}

// Counts a tool call the first time its item is seen (started or completed). Returns its sequence
// number, or null when this item was already counted.
export function noteToolCallSeen(logFile, call) {
  const book = bookFor(logFile);
  if (call.key) {
    if (book.seenItems.has(call.key)) return null;
    book.seenItems.add(call.key);
  }
  book.toolCallsSeen += 1;
  return book.toolCallsSeen;
}

export function noteToolCallLogged(logFile, logged) {
  const book = bookFor(logFile);
  if (logged) book.toolCallsLogged += 1;
  else book.toolCallsDropped += 1;
}

// The counts to store with the job. `complete` means every tool call seen has its record line and no
// line at all was dropped. Null when the job has no log.
export function snapshotLogAccounting(logFile) {
  if (!logFile) return null;
  const { toolCallsSeen, toolCallsLogged, toolCallsDropped, linesLogged, linesDropped } = bookFor(logFile);
  return {
    toolCallsSeen, toolCallsLogged, toolCallsDropped, linesLogged, linesDropped,
    complete: toolCallsSeen === toolCallsLogged && toolCallsDropped === 0 && linesDropped === 0
  };
}

// The one status line for an incomplete log, or null.
export function describeIncompleteLog(accounting) {
  if (!accounting || typeof accounting !== "object" || accounting.complete !== false) return null;
  return `Job log incomplete: ${accounting.toolCallsDropped} of ${accounting.toolCallsSeen} tool calls and ${accounting.linesDropped} lines were not recorded.`;
}
