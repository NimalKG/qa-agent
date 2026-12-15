import { GoogleGenAI, Type } from "@google/genai";
import type { ChatMessage, Citation, RankedSource } from "./rag";

const EMBEDDING_MODEL = "gemini-embedding-001";
const GENERATION_MODEL = "gemini-2.5-flash";

let cachedClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  if (cachedClient) {
    return cachedClient;
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing required environment variable: GEMINI_API_KEY");
  }

  cachedClient = new GoogleGenAI({ apiKey });
  return cachedClient;
}

function parseJsonResponse<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function embedText(
  text: string,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" = "RETRIEVAL_DOCUMENT",
  title?: string
): Promise<number[]> {
  const ai = getGeminiClient();
  const response = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: text,
    config: {
      taskType,
      ...(title && taskType === "RETRIEVAL_DOCUMENT" ? { title } : {}),
    },
  });

  const values = response.embeddings?.[0]?.values;
  if (!values || values.length === 0) {
    throw new Error("Gemini returned an empty embedding vector.");
  }

  return values;
}

export async function generateStarterQuestions(
  title: string,
  content: string
): Promise<string[]> {
  const ai = getGeminiClient();
  const excerpt = content.slice(0, 12000);

  try {
    const response = await ai.models.generateContent({
      model: GENERATION_MODEL,
      contents: [
        `Document Title: ${title}`,
        `Document Excerpt:\n${excerpt}`,
      ].join("\n\n"),
      config: {
        systemInstruction:
          "Generate exactly 4 concise, specific, answerable starter questions that a user could ask about this document and that can be answered directly from its text.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            questions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ["questions"],
        },
        temperature: 0.4,
      },
    });

    const parsed = parseJsonResponse<{ questions?: unknown }>(
      response.text,
      {}
    );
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

  const ai = getGeminiClient();
  const recentHistory = history
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const response = await ai.models.generateContent({
    model: GENERATION_MODEL,
    contents: [
      `Conversation history:\n${recentHistory}`,
      `Follow-up question: ${question}`,
    ].join("\n\n"),
    config: {
      systemInstruction: [
        "Rewrite the follow-up question into a single self-contained search query by resolving pronouns and implicit references from the conversation history.",
        "Return ONLY the rewritten search query text with no quotes, labels, or explanation.",
        "If the question is already self-contained, return it unchanged.",
      ].join(" "),
      temperature: 0.1,
    },
  });

  return response.text?.trim() || question;
}

export async function decomposeQueryForCorrectiveRag(
  query: string
): Promise<string[]> {
  const ai = getGeminiClient();

  try {
    const response = await ai.models.generateContent({
      model: GENERATION_MODEL,
      contents: `Original query: ${query}`,
      config: {
        systemInstruction:
          "The initial retrieval had low semantic similarity. Decompose the query into 2 focused, distinct search sub-queries to retrieve complementary facts needed to answer it.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            subQueries: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ["subQueries"],
        },
        temperature: 0.2,
      },
    });

    const parsed = parseJsonResponse<{ subQueries?: unknown }>(
      response.text,
      {}
    );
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
  const ai = getGeminiClient();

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

  const response = await ai.models.generateContent({
    model: GENERATION_MODEL,
    contents: `${historyBlock}Context chunks:\n\n${contextBlock}\n\nQuestion: ${question}`,
    config: {
      systemInstruction: [
        "You are a precise question-answering assistant.",
        "Answer the user's question STRICTLY and ONLY using the provided context chunks.",
        "Do not use outside knowledge or make unsupported assumptions.",
        "In the 'answer' field, cite supporting chunks inline using their bracketed chunkIndex, e.g. [0] or [1][3].",
        "In the 'citations' array, include one entry for each cited chunk with its integer chunkIndex and an 'exactQuote' copied verbatim (exact character-for-character substring) from that chunk's text supporting your claim.",
        "If the provided chunks do not contain enough information to answer the question, state that clearly in 'answer' and return an empty 'citations' array.",
      ].join(" "),
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          answer: { type: Type.STRING },
          citations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                chunkIndex: { type: Type.INTEGER },
                exactQuote: { type: Type.STRING },
              },
              required: ["chunkIndex", "exactQuote"],
            },
          },
        },
        required: ["answer", "citations"],
      },
      temperature: 0.2,
    },
  });

  const parsed = parseJsonResponse<{
    answer?: unknown;
    citations?: unknown;
  }>(response.text, {});

  const answer =
    typeof parsed.answer === "string" ? parsed.answer.trim() : "";
  if (!answer) {
    throw new Error("Gemini returned an empty structured response.");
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
