export interface TextChunk {
  chunkIndex: number;
  text: string;
}

export interface StoredChunk {
  userId: string;
  title: string;
  chunkIndex: number;
  text: string;
  embedding: number[];
}

export interface SearchCandidate {
  id: string;
  title: string;
  chunkIndex: number;
  text: string;
  embedding: number[];
}

export interface RankedSource {
  id: string;
  title: string;
  chunkIndex: number;
  text: string;
  score: number;
  vectorScore: number;
  keywordScore: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface Citation {
  chunkIndex: number;
  exactQuote: string;
}

const RRF_K = 60;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

/**
 * Splits text into ~350-word chunks with 50-word overlap.
 */
export function chunkText(
  content: string,
  chunkSize = 350,
  overlap = 50
): TextChunk[] {
  const words = content.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [];
  }

  const step = Math.max(1, chunkSize - overlap);
  const chunks: TextChunk[] = [];

  for (let start = 0; start < words.length; start += step) {
    const end = Math.min(start + chunkSize, words.length);
    chunks.push({
      chunkIndex: chunks.length,
      text: words.slice(start, end).join(" "),
    });

    if (end >= words.length) {
      break;
    }
  }

  return chunks;
}

/**
 * Computes cosine similarity between two equal-length embedding vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

/**
 * Computes BM25-style keyword relevance scores for every candidate document.
 */
export function computeBm25Scores(
  query: string,
  documents: readonly string[]
): number[] {
  const n = documents.length;
  if (n === 0) {
    return [];
  }

  const queryTokens = Array.from(new Set(tokenize(query)));
  if (queryTokens.length === 0) {
    return new Array<number>(n).fill(0);
  }

  const docTokenCounts: Map<string, number>[] = new Array(n);
  const docLengths = new Array<number>(n);
  const docFreq = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < n; i++) {
    const tokens = tokenize(documents[i]);
    docLengths[i] = tokens.length;
    totalLen += tokens.length;

    const counts = new Map<string, number>();
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    docTokenCounts[i] = counts;

    for (const qToken of queryTokens) {
      if (counts.has(qToken)) {
        docFreq.set(qToken, (docFreq.get(qToken) ?? 0) + 1);
      }
    }
  }

  const avgDocLen = totalLen > 0 ? totalLen / n : 1;
  const scores = new Array<number>(n).fill(0);

  for (let i = 0; i < n; i++) {
    const counts = docTokenCounts[i];
    const docLen = docLengths[i];
    let score = 0;

    for (const qToken of queryTokens) {
      const tf = counts.get(qToken) ?? 0;
      if (tf === 0) continue;

      const df = docFreq.get(qToken) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const norm = 1 - BM25_B + BM25_B * (docLen / avgDocLen);
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
    }

    scores[i] = score;
  }

  return scores;
}

/**
 * Ranks candidate chunks using Hybrid Search (vector cosine similarity + BM25)
 * combined via Reciprocal Rank Fusion:
 *   rrfScore = 1 / (60 + vectorRank) + 1 / (60 + keywordRank)
 */
export function hybridRankChunks(
  candidates: readonly SearchCandidate[],
  query: string,
  queryEmbedding: number[],
  topK = 4
): RankedSource[] {
  if (candidates.length === 0) {
    return [];
  }

  const keywordScores = computeBm25Scores(
    query,
    candidates.map((c) => `${c.title} ${c.text}`)
  );

  const items = candidates.map((candidate, index) => ({
    candidate,
    vectorScore: cosineSimilarity(queryEmbedding, candidate.embedding),
    keywordScore: keywordScores[index] ?? 0,
  }));

  const byVector = [...items].sort((a, b) => b.vectorScore - a.vectorScore);
  const vectorRankById = new Map<string, number>();
  byVector.forEach((item, idx) => {
    vectorRankById.set(item.candidate.id, idx + 1);
  });

  const byKeyword = [...items].sort((a, b) => {
    if (b.keywordScore !== a.keywordScore) {
      return b.keywordScore - a.keywordScore;
    }
    return b.vectorScore - a.vectorScore;
  });
  const keywordRankById = new Map<string, number>();
  byKeyword.forEach((item, idx) => {
    keywordRankById.set(item.candidate.id, idx + 1);
  });

  const fused: RankedSource[] = items.map((item) => {
    const vRank = vectorRankById.get(item.candidate.id) ?? items.length;
    const kRank = keywordRankById.get(item.candidate.id) ?? items.length;
    const rrfScore = 1 / (RRF_K + vRank) + 1 / (RRF_K + kRank);

    return {
      id: item.candidate.id,
      title: item.candidate.title,
      chunkIndex: item.candidate.chunkIndex,
      text: item.candidate.text,
      score: rrfScore,
      vectorScore: item.vectorScore,
      keywordScore: item.keywordScore,
    };
  });

  fused.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return b.vectorScore - a.vectorScore;
  });

  return fused.slice(0, topK);
}
