import { NextResponse } from "next/server";
import { extractText } from "unpdf";
import {
  AuthError,
  CHUNKS_COLLECTION,
  getDb,
  verifyUserFromRequest,
} from "@/lib/firebase";
import { embedText, generateStarterQuestions } from "@/lib/gemini";
import { chunkText, type StoredChunk, type TextChunk } from "@/lib/rag";

interface IngestRequestBody {
  title?: unknown;
  content?: unknown;
}

const EMBED_CONCURRENCY = 5;
const FIRESTORE_BATCH_LIMIT = 450;

function stripExtension(filename: string): string {
  return filename.replace(/\.[^/.]+$/, "").trim() || filename;
}

class UnsupportedFileError extends Error {}
class BadRequestError extends Error {}

async function extractFileContent(file: File): Promise<string> {
  const lowerName = file.name.toLowerCase();
  const isPdf = lowerName.endsWith(".pdf") || file.type === "application/pdf";
  const isPlainText =
    lowerName.endsWith(".txt") ||
    lowerName.endsWith(".md") ||
    file.type === "text/plain" ||
    file.type === "text/markdown";

  if (!isPdf && !isPlainText) {
    throw new UnsupportedFileError(
      "Unsupported file type. Please upload a .pdf, .txt, or .md file."
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());

  if (isPdf) {
    const { text } = await extractText(bytes, { mergePages: true });
    return text.trim();
  }

  return new TextDecoder("utf-8").decode(bytes).trim();
}

async function parseIngestInput(
  request: Request
): Promise<{ title: string; content: string }> {
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
      throw new BadRequestError("A file field is required.");
    }

    const rawTitle = formData.get("title");
    const explicitTitle = typeof rawTitle === "string" ? rawTitle.trim() : "";
    const title = explicitTitle || stripExtension(file.name);
    const content = await extractFileContent(file);

    if (!content) {
      throw new BadRequestError(
        `No extractable text found in "${file.name}".`
      );
    }

    return { title, content };
  }

  const body = (await request.json()) as IngestRequestBody;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const content = typeof body.content === "string" ? body.content.trim() : "";

  if (!title) {
    throw new BadRequestError("Title is required.");
  }

  if (!content) {
    throw new BadRequestError("Content is required.");
  }

  return { title, content };
}

async function embedChunks(
  chunks: readonly TextChunk[],
  title: string,
  userId: string
): Promise<StoredChunk[]> {
  const records: StoredChunk[] = [];
  for (let i = 0; i < chunks.length; i += EMBED_CONCURRENCY) {
    const slice = chunks.slice(i, i + EMBED_CONCURRENCY);
    const embeddings = await Promise.all(
      slice.map((chunk) =>
        embedText(chunk.text, "RETRIEVAL_DOCUMENT", title)
      )
    );

    for (let j = 0; j < slice.length; j++) {
      records.push({
        userId,
        title,
        chunkIndex: slice[j].chunkIndex,
        text: slice[j].text,
        embedding: embeddings[j],
      });
    }
  }
  return records;
}

export async function POST(request: Request) {
  try {
    const userId = await verifyUserFromRequest(request);
    const { title, content } = await parseIngestInput(request);

    const chunks = chunkText(content, 350, 50);
    if (chunks.length === 0) {
      return NextResponse.json(
        { error: "Content produced no word chunks." },
        { status: 400 }
      );
    }

    const [records, suggestedQuestions] = await Promise.all([
      embedChunks(chunks, title, userId),
      generateStarterQuestions(title, content),
    ]);

    const db = getDb();
    const collection = db.collection(CHUNKS_COLLECTION);

    for (let i = 0; i < records.length; i += FIRESTORE_BATCH_LIMIT) {
      const batch = db.batch();
      const batchSlice = records.slice(i, i + FIRESTORE_BATCH_LIMIT);
      for (const record of batchSlice) {
        batch.set(collection.doc(), record);
      }
      await batch.commit();
    }

    return NextResponse.json({
      title,
      chunksCreated: records.length,
      suggestedQuestions,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    if (
      error instanceof BadRequestError ||
      error instanceof UnsupportedFileError
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const message =
      error instanceof Error ? error.message : "Failed to ingest note.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
