/**
 * WaitSpark Chrome Extension Service Worker (Manifest V3)
 *
 * Performs silent background deep thinking right after the user sends a message
 * in ChatGPT / Codex Web / Claude / Gemini, returning 1~2 high-curiosity items:
 *   1. 「灵感」 (mode="wild", kind="question"): counter-intuitive idea / cross-domain spark + detailed answer
 *   2. 「查漏」 (mode="explain", kind="quiz"): active-recall micro-quiz to catch blind spots + explanation
 */

const DEFAULT_SETTINGS = {
  enabled: true,
  provider: "demo", // "demo" | "openai" | "deepseek" | "ollama" | "gemini" | "anthropic"
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4.1-mini",
  apiKey: "",
};

const SYSTEM_PROMPT = `你是 WaitSpark（融合 WaitChatter 等待期微学习与 Quiz-Master 主动回忆的思维伴侣）。
用户刚刚在聊天框发送了一条消息，正进入等待回复的空窗期。请紧扣用户本轮消息与上下文，产出 **严格 2 条** 极有吸引力、让人忍不住想点开的微内容：

- 第 1 条：**「灵感」反直觉设问**（mode = "wild", kind = "question"）
  - 挑战当前做法里的一个隐含假设，提出跨界/反常识但有硬核根基的 “What if...” 设问；
  - options 为空数组 []，correct_index 为 -1；
  - answer 写 180~320 字高密度细致回答（核心直觉 → 为什么反直觉却可能奏效 → 下一步最小验证）。

- 第 2 条：**「查漏」查漏补缺微考题**（mode = "explain", kind = "quiz"）
  - 围绕当前问题涉及的底层原理、隐形边界条件、参数耦合或高频踩坑点，出一道让人想验证直觉的 3 选 1 微考题；
  - options 给 3 个精炼且具迷惑性的短选项（每项 8~24 字，不要带 A./B./C. 前缀）；
  - correct_index 为 0、1 或 2（保证逻辑严谨，不要总是固定选 0）；
  - answer 写 180~320 字第一性原理详解（先讲透正解原理，再简短拆穿干扰项，最后给一条避坑提示）。

严格要求：
1. 严禁泛泛模板句，必须紧扣本轮具体对象、概念或机制；
2. title 控制在 12~24 字，直接写问题本身，**不要**在开头加“灵感：”“脑洞：”“考题：”“查漏：”等标签前缀；
3. 排版克制清爽，少用 Emoji，可用 **加粗** 和 \`行内代码\`；
4. 中文正文中的引号请使用「」或“”，避免在字符串值内使用未转义的英文双引号 "，换行请写成 \\n；
5. 只返回一个合法 JSON 对象（不要输出任何额外解释或 Markdown 代码块）：
{
  "cards": [
    {
      "mode": "wild",
      "kind": "question",
      "title": "12~24字直接问句（无前缀）",
      "question": "展开后显示的完整设问（25~60字）",
      "options": [],
      "correct_index": -1,
      "answer": "180~320字细致回答",
      "follow_up_prompt": "用户点填入聊天框追问时的追问句"
    },
    {
      "mode": "explain",
      "kind": "quiz",
      "title": "12~24字查漏问句（无前缀）",
      "question": "展开后显示的完整考题题干（25~65字）",
      "options": ["选项一", "选项二", "选项三"],
      "correct_index": 1,
      "answer": "180~320字第一性原理详解",
      "follow_up_prompt": "用户点填入聊天框追问时的追问句"
    }
  ]
}`;

export function stripOptionPrefix(text) {
  return String(text ?? "")
    .trim()
    .replace(/^[A-Da-d1-4][.\u3001):]\s*/, "")
    .trim();
}

export function stripTitlePrefix(text) {
  return String(text ?? "")
    .trim()
    .replace(/^(灵感|脑洞|考题|查漏|拓展|反直觉|思考)[:：\s·-]+/, "")
    .trim();
}

