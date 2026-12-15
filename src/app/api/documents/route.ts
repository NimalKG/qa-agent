import { NextResponse } from "next/server";
import {
  AuthError,
  CHUNKS_COLLECTION,
  getDb,
  verifyUserFromRequest,
} from "@/lib/firebase";

export interface UserDocumentSummary {
  title: string;
  chunksCount: number;
}

export async function GET(request: Request) {
  try {
    const userId = await verifyUserFromRequest(request);
    const db = getDb();

    const snapshot = await db
      .collection(CHUNKS_COLLECTION)
      .where("userId", "==", userId)
      .select("title")
      .get();

    const counts = new Map<string, number>();
    for (const doc of snapshot.docs) {
      const title = doc.get("title");
      if (typeof title === "string" && title.trim()) {
        counts.set(title, (counts.get(title) ?? 0) + 1);
      }
    }

    const documents: UserDocumentSummary[] = Array.from(counts.entries())
      .map(([title, chunksCount]) => ({ title, chunksCount }))
      .sort((a, b) => a.title.localeCompare(b.title));

    return NextResponse.json({ documents });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    const message =
      error instanceof Error ? error.message : "Failed to fetch documents.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
