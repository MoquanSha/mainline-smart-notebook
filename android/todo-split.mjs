// Shared deterministic todo splitting engine for Android (matches Go note_todos.go rules).
export const SPLIT_SINGLE = "single";
export const SPLIT_MULTI = "multi";

const TITLE_PREFIX_RULES = [
  /^[\s•*#-]+/u,
  /^我\s*(?:今天|今日|现在|待会|一会)\s*(?:要|得|需要|想|打算|计划|准备|必须)?\s*/u,
  /^(?:今天|今日)\s*(?:我\s*)?(?:要|得|需要|想|必须)?\s*/u,
  /^(?:然后|接着|另外|还有|其次)\s*/u,
  /^(?:我\s*)?(?:还?要|得|需要|想|打算|计划|准备|必须)\s*/u,
  /[。！!；;]+$/u,
];

const MULTI_ORDINAL = /(?:^|[\s，,。！？；;])(?:第[一二三四五六七八九十\d]+(?:件事|件|个|条|步|点)(?:是)?[：:、，,\s]*|(?:第[一二三四五六七八九十\d]+|首先|其次|最后)(?:是)?[：:、，,\s]+)/gu;
const SENTENCE_END = /([。！？；;])\s*/gu;
const MULTI_CLAUSES = /\n+|(?:，|,|、)?\s*(?:另外|还有|其次|接着|然后|我还要|还要|顺便|同时|以及|并且|最后再)\s*/u;
const MULTI_ZAI_SPLIT = /(?:，|,|\s+)再(去|把|给|帮|看|查|检查|写|改|发|买|约|整理|联系|提交|处理|确认|拿|取|做|修|补|问|打|洗|收)/gu;
const MULTI_TIME_BLOCK = /(?:^|[\s，,]+)((?:今天|明天|后天)?(?:早上|早晨|上午|中午|下午|傍晚|晚上|今晚|明早|待会|一会儿))/gu;
const MULTI_ACTION_VERB = /买|取|拿|寄|写|改|修|补|发|回|看|查|测|跑|做|约|洗|打扫|收拾|整理|联系|提交|确认|准备|检查|复现|更新|部署|打包|上传|下载|备份|核对|报销|缴费|理发|剪发|锻炼|健身|跑步|开会|讨论|同步|沟通|安排|处理|跟进|完成|推进|复习|刷题|投递|面试|套磁|导出|打印|预约|订|退|换|还|交|填|学|背|读|听|练|画|剪|拍|录|删|清|问|告诉|通知|提醒|去|到|fix|update|send|buy|check|write|review|build|deploy|test|call|email|read|clean/i;
const TITLE_KEY = /[\s，,。.!！]+/gu;

function clean(value, maxLen = 4000) {
  return String(value ?? "").replace(/\0/g, "").trim().slice(0, maxLen);
}

export function polishTodoTitle(value) {
  const raw = clean(value, 240);
  let s = raw;
  for (const re of TITLE_PREFIX_RULES) {
    s = s.replace(re, "");
  }
  s = s.replace(/\s+/g, " ").trim();
  return s || raw;
}

function insertLineBeforeListNumbers(input) {
  const chars = Array.from(input);
  const n = chars.length;
  const out = [];
  const isDigit = c => c >= "0" && c <= "9";
  const isBoundary = c => /\s|[，,；;。！？!?：:]/u.test(c);
  for (let i = 0; i < n; ) {
    const atStart = i === 0 || isBoundary(chars[i - 1]);
    if (atStart) {
      if ((chars[i] === "(" || chars[i] === "（") && i + 2 < n && isDigit(chars[i + 1])) {
        let j = i + 1;
        while (j < n && j - i <= 2 && isDigit(chars[j])) j++;
        if (j < n && (chars[j] === ")" || chars[j] === "）")) {
          if (i > 0) out.push("\n");
          j++;
          while (j < n && (chars[j] === " " || chars[j] === "\t" || chars[j] === "\u3000")) j++;
          i = j;
          continue;
        }
      }
      if (isDigit(chars[i])) {
        let j = i;
        while (j < n && j - i < 2 && isDigit(chars[j])) j++;
        if (j < n && ".、)）".includes(chars[j])) {
          const isDecimal = chars[j] === "." && j + 1 < n && isDigit(chars[j + 1]);
          if (!isDecimal) {
            if (i > 0) out.push("\n");
            j++;
            while (j < n && (chars[j] === " " || chars[j] === "\t" || chars[j] === "\u3000")) j++;
            i = j;
            continue;
          }
        }
      }
    }
    out.push(chars[i]);
    i++;
  }
  return out.join("");
}

function splitSegmentOnTimeBlocks(seg) {
  const matches = [...seg.matchAll(MULTI_TIME_BLOCK)];
  if (matches.length < 2) return [seg];
  const parts = [];
  let prev = 0;
  for (let idx = 0; idx < matches.length; idx++) {
    const m = matches[idx];
    const fullStart = m.index ?? 0;
    const phraseOffset = m[0].length - m[1].length;
    const phraseStart = fullStart + phraseOffset;
    if (idx === 0) {
      const prefix = seg.slice(0, fullStart).replace(/[，,\s]+$/u, "").trim();
      if ([...prefix].length >= 3) parts.push(prefix);
      prev = phraseStart;
      continue;
    }
    const piece = seg.slice(prev, fullStart).replace(/[，,\s]+$/u, "").trim();
    if (piece) parts.push(piece);
    prev = phraseStart;
  }
  const tail = seg.slice(prev).trim();
  if (tail) parts.push(tail);
  return parts.length >= 2 ? parts : [seg];
}

function splitSegmentOnEnum(seg) {
  const enumParts = seg.split(/\s*、\s*/u).map(s => s.trim()).filter(Boolean);
  if (enumParts.length < 2) return [seg];
  let verbHits = 0;
  for (const p of enumParts) {
    if ([...p].length < 3) return [seg];
    if (MULTI_ACTION_VERB.test(p)) verbHits++;
  }
  return verbHits >= 2 ? enumParts : [seg];
}

function splitSegmentOnCommasOrEnum(seg) {
  const commaParts = seg.split(/\s*[，,]\s*/u).map(s => s.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    let verbHits = 0;
    let allValid = true;
    for (const p of commaParts) {
      if ([...p].length < 2) {
        allValid = false;
        break;
      }
      if (MULTI_ACTION_VERB.test(p)) verbHits++;
    }
    if (allValid && (verbHits >= 2 || (commaParts.length >= 3 && verbHits >= 1))) {
      return commaParts.flatMap(splitSegmentOnEnum);
    }
  }
  return splitSegmentOnEnum(seg);
}

/**
 * Prepares text for single-item submission.
 * Flattens newlines and converts internal sentence periods/semicolons to commas
 * so remote CloudBase 1.1.61 todayTodo.add does not accidentally break it into multiple todos.
 */
export function prepareSingleTodo(input) {
  const raw = clean(input, 4000).replace(/\r\n?/g, "\n");
  if (!raw) return "";
  const singleLine = raw
    .split(/\n+/)
    .map(s => s.trim())
    .filter(Boolean)
    .join(" ");
  // Keep trailing punctuation untouched, convert internal 。/；/; to ， so CloudBase won't split.
  const withoutTrailing = singleLine.replace(/[。；;]+$/u, "");
  const safeInternal = withoutTrailing.replace(/[。；;]\s*/gu, "，");
  return safeInternal.trim() || singleLine;
}

export function splitTodosMulti(input) {
  const raw = clean(input, 4000).replace(/\r\n?/g, "\n");
  if (!raw) return [];
  let s = insertLineBeforeListNumbers(raw);
  s = s.replace(MULTI_ORDINAL, "\n");
  s = s.replace(SENTENCE_END, "$1\n");
  s = s.replace(MULTI_ZAI_SPLIT, "\n$1");
  const out = [];
  const seen = new Set();
  for (const base of s.split(MULTI_CLAUSES)) {
    const trimmedBase = base.trim();
    if (!trimmedBase) continue;
    for (const tb of splitSegmentOnTimeBlocks(trimmedBase)) {
      for (const rawPart of splitSegmentOnCommasOrEnum(tb)) {
        const part = rawPart
          .replace(/^[\s•*#-]+/u, "")
          .replace(/[。！!；;]+$/u, "")
          .replace(/^[，,、\s]+|[，,、\s]+$/gu, "")
          .trim();
        if (part.length < 2) continue;
        const title = polishTodoTitle(part);
        const key = title.replace(TITLE_KEY, "").toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(title);
        if (out.length === 12) return out;
      }
    }
  }
  if (!out.length) {
    const fallback = polishTodoTitle(prepareSingleTodo(raw));
    return fallback ? [fallback] : [];
  }
  return out;
}

export function looksLikeMultiTodo(input) {
  const trimmed = clean(input, 4000);
  if (!trimmed) return { multiLikely: false, items: [] };
  const items = splitTodosMulti(trimmed);
  return { multiLikely: items.length > 1, items };
}