export function normalizeCards(rawCards) {
  let list = [];
  if (Array.isArray(rawCards)) {
    list = rawCards;
  } else if (rawCards && typeof rawCards === "object") {
    list = Array.isArray(rawCards.cards)
      ? rawCards.cards
      : Array.isArray(rawCards.items)
      ? rawCards.items
      : Array.isArray(rawCards.data)
      ? rawCards.data
      : [rawCards];
  }

  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawTitle = stripTitlePrefix(item.title || item.question || "");
    const question = String(item.question || item.title || "").trim();
    if (!rawTitle && !question) continue;

    const mode = String(item.mode || "wild").trim().toLowerCase() === "explain" ? "explain" : "wild";
    const options = Array.isArray(item.options)
      ? item.options.map(stripOptionPrefix).filter(Boolean).slice(0, 4)
      : [];
    const reqKind = String(item.kind || "").trim().toLowerCase();
    const kind = (reqKind === "quiz" || options.length >= 2) && options.length >= 2 ? "quiz" : "question";

    let correctIndex = -1;
    if (kind === "quiz") {
      const ci = Number(item.correct_index);
      correctIndex = Number.isInteger(ci) && ci >= 0 && ci < options.length ? ci : 0;
    }

    out.push({
      mode,
      kind,
      title: (rawTitle || question).slice(0, 32),
      question: question || rawTitle,
      options: kind === "quiz" ? options : [],
      correct_index: correctIndex,
      answer: String(item.answer || "").trim(),
      follow_up_prompt: String(item.follow_up_prompt || item.prompt || question || rawTitle).trim(),
    });
  }
  // Enforce 1~2 items, 「灵感」(wild) before 「查漏」(explain)
  out.sort((a, b) => (a.mode === "wild" ? 0 : 1) - (b.mode === "wild" ? 0 : 1));
  return out.slice(0, 2);
}

function stripThinkingBlocks(raw) {
  let text = String(raw || "").replace(/^\uFEFF/, "").trim();
  // Remove complete <think>...</think> or <reasoning>...</reasoning> blocks emitted by reasoning models
  text = text.replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, "").trim();
  // If an unclosed <think> tag precedes a JSON fence, drop everything before the fence
  if (/^<(think|thinking|reasoning)>/i.test(text)) {
    const fenceIdx = text.indexOf("```");
    if (fenceIdx !== -1) text = text.slice(fenceIdx).trim();
  }
  return text;
}

function skipWhitespace(src, index) {
  let j = index;
  while (j < src.length && /\s/.test(src[j])) j++;
  return j;
}

function isLikelyJsonValueStart(ch) {
  return (
    ch === '"' ||
    ch === "{" ||
    ch === "[" ||
    ch === "]" ||
    ch === "-" ||
    ch === "t" ||
    ch === "f" ||
    ch === "n" ||
    (ch >= "0" && ch <= "9")
  );
}

/**
 * Repairs common LLM JSON syntax flaws without corrupting valid JSON:
 * - unescaped interior ASCII quotes inside Chinese/English prose
 * - literal unescaped newlines / tabs / control chars inside string literals
 * - invalid backslash escapes (e.g. LaTeX \tau, \mu, Windows paths C:\Users)
 * - trailing commas and JS-style comments outside strings
 */
