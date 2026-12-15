import type { ChatMessage, Citation, RankedSource } from "./rag";

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const EMBEDDING_DIM = 384;

function getGroqApiKey(): string {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing required environment variable: GROQ_API_KEY");
  }
  return apiKey;
}

function getGroqModel(): string {
  return process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;
}

interface GroqChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface GroqChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

async function callGroqChat(options: {
  systemInstruction: string;
  userContent: string;
  temperature: number;
  jsonMode?: boolean;
}): Promise<string> {
  const apiKey = getGroqApiKey();
  const model = getGroqModel();

  const messages: GroqChatMessage[] = [
    { role: "system", content: options.systemInstruction },
    { role: "user", content: options.userContent },
  ];

  const response = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: options.temperature,
      ...(options.jsonMode
        ? { response_format: { type: "json_object" } }
        : {}),
    }),
  });

  const payload = (await response.json()) as GroqChatResponse;

  if (!response.ok) {
    const detail = payload.error?.message || `HTTP ${response.status}`;
    throw new Error(`Groq API error: ${detail}`);
  }

  return payload.choices?.[0]?.message?.content?.trim() ?? "";
}

function parseJsonResponse<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

function fnv1aHash(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function addHashedFeature(
  vector: Float64Array,
  feature: string,
  weight: number
): void {
  const idx = fnv1aHash(feature, 2166136261) % EMBEDDING_DIM;
  const sign = (fnv1aHash(feature, 33554467) & 1) === 0 ? 1 : -1;
  vector[idx] += sign * weight;
}

/**
 * Generates a deterministic L2-normalized 384-dim feature-hashed embedding
 * over word unigrams, bigrams, and character trigrams (no external API needed).
 */
export async function embedText(
  text: string,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" = "RETRIEVAL_DOCUMENT",
  title?: string
): Promise<number[]> {
  const combined =
    title && taskType === "RETRIEVAL_DOCUMENT" ? `${title} ${text}` : text;
  const tokens = combined
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);

  const vector = new Float64Array(EMBEDDING_DIM);
  if (tokens.length === 0) {
    return Array.from(vector);
  }

  const tf = new Map<string, number>();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }

  for (const [token, count] of tf.entries()) {
    const weight = 1 + Math.log(count);
    addHashedFeature(vector, `w:${token}`, weight);

    if (token.length >= 3) {
      const padded = `^${token}$`;
      for (let i = 0; i <= padded.length - 3; i++) {
        addHashedFeature(vector, `c:${padded.slice(i, i + 3)}`, weight * 0.35);
      }
    }
  }

  for (let i = 0; i < tokens.length - 1; i++) {
    addHashedFeature(vector, `b:${tokens[i]}_${tokens[i + 1]}`, 0.75);
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    normSq += vector[i] * vector[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    return Array.from(vector);
  }

  const normalized = new Array<number>(EMBEDDING_DIM);
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    normalized[i] = vector[i] / norm;
  }
  return normalized;
}

export async function generateStarterQuestions(
  title: string,
  content: string
): Promise<string[]> {
  const excerpt = content.slice(0, 12000);

  try {
    const raw = await callGroqChat({
      systemInstruction:
        'Generate exactly 4 concise, specific, answerable starter questions that a user could ask about this document and that can be answered directly from its text. Return ONLY a JSON object matching {"questions": ["..."]}.',
      userContent: [
        `Document Title: ${title}`,
        `Document Excerpt:\n${excerpt}`,
      ].join("\n\n"),
      temperature: 0.4,
      jsonMode: true,
    });

    const parsed = parseJsonResponse<{ questions?: unknown }>(raw, {});
    if (!Array.isArray(parsed.questions)) {
      return [];
    }

    return parsed.questions
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .map((q) => q.trim())
      .slice(0, 4);
  } catch {
    return [];
  }
}

