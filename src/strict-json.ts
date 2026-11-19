import { isObject, validateJsonValue } from './schema.js';
import type { JsonObject } from './types.js';

const MAX_NESTING_DEPTH = 128;

export function parseJsonObject(text: string): JsonObject {
  rejectExcessiveNesting(text);
  const parsed: unknown = JSON.parse(text);
  rejectDuplicateKeys(text);
  if (!isObject(parsed)) throw new Error('JSON payload must be an object');
  validateJsonValue(parsed, 'JSON payload');
  return parsed as JsonObject;
}

function rejectExcessiveNesting(text: string): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{' || character === '[') {
      depth++;
      if (depth > MAX_NESTING_DEPTH) throw new Error(`JSON nesting exceeds depth ${MAX_NESTING_DEPTH}`);
    } else if (character === '}' || character === ']') depth--;
  }
}

function rejectDuplicateKeys(text: string): void { scanValue(text, { index: 0 }, 0); }

function scanValue(text: string, cursor: { index: number }, depth: number): void {
  whitespace(text, cursor);
  if (text[cursor.index] === '{') scanObject(text, cursor, depth + 1);
  else if (text[cursor.index] === '[') scanArray(text, cursor, depth + 1);
  else if (text[cursor.index] === '"') scanString(text, cursor);
  else while (cursor.index < text.length && !/[\s,}\]]/.test(text[cursor.index]!)) cursor.index++;
}

function scanObject(text: string, cursor: { index: number }, depth: number): void {
  if (depth > MAX_NESTING_DEPTH) throw new Error(`JSON nesting exceeds depth ${MAX_NESTING_DEPTH}`);
  cursor.index++;
  const keys = new Set<string>();
  whitespace(text, cursor);
  while (text[cursor.index] !== '}') {
    const rawKey = scanString(text, cursor);
    const key = JSON.parse(rawKey) as string;
    if (keys.has(key)) throw new Error(`duplicate JSON object key ${JSON.stringify(key)}`);
    keys.add(key);
    whitespace(text, cursor);
    cursor.index++;
    scanValue(text, cursor, depth);
    whitespace(text, cursor);
    if (text[cursor.index] === ',') { cursor.index++; whitespace(text, cursor); }
  }
  cursor.index++;
}

function scanArray(text: string, cursor: { index: number }, depth: number): void {
  if (depth > MAX_NESTING_DEPTH) throw new Error(`JSON nesting exceeds depth ${MAX_NESTING_DEPTH}`);
  cursor.index++;
  whitespace(text, cursor);
  while (text[cursor.index] !== ']') {
    scanValue(text, cursor, depth);
    whitespace(text, cursor);
    if (text[cursor.index] === ',') { cursor.index++; whitespace(text, cursor); }
  }
  cursor.index++;
}

function scanString(text: string, cursor: { index: number }): string {
  const start = cursor.index++;
  while (cursor.index < text.length) {
    if (text[cursor.index] === '\\') cursor.index += 2;
    else if (text[cursor.index++] === '"') break;
  }
  return text.slice(start, cursor.index);
}

function whitespace(text: string, cursor: { index: number }): void {
  while (/\s/.test(text[cursor.index] ?? '')) cursor.index++;
}