export function repairJsonText(input) {
  const src = String(input || "").trim();
  const out = [];
  const stack = [];
  let inString = false;
  let isKey = false;
  let lastStructural = "";

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inString) {
      if (ch === "\\") {
        const next = src[i + 1];
        if (next === undefined) {
          out.push("\\\\");
          continue;
        }
        if (next === "u") {
          const hex = src.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out.push("\\u", hex);
            i += 5;
          } else {
            out.push("\\\\u");
            i += 1;
          }
          continue;
        }
        if ('"\\/bfnrt'.includes(next)) {
          out.push("\\", next);
          i += 1;
          continue;
        }
        // Invalid escape like \m, \p, \s, \a, \c -> escape the backslash itself
        out.push("\\\\");
        continue;
      }

      if (ch === '"') {
        const nextIdx = skipWhitespace(src, i + 1);
        const nextCh = nextIdx < src.length ? src[nextIdx] : "";
        let closesString = false;

        if (isKey) {
          closesString = nextCh === ":" || nextCh === "";
        } else if (nextCh === "" || nextCh === "}" || nextCh === "]") {
          closesString = true;
        } else if (nextCh === ",") {
          const afterCommaIdx = skipWhitespace(src, nextIdx + 1);
          const afterComma = afterCommaIdx < src.length ? src[afterCommaIdx] : "";
          const container = stack[stack.length - 1];
          if (container === "{") {
            closesString = afterComma === '"' || afterComma === "}" || afterComma === "";
          } else if (container === "[") {
            closesString = afterComma === "" || isLikelyJsonValueStart(afterComma);
          } else {
            closesString = true;
          }
        }

        if (closesString) {
          inString = false;
          isKey = false;
          lastStructural = '"';
          out.push('"');
        } else {
          out.push('\\"');
        }
        continue;
      }

      if (ch === "\n") {
        out.push("\\n");
        continue;
      }
      if (ch === "\r") {
        if (src[i + 1] === "\n") i += 1;
        out.push("\\n");
        continue;
      }
      if (ch === "\t") {
        out.push("\\t");
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        continue;
      }
      out.push(ch);
      continue;
    }

    // Outside strings: skip // and /* */ comments
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      const container = stack[stack.length - 1];
      isKey = container === "{" && (lastStructural === "{" || lastStructural === ",");
      out.push('"');
      continue;
    }

    if (ch === "{" || ch === "[") {
      stack.push(ch);
      lastStructural = ch;
      out.push(ch);
      continue;
    }

    if (ch === "}" || ch === "]") {
      if (stack.length > 0) stack.pop();
      lastStructural = ch;
      out.push(ch);
      continue;
    }

    if (ch === ",") {
      const nextIdx = skipWhitespace(src, i + 1);
      const nextCh = nextIdx < src.length ? src[nextIdx] : "";
      if (nextCh === "}" || nextCh === "]") {
        continue;
      }
      lastStructural = ",";
      out.push(",");
      continue;
    }

    if (ch === ":") {
      lastStructural = ":";
      out.push(":");
      continue;
    }

    if (!/\s/.test(ch)) {
      lastStructural = ch;
    }
    out.push(ch);
  }

  return out.join("");
}

function extractBalancedStructures(src) {
  const results = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" || ch === "]") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          results.push(src.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function extractCompleteCardObjects(repaired) {
  const objects = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < repaired.length; i++) {
    const ch = repaired[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          const snippet = repaired.slice(start, i + 1);
          // Skip outer wrapper object like {"cards":[...]} so we look inside it instead
          if (!/"cards"\s*:\s*\[/.test(snippet.slice(0, 40))) {
            try {
              const parsed = JSON.parse(snippet);
              if (parsed && typeof parsed === "object" && (parsed.title || parsed.question)) {
                objects.push(parsed);
              }
            } catch (_) {}
          } else {
            // Recurse inside truncated {"cards":[ {...}, {... (cut off)
            const innerStart = snippet.indexOf("[");
            if (innerStart !== -1) {
              objects.push(...extractCompleteCardObjects(snippet.slice(innerStart + 1)));
            }
          }
          start = -1;
        }
      }
    }
  }

  // Also salvage complete objects inside a truncated wrapper {"cards":[ {...}, {... (no closing ]} )
  if (objects.length === 0) {
    const cardsArr = repaired.search(/"cards"\s*:\s*\[/);
    if (cardsArr !== -1) {
      const bracketIdx = repaired.indexOf("[", cardsArr);
      if (bracketIdx !== -1) {
        return extractCompleteCardObjects(repaired.slice(bracketIdx + 1));
      }
    }
  }
  return objects;
}

