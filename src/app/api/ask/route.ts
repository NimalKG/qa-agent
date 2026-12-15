import { NextResponse } from "next/server";
import {
  AuthError,
  CHUNKS_COLLECTION,
  getDb,
  verifyUserFromRequest,
} from "@/lib/firebase";
import {
  answerFromChunks,
  decomposeQueryForCorrectiveRag,
  embedText,
  rewriteFollowUpQuery,
} from "@/lib/gemini";
import {
  hybridRankChunks,
  type ChatMessage,
  type Citation,
  type RankedSource,
  type SearchCandidate,
} from "@/lib/rag";

interface AskRequestBody {
  question?: unknown;
  title?: unknown;
  history?: unknown;
}

const TOP_K = 4;
const CRAG_SIMILARITY_THRESHOLD = 0.55;

function parseHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  return raw
    .filter(
      (item): item is ChatMessage =>
        typeof item === "object" &&
        item !== null &&
        ((item as ChatMessage).role === "user" ||
          (item as ChatMessage).role === "assistant") &&
        typeof (item as ChatMessage).content === "string" &&
        (item as ChatMessage).content.trim().length > 0
    )
    .map((item) => ({
      role: item.role,
      content: item.content.trim(),
    }));
}

export async function POST(request: Request) {
  try {
    const userId = await verifyUserFromRequest(request);
    const body = (await request.json()) as AskRequestBody;
    const question =
      typeof body.question === "string" ? body.question.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const history = parseHistory(body.history);

    if (!question) {
      return NextResponse.json(
        { error: "Question is required." },
        { status: 400 }
      );
    }

    const db = getDb();
    let query = db
      .collection(CHUNKS_COLLECTION)
      .where("userId", "==", userId);

    if (title) {
      query = query.where("title", "==", title);
    }

    const snapshot = await query.get();

    if (snapshot.empty) {
      return NextResponse.json({
        answer: title
          ? `No chunks found in your library for title "${title}".`
          : "No chunks found in your library. Upload or ingest a note first.",
        citations: [] as Citation[],
        sources: [] as RankedSource[],
        rewrittenQueries: [] as string[],
      });
    }

    const candidates: SearchCandidate[] = [];
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (
        typeof data.title !== "string" ||
        typeof data.chunkIndex !== "number" ||
        typeof data.text !== "string" ||
        !Array.isArray(data.embedding)
      ) {
        continue;
      }

      const embedding = data.embedding.filter(
        (v): v is number => typeof v === "number"
      );
      if (embedding.length !== data.embedding.length) {
        continue;
      }

      candidates.push({
        id: doc.id,
        title: data.title,
        chunkIndex: data.chunkIndex,
        text: data.text,
        embedding,
      });
    }

    if (candidates.length === 0) {
      return NextResponse.json({
        answer: "No valid embedded chunks were found for your query.",
        citations: [] as Citation[],
        sources: [] as RankedSource[],
        rewrittenQueries: [] as string[],
      });
    }

    const standaloneQuery =
      history.length > 0
        ? await rewriteFollowUpQuery(question, history)
        : question;

    const initialEmbedding = await embedText(standaloneQuery, "RETRIEVAL_QUERY");
    let topSources = hybridRankChunks(
      candidates,
      standaloneQuery,
      initialEmbedding,
      TOP_K
    );
    let rewrittenQueries: string[] = [];

    const topVectorScore = topSources[0]?.vectorScore ?? 0;
    if (topSources.length > 0 && topVectorScore < CRAG_SIMILARITY_THRESHOLD) {
      const subQueries = await decomposeQueryForCorrectiveRag(standaloneQuery);
      const subEmbeddings = await Promise.all(
        subQueries.map((q) => embedText(q, "RETRIEVAL_QUERY"))
      );

      const dedupedByChunkIndex = new Map<number, RankedSource>();
      subQueries.forEach((subQuery, idx) => {
        const ranked = hybridRankChunks(
          candidates,
          subQuery,
          subEmbeddings[idx],
          TOP_K
        );
        for (const item of ranked) {
          const existing = dedupedByChunkIndex.get(item.chunkIndex);
          if (!existing || item.score > existing.score) {
            dedupedByChunkIndex.set(item.chunkIndex, item);
          }
        }
      });

      const cragSources = Array.from(dedupedByChunkIndex.values())
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return b.vectorScore - a.vectorScore;
        })
        .slice(0, TOP_K);

      if (cragSources.length > 0) {
        topSources = cragSources;
        rewrittenQueries = subQueries;
      }
    }

    const { answer, citations } = await answerFromChunks(
      question,
      topSources,
      history
    );

    return NextResponse.json({
      answer,
      citations,
      sources: topSources,
      rewrittenQueries,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    const message =
      error instanceof Error ? error.message : "Failed to answer question.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
