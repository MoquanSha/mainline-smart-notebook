// Pure JS port of Mac Go todo_columns.go 3-layer local column auto-assignment.
// Zero network latency, 100% compatible with CloudBase todayTodo.add ({ todoColumn }).

export const AUTO_COLUMN = "__auto__";
export const NONE_COLUMN = "__none__";
export const UNASSIGNED_FILTER = "__unassigned__";

const COLUMN_ARCHETYPES = [
  {
    nameRe: /(论文|科研|实验|投稿|写作|学术|paper|research|reading|阅读)/i,
    textRe: /(论文|审稿|投稿|修改稿|去ai味|降重|实验|消融|基线|综述|参考文献|引文|arxiv|rss|icra|corl|neurips|cvpr|iclr|latex|overleaf|figure|teaser|rebuttal|阅读|读书|文章|书籍)/i,
  },
  {
    nameRe: /(升学|申请|申博|保研|留学|套磁|陶瓷|导师|phd|mphil|apply)/i,
    textRe: /(套磁|陶瓷|导师|老师|教授|申博|保研|申请|推荐信|ps|sop|cv|奖学金|面试|夏令营|出国|交换|港中深|港科广|港大|港中文|港科大|cuhk|hkust|hku|nus|ntu|mphil|phd|offer|网申|邮件)/i,
  },
  {
    nameRe: /(求职|实习|工作|招聘|岗位|面试|career|job)/i,
    textRe: /(求职|岗位|投递|简历|实习|招聘|内推|笔试|一面|二面|hr面|boss|领英|linkedin|远程|薪资|入职|转正|大厂|机器人公司)/i,
  },
  {
    nameRe: /(学习|毕设|课程|考试|复习|作业|study|course)/i,
    textRe: /(毕设|毕业设计|开题|答辩|课程|上课|形式与政策|作业|考试|复习|绩点|学分|英语|雅思|托福|六级|四级|刷题|leetcode|高数|线代|通信实验)/i,
  },
  {
    nameRe: /(项目|开发|工程|代码|工具|软件|配置|系统|dev|project|tech)/i,
    textRe: /(项目|开发|代码|重构|修复|bug|部署|编译|打包|插件|脚本|工具|主线笔记|tailscale|clash|proxy|代理|直连|小红书|github|git|docker|ssh|linux|mac|windows|服务器|前端|后端|安卓|apk|app|api|模型|配置|优化|提速)/i,
  },
  {
    nameRe: /(生活|日程|个人|家务|出行|杂事|健康|财务|life|daily)/i,
    textRe: /(生活|住宿|酒店|机票|高铁|车票|快递|寄件|取件|买|购物|超市|吃饭|做饭|外卖|健身|跑步|医院|体检|理发|洗衣服|打扫|房租|水电|话费|银行|报销|签证|护照|身份证|相机|聚餐|旅行|上海|北京|深圳|香港)/i,
  },
];

const STOP_TOKENS = new Set([
  "今天", "明天", "一下", "一个", "这个", "那个", "需要", "准备", "开始", "完成",
  "处理", "看看", "整理", "推进", "确认", "检查", "修改", "更新", "添加", "主线",
  "todo", "task", "the", "and", "for", "with",
]);

function normalizeText(text) {
  return String(text || "").trim().toLowerCase();
}

export function extractDistinctiveTokens(text) {
  const lower = normalizeText(text);
  const out = new Set();
  for (const m of lower.matchAll(/[a-z0-9]{2,}/g)) {
    const w = m[0];
    if (!STOP_TOKENS.has(w)) out.add(w);
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    if (seg.length <= 4) {
      if (!STOP_TOKENS.has(seg)) out.add(seg);
      continue;
    }
    for (let i = 0; i <= seg.length - 2; i++) {
      const bi = seg.slice(i, i + 2);
      if (!STOP_TOKENS.has(bi)) out.add(bi);
    }
  }
  return [...out];
}

function splitFacets(name) {
  return normalizeText(name)
    .split(/[与和及/、·\s\-_]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2);
}

/**
 * Predict the best TodoColumn for a new todo text using the exact 3-layer local
 * heuristic from Mac Go `todo_columns.go`:
 *   1. Direct column name / facet match
 *   2. 6-domain archetype regexes
 *   3. Historical token affinity from existing assigned todos
 * Returns the matched TodoColumn object or null (meaning 无分栏).
 */
export function inferTodoColumnLocal(text, columns = [], existingTodos = []) {
  const clean = normalizeText(text);
  if (!clean || !Array.isArray(columns) || columns.length === 0) return null;

  const activeCols = columns.filter(c => c && typeof c.id === "string" && c.name && String(c.name).trim());
  if (!activeCols.length) return null;

  // Build historical token -> Map<columnId, count>
  const tokenToCols = new Map();
  for (const todo of existingTodos || []) {
    if (!todo || todo.deletedAt || todo.trashedAt) continue;
    const cid = todo.todoColumn?.id;
    if (!cid) continue;
    const sample = `${todo.title || ""} ${todo.description || ""}`.trim();
    if (!sample) continue;
    for (const tok of extractDistinctiveTokens(sample)) {
      let counts = tokenToCols.get(tok);
      if (!counts) {
        counts = new Map();
        tokenToCols.set(tok, counts);
      }
      counts.set(cid, (counts.get(cid) || 0) + 1);
    }
  }

  const inputTokens = extractDistinctiveTokens(clean);
  const scored = activeCols.map(col => {
    let score = 0;
    const colLower = normalizeText(col.name);

    // Layer 1: Direct column name or facet match
    if (colLower.length >= 2 && clean.includes(colLower)) {
      score += 14;
    } else {
      for (const facet of splitFacets(col.name)) {
        if (clean.includes(facet)) {
          score += 10;
          break;
        }
      }
    }

    // Layer 2: Domain archetype match
    for (const arch of COLUMN_ARCHETYPES) {
      if (arch.nameRe.test(col.name) && arch.textRe.test(clean)) {
        score += 10;
        break;
      }
    }

    // Layer 3: Historical token affinity (tokens appearing in <=2 columns)
    let histScore = 0;
    for (const tok of inputTokens) {
      const counts = tokenToCols.get(tok);
      if (!counts || counts.size > 2) continue;
      const hits = counts.get(col.id) || 0;
      if (hits > 0) {
        histScore += counts.size === 1 ? Math.min(8, 4 + hits * 2) : 4;
      }
    }
    score += Math.min(12, histScore);

    return { col, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1] || { score: 0 };
  if (best && best.score >= 7 && best.score >= second.score + 2) {
    return best.col;
  }
  return null;
}

export function normalizeCloudColumn(col) {
  if (!col || !col.id || !col.name) return null;
  const id = String(col.id).startsWith("todo-column-") ? String(col.id) : `todo-column-${col.id}`;
  const color = /^#[0-9a-fA-F]{6}$/.test(String(col.color || "")) ? col.color : "#5261cd";
  const updatedAt = col.updatedAt || new Date().toISOString();
  return { id, name: String(col.name).trim().slice(0, 32), color, updatedAt };
}