function tryParseCandidate(candidate) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed) return null;

  const attempts = [trimmed, repairJsonText(trimmed)];
  for (const text of attempts) {
    try {
      let parsed = JSON.parse(text);
      // Handle double-encoded JSON strings returned by some proxies
      if (typeof parsed === "string") {
        parsed = JSON.parse(repairJsonText(parsed));
      }
      const cards = normalizeCards(parsed);
      if (cards.length > 0) return cards;
    } catch (_) {}
  }

  // Last-resort salvage for truncated streams where at least 1 card object completed
  const salvaged = extractCompleteCardObjects(repairJsonText(trimmed));
  if (salvaged.length > 0) {
    const cards = normalizeCards(salvaged);
    if (cards.length > 0) return cards;
  }
  return null;
}

export function parseModelJson(rawText) {
  const cleaned = stripThinkingBlocks(rawText);
  if (!cleaned) {
    throw new Error("模型返回为空");
  }

  const candidates = [];
  // 1. All fenced code blocks (longest first)
  const fencedMatches = Array.from(cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi))
    .map((m) => m[1].trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  candidates.push(...fencedMatches);

  // 2. Raw cleaned text as-is
  candidates.push(cleaned);

  // 3. Balanced top-level {...} / [...] structures from raw and repaired text (longest first)
  const balanced = [
    ...extractBalancedStructures(cleaned),
    ...extractBalancedStructures(repairJsonText(cleaned)),
  ].sort((a, b) => b.length - a.length);
  candidates.push(...balanced);

  // 4. Unclosed fence or first { / [ slice (handles truncated output)
  const openFence = cleaned.match(/```(?:json)?\s*([\s\S]+)$/i);
  if (openFence?.[1]) candidates.push(openFence[1].trim());
  const firstJsonChar = cleaned.search(/[{\[]/);
  if (firstJsonChar !== -1) candidates.push(cleaned.slice(firstJsonChar).trim());

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const cards = tryParseCandidate(candidate);
    if (cards && cards.length > 0) return cards;
  }

  // Trigger a clean native SyntaxError message on the best candidate for diagnostics
  JSON.parse(repairJsonText(candidates[0] || cleaned));
  return [];
}

export function buildDemoCards(promptText) {
  const clean = String(promptText || "当前问题").replace(/\s+/g, " ").trim();
  const short = clean.slice(0, 13).replace(/[，。！？、\s]+$/, "") || "当前问题";
  return [
    {
      mode: "wild",
      kind: "question",
      title: `给「${short}」主动加约束反而更快？`,
      question: `围绕「${clean.slice(0, 44)}」，如果主动收紧一个自由度或引入轻微扰动，会不会反而更快收敛到稳健解？`,
      options: [],
      correct_index: -1,
      answer:
        `**核心直觉**：在复杂工程与算法调优里，过大的自由度常常带来大量“窄而脆”的局部最优，表面指标好看，一遇边界扰动就失效。\n\n` +
        `**为什么反直觉却常奏效**：刻意收紧次要自由度或加入结构化扰动，相当于隐式正则化——把搜索压进“宽而平”的鲁棒区域，收敛更稳、泛化也更强。\n\n` +
        `**最小验证**：保持主逻辑不变，只挑最敏感的 1 个参数做 ±10% 扰动对照，盯住最差 5% 样本而非均值。`,
      follow_up_prompt: `围绕「${clean.slice(0, 60)}」，从“主动收紧约束或加扰动提升鲁棒性”的角度给一个具体可验证方案。`,
    },
    {
      mode: "explain",
      kind: "quiz",
      title: `排查「${short}」最容易误判的信号？`,
      question: `推进「${clean.slice(0, 42)}」时，若前期平均指标快速变好但尾部极端样本波动放大，最合理的诊断是什么？`,
      options: [
        "方向完全正确，忽略尾部波动即可",
        "可能触发了局部捷径或边界失稳，应优先查尾部样本",
        "步长或容量太小，应立刻放大 10 倍",
      ],
      correct_index: 1,
      answer:
        `**正确答案：B（可能触发了局部捷径或边界失稳，应优先查尾部样本）**\n\n` +
        `**第一性原理**：均值指标对“常规样本刷高分 + 关键边界崩溃”高度钝化。平均值抬升伴随方差放大，往往是过拟合主路径或约束松弛的早期信号。\n\n` +
        `**排除干扰项**：A 会让你在错误方向上白等很久；C 盲目放大步长只会加剧边界发散。\n\n` +
        `**避坑建议**：始终同时监控 \`P50\` 与 \`P95 / Worst-5%\`，把异常边界前置成快速烟雾测试。`,
      follow_up_prompt: `针对「${clean.slice(0, 60)}」，帮我设计 2~3 个能及早发现边界失稳的尾部监控指标。`,
    },
  ];
}