export async function rewriteFollowUpQuery(
  question: string,
  history: readonly ChatMessage[]
): Promise<string> {
  if (history.length === 0) {
    return question;
  }

  const recentHistory = history
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const rewritten = await callGroqChat({
    systemInstruction: [
      "Rewrite the follow-up question into a single self-contained search query by resolving pronouns and implicit references from the conversation history.",
      "Return ONLY the rewritten search query text with no quotes, labels, or explanation.",
      "If the question is already self-contained, return it unchanged.",
    ].join(" "),
    userContent: [
      `Conversation history:\n${recentHistory}`,
      `Follow-up question: ${question}`,
    ].join("\n\n"),
    temperature: 0.1,
  });

  return rewritten || question;
}

export async function decomposeQueryForCorrectiveRag(
  query: string
): Promise<string[]> {
  try {
    const raw = await callGroqChat({
      systemInstruction:
        'The initial retrieval had low semantic similarity. Decompose the query into 2 focused, distinct search sub-queries to retrieve complementary facts needed to answer it. Return ONLY a JSON object matching {"subQueries": ["...", "..."]}.',
      userContent: `Original query: ${query}`,
      temperature: 0.2,
      jsonMode: true,
    });

    const parsed = parseJsonResponse<{ subQueries?: unknown }>(raw, {});
    if (!Array.isArray(parsed.subQueries)) {
      return [query];
    }

    const cleaned = parsed.subQueries
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .map((q) => q.trim())
      .slice(0, 2);

    return cleaned.length > 0 ? cleaned : [query];
  } catch {
    return [query];
  }
}

export interface StructuredAnswer {
  answer: string;
  citations: Citation[];
}

export async function answerFromChunks(
  question: string,
  sources: RankedSource[],
  history: readonly ChatMessage[] = []
): Promise<StructuredAnswer> {
  const contextBlock = sources
    .map(
      (source) =>
        `[${source.chunkIndex}] (Title: ${source.title})\n${source.text}`
    )
    .join("\n\n---\n\n");

  const historyBlock =
    history.length > 0
      ? `Recent conversation:\n${history
          .slice(-6)
          .map(
            (m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`
          )
          .join("\n")}\n\n`
      : "";

  const raw = await callGroqChat({
    systemInstruction: [
      "You are a precise question-answering assistant.",
      "Answer the user's question STRICTLY and ONLY using the provided context chunks.",
      "Do not use outside knowledge or make unsupported assumptions.",
      "In the 'answer' field, cite supporting chunks inline using their bracketed chunkIndex, e.g. [0] or [1][3].",
      "In the 'citations' array, include one entry for each cited chunk with its integer chunkIndex and an 'exactQuote' copied verbatim (exact character-for-character substring) from that chunk's text supporting your claim.",
      "If the provided chunks do not contain enough information to answer the question, state that clearly in 'answer' and return an empty 'citations' array.",
      'Return ONLY a JSON object with this exact schema: {"answer": string, "citations": [{"chunkIndex": number, "exactQuote": string}]}.',
    ].join(" "),
    userContent: `${historyBlock}Context chunks:\n\n${contextBlock}\n\nQuestion: ${question}`,
    temperature: 0.2,
    jsonMode: true,
  });

  const parsed = parseJsonResponse<{
    answer?: unknown;
    citations?: unknown;
  }>(raw, {});

  const answer =
    typeof parsed.answer === "string" ? parsed.answer.trim() : "";
  if (!answer) {
    throw new Error("Groq returned an empty structured response.");
  }

  const validIndices = new Set(sources.map((s) => s.chunkIndex));
  const citations: Citation[] = Array.isArray(parsed.citations)
    ? parsed.citations
        .filter(
          (c): c is { chunkIndex: number; exactQuote: string } =>
            typeof c === "object" &&
            c !== null &&
            typeof (c as Citation).chunkIndex === "number" &&
            validIndices.has((c as Citation).chunkIndex) &&
            typeof (c as Citation).exactQuote === "string" &&
            (c as Citation).exactQuote.trim().length > 0
        )
        .map((c) => ({
          chunkIndex: c.chunkIndex,
          exactQuote: c.exactQuote.trim(),
        }))
    : [];

  return { answer, citations };
}