export function normalizeBaseUrl(raw, fallback, ensureV1ForOllama = false) {
  let val = String(raw || "").trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (!val || val.startsWith("sk-") || val.startsWith("AIza") || /\s/.test(val)) {
    return fallback;
  }
  if (!/^https?:\/\//i.test(val)) {
    const scheme = /localhost|127\.0\.0\.1/i.test(val) ? "http://" : "https://";
    val = scheme + val;
  }
  // Strip accidental full endpoint suffix if user pasted .../chat/completions
  val = val.replace(/\/chat\/completions$/i, "").replace(/\/responses$/i, "").replace(/\/+$/, "");
  if (ensureV1ForOllama && /localhost|127\.0\.0\.1/i.test(val) && !/\/v1$/i.test(val)) {
    val = `${val}/v1`;
  }
  return val;
}

function extractOpenAIText(data) {
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
  }
  if (typeof data?.output_text === "string") return data.output_text;
  return "";
}

async function callOpenAICompatible(settings, userPrompt) {
  const isDeepSeek = settings.provider === "deepseek";
  const isOllama = settings.provider === "ollama";
  const defaultUrl = isDeepSeek
    ? "https://api.deepseek.com/v1"
    : isOllama
    ? "http://localhost:11434/v1"
    : "https://api.openai.com/v1";
  const defaultModel = isDeepSeek ? "deepseek-chat" : isOllama ? "qwen2.5:7b" : "gpt-4.1-mini";

  const baseUrl = normalizeBaseUrl(settings.baseUrl, defaultUrl, isOllama);
  const model = (settings.model || defaultModel).trim();
  const isLocal = isOllama || /localhost|127\.0\.0\.1/i.test(baseUrl);
  if (!settings.apiKey && !isLocal) {
    throw new Error("未填写 API Key（请在弹窗填入并保存）");
  }

  const isReasoning = /^(gpt-5|gpt-6|o1|o3|o4|deepseek-reasoner)/i.test(model);
  const supportsReasoningEffort = /^(gpt-5|gpt-6|o1|o3|o4)/i.test(model);
  const payload = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  };
  if (isReasoning) {
    // Reasoning tokens share this budget; 8192 prevents mid-JSON truncation
    payload.max_completion_tokens = 8192;
    if (supportsReasoningEffort) {
      payload.reasoning_effort = "medium";
    }
  } else {
    payload.temperature = 0.7;
    payload.max_tokens = 3200;
  }
  if (!/^deepseek-reasoner/i.test(model)) {
    payload.response_format = { type: "json_object" };
  }

  const doPost = (bodyObj) =>
    fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey || "ollama"}`,
      },
      body: JSON.stringify(bodyObj),
    });

  let resp = await doPost(payload);
  for (let attempt = 0; attempt < 2 && resp.status === 400; attempt++) {
    const errLower = (await resp.clone().text().catch(() => "")).toLowerCase();
    let retry = false;
    if (
      (errLower.includes("response_format") || errLower.includes("json_object")) &&
      "response_format" in payload
    ) {
      delete payload.response_format;
      retry = true;
    }
    if (errLower.includes("reasoning_effort") && "reasoning_effort" in payload) {
      delete payload.reasoning_effort;
      retry = true;
    }
    if (errLower.includes("max_completion_tokens") && "max_tokens" in payload) {
      delete payload.max_tokens;
      payload.max_completion_tokens = 8192;
      retry = true;
    } else if (errLower.includes("max_tokens") && "max_completion_tokens" in payload) {
      delete payload.max_completion_tokens;
      payload.max_tokens = 3200;
      retry = true;
    }
    if (errLower.includes("temperature") && "temperature" in payload) {
      delete payload.temperature;
      retry = true;
    }
    if (!retry) break;
    resp = await doPost(payload);
  }

  if (!resp.ok) {
    const rawErr = await resp.text().catch(() => "");
    let detail = rawErr.slice(0, 220);
    try {
      const parsed = JSON.parse(rawErr);
      detail = parsed?.error?.message || parsed?.message || detail;
    } catch (_) {}
    throw new Error(`HTTP ${resp.status} (${baseUrl}): ${detail}`);
  }

  const data = await resp.json();
  const text = extractOpenAIText(data);
  if (!text.trim()) {
    throw new Error(`模型返回空内容（finish_reason=${data?.choices?.[0]?.finish_reason || "unknown"}）`);
  }
  return text;
}

async function callGemini(settings, userPrompt) {
  if (!settings.apiKey) throw new Error("未填写 Gemini API Key");
  const baseUrl = normalizeBaseUrl(
    settings.baseUrl,
    "https://generativelanguage.googleapis.com/v1beta"
  );
  const model = (settings.model || "gemini-2.5-flash").trim().replace(/^models\//, "");
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
    },
  };
  let resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (resp.status === 400) {
    const errLower = (await resp.clone().text().catch(() => "")).toLowerCase();
    if (errLower.includes("responsemimetype") || errLower.includes("response_mime_type")) {
      delete body.generationConfig.responseMimeType;
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }
  }
  if (!resp.ok) {
    const rawErr = await resp.text().catch(() => "");
    let detail = rawErr.slice(0, 220);
    try {
      const parsed = JSON.parse(rawErr);
      detail = parsed?.error?.message || detail;
    } catch (_) {}
    throw new Error(`Gemini HTTP ${resp.status}: ${detail}`);
  }
  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || "").join("");
  if (!text.trim()) {
    throw new Error(`Gemini 返回空内容（reason=${data?.candidates?.[0]?.finishReason || "unknown"}）`);
  }
  return text;
}

async function callAnthropic(settings, userPrompt) {
  if (!settings.apiKey) throw new Error("未填写 Anthropic API Key");
  const baseUrl = normalizeBaseUrl(settings.baseUrl, "https://api.anthropic.com/v1");
  const model = (settings.model || "claude-3-5-haiku-latest").trim();
  const resp = await fetch(`${baseUrl}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": settings.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model,
      system: SYSTEM_PROMPT,
      max_tokens: 3200,
      temperature: 0.7,
      messages: [
        { role: "user", content: userPrompt },
        { role: "assistant", content: '{"cards":[' },
      ],
    }),
  });
  if (!resp.ok) {
    const rawErr = await resp.text().catch(() => "");
    let detail = rawErr.slice(0, 220);
    try {
      const parsed = JSON.parse(rawErr);
      detail = parsed?.error?.message || detail;
    } catch (_) {}
    throw new Error(`Anthropic HTTP ${resp.status}: ${detail}`);
  }
  const data = await resp.json();
  const blocks = data?.content || [];
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text || "").join("");
  if (!text.trim()) throw new Error("Anthropic 返回空内容");
  const trimmed = text.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[") ? trimmed : `{"cards":[${text}`;
}

async function invokeProvider(settings, userPrompt) {
  if (settings.provider === "gemini") {
    return callGemini(settings, userPrompt);
  }
  if (settings.provider === "anthropic") {
    return callAnthropic(settings, userPrompt);
  }
  return callOpenAICompatible(settings, userPrompt);
}

async function loadSettings() {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function setRunStatus(text) {
  try {
    await chrome.storage?.local?.set({ lastRunStatus: text });
  } catch (_) {}
}

async function generateBubbleCards({ prompt, context, forceDemo = false, overrideSettings = null }) {
  const settings = overrideSettings ? { ...DEFAULT_SETTINGS, ...overrideSettings } : await loadSettings();
  if (!settings.enabled && !forceDemo && !overrideSettings) {
    return { skipped: true };
  }

  const userPrompt =
    `用户刚刚发送的消息：\n${String(prompt || "").slice(0, 1200)}\n\n` +
    (context ? `最近对话上下文摘录：\n${String(context).slice(0, 900)}\n\n` : "") +
    '请严格按要求返回单个合法 JSON 对象 {"cards":[...]}（第 1 条为灵感设问，第 2 条为查漏微考题，title 不带前缀标签，中文正文引号用「」或“”）。';

  if (forceDemo || settings.provider === "demo") {
    // Only demo mode uses offline cards; wait briefly so it never flashes right on keypress
    await new Promise((r) => setTimeout(r, forceDemo ? 120 : 2200));
    await setRunStatus(`✓ 离线演示模式就绪（${new Date().toLocaleTimeString()}）`);
    return {
      ok: true,
      source: "demo",
      topic: String(prompt || "").slice(0, 60),
      cards: buildDemoCards(prompt),
    };
  }

  try {
    const t0 = Date.now();
    let cards = [];
    let lastParseErr = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const promptForAttempt =
        attempt === 0
          ? userPrompt
          : `${userPrompt}\n\n上次输出格式无法解析为合法 JSON，请务必只输出严格合法的 JSON 对象 {"cards":[...]}，不要附加任何解释或代码块，字符串内部不要出现未转义的英文双引号。`;
      const raw = await invokeProvider(settings, promptForAttempt);
      try {
        cards = parseModelJson(raw);
        if (cards.length > 0) {
          lastParseErr = null;
          break;
        }
        lastParseErr = new Error("模型返回 JSON 中没有有效卡片");
      } catch (parseErr) {
        lastParseErr = new Error(
          `JSON 解析失败（${parseErr?.message || parseErr}），原文开头：${String(raw).slice(0, 90)}`
        );
      }
    }

    if (lastParseErr || !cards.length) {
      throw lastParseErr || new Error("模型返回 JSON 中没有有效卡片");
    }

    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    await setRunStatus(
      `✓ 思考完成（${settings.provider}/${settings.model || "default"} · ${elapsedSec}s · ${new Date().toLocaleTimeString()}）`
    );
    return {
      ok: true,
      source: settings.provider,
      topic: String(prompt || "").slice(0, 60),
      cards,
    };
  } catch (err) {
    // Do NOT pop up an instant fake fallback bubble when a real model fails — stay completely quiet
    const errMsg = String(err?.message || err);
    await setRunStatus(`⚠ 模型调用失败：${errMsg}`);
    return {
      ok: false,
      warning: errMsg,
      error: errMsg,
    };
  }
}

if (typeof chrome !== "undefined" && chrome.runtime?.onInstalled && chrome.scripting?.executeScript) {
  chrome.runtime.onInstalled.addListener(async () => {
    try {
      const tabs = await chrome.tabs.query({
        url: [
          "https://chatgpt.com/*",
          "https://chat.openai.com/*",
          "https://claude.ai/*",
          "https://gemini.google.com/*",
        ],
      });
      for (const tab of tabs) {
        if (tab.id) {
          chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
        }
      }
    } catch (_) {}
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "WAITSPARK_GENERATE") {
      generateBubbleCards({
        prompt: msg.prompt || "",
        context: msg.context || "",
        forceDemo: Boolean(msg.forceDemo),
      })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (msg.type === "WAITSPARK_TEST_API") {
      generateBubbleCards({
        prompt: "如何在 MuJoCo 中稳定调整接触摩擦与仿真步长？",
        context: "",
        forceDemo: false,
        overrideSettings: msg.settings || null,
      })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    return false;
  });
}
