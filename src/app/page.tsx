"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { AuthCard } from "@/components/AuthCard";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useAuth } from "@/context/AuthContext";

interface SourceChunk {
  id: string;
  title: string;
  chunkIndex: number;
  text: string;
  score: number;
  vectorScore?: number;
  keywordScore?: number;
}

interface Citation {
  chunkIndex: number;
  exactQuote: string;
}

interface IngestResult {
  title: string;
  chunksCreated: number;
  suggestedQuestions: string[];
}

interface AskResponse {
  answer: string;
  citations: Citation[];
  sources: SourceChunk[];
  rewrittenQueries: string[];
}

interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  sources?: SourceChunk[];
  rewrittenQueries?: string[];
}

interface UserDocument {
  title: string;
  chunksCount: number;
}

const ACCEPTED_EXTENSIONS = [".pdf", ".txt", ".md"] as const;

function hasAcceptedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  return ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function getTitleFromFilename(filename: string): string {
  return filename.replace(/\.[^/.]+$/, "");
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function estimateChunkCount(wordCount: number): number {
  if (wordCount === 0) return 0;
  if (wordCount <= 350) return 1;
  return Math.ceil((wordCount - 350) / 300) + 1;
}

function extractCitedIndices(
  answer: string,
  citations: readonly Citation[] = []
): Set<number> {
  const cited = new Set<number>();
  for (const match of answer.matchAll(/\[(\d+)\]/g)) {
    cited.add(Number(match[1]));
  }
  for (const citation of citations) {
    cited.add(citation.chunkIndex);
  }
  return cited;
}

function renderAnswerWithCitations(
  answer: string,
  onSelectCitation: (chunkIndex: number) => void
): ReactNode {
  const parts = answer.split(/(\[\d+\])/g);
  return parts.map((part, idx) => {
    const match = /^\[(\d+)\]$/.exec(part);
    if (!match) {
      return <span key={idx}>{part}</span>;
    }
    const chunkIndex = Number(match[1]);
    return (
      <button
        key={idx}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onSelectCitation(chunkIndex);
        }}
        className="mx-0.5 inline-flex items-center rounded bg-indigo-100 px-1.5 py-0.5 font-mono text-xs font-semibold text-indigo-700 transition hover:bg-indigo-200 dark:bg-indigo-950 dark:text-indigo-300 dark:hover:bg-indigo-900"
        title={`Jump to chunk [${chunkIndex}]`}
      >
        [{chunkIndex}]
      </button>
    );
  });
}

function highlightTextWithQuotes(
  text: string,
  quotes: readonly string[]
): ReactNode {
  const cleanQuotes = quotes.map((q) => q.trim()).filter(Boolean);
  if (cleanQuotes.length === 0) {
    return text;
  }

  const ranges: Array<{ start: number; end: number }> = [];
  const lowerText = text.toLowerCase();

  for (const quote of cleanQuotes) {
    let idx = text.indexOf(quote);
    if (idx === -1) {
      idx = lowerText.indexOf(quote.toLowerCase());
    }
    if (idx !== -1) {
      ranges.push({ start: idx, end: idx + quote.length });
    }
  }

  if (ranges.length === 0) {
    return text;
  }

  ranges.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && range.start <= prev.end) {
      prev.end = Math.max(prev.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }

  const nodes: ReactNode[] = [];
  let cursor = 0;
  merged.forEach((range, i) => {
    if (range.start > cursor) {
      nodes.push(text.slice(cursor, range.start));
    }
    nodes.push(
      <mark
        key={`mark-${i}-${range.start}`}
        className="rounded bg-amber-200/75 px-0.5 text-slate-900 dark:bg-amber-400/25 dark:text-amber-100"
      >
        {text.slice(range.start, range.end)}
      </mark>
    );
    cursor = range.end;
  });

  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }

  return nodes;
}

export default function HomePage() {
  const { user, loading: authLoading, logout, getIdToken } = useAuth();

  // Left column: Ingest & user documents state
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [showManualPaste, setShowManualPaste] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [ingestResult, setIngestResult] = useState<IngestResult | null>(null);
  const [documents, setDocuments] = useState<UserDocument[]>([]);
  const [loadingDocuments, setLoadingDocuments] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Right column: Multi-turn RAG chat & source inspection state
  const [question, setQuestion] = useState("");
  const [titleFilter, setTitleFilter] = useState("");
  const [suggestedQuestions, setSuggestedQuestions] = useState<string[]>([]);
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [highlightedChunk, setHighlightedChunk] = useState<number | null>(null);

  const fetchDocuments = useCallback(async () => {
    if (!user) {
      setDocuments([]);
      return;
    }

    setLoadingDocuments(true);
    try {
      const token = await getIdToken();
      const response = await fetch("/api/documents", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as {
        documents?: UserDocument[];
      };
      setDocuments(Array.isArray(data.documents) ? data.documents : []);
    } catch {
      // Keep UI usable even if documents list fails to load
    } finally {
      setLoadingDocuments(false);
    }
  }, [user, getIdToken]);

  useEffect(() => {
    if (user) {
      void fetchDocuments();
    } else {
      setDocuments([]);
      setChatHistory([]);
      setActiveTurnId(null);
      setSuggestedQuestions([]);
      setIngestResult(null);
      setTitleFilter("");
      setHighlightedChunk(null);
    }
  }, [user, fetchDocuments]);

  const wordCount = useMemo(() => {
    const trimmed = noteContent.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [noteContent]);

  const estimatedChunks = useMemo(
    () => estimateChunkCount(wordCount),
    [wordCount]
  );

  const activeAssistantTurn = useMemo(() => {
    const assistantTurns = chatHistory.filter((t) => t.role === "assistant");
    if (assistantTurns.length === 0) return null;
    if (activeTurnId) {
      const match = assistantTurns.find((t) => t.id === activeTurnId);
      if (match) return match;
    }
    return assistantTurns[assistantTurns.length - 1];
  }, [chatHistory, activeTurnId]);

  const activeCitedIndices = useMemo(
    () =>
      activeAssistantTurn
        ? extractCitedIndices(
            activeAssistantTurn.content,
            activeAssistantTurn.citations
          )
        : new Set<number>(),
    [activeAssistantTurn]
  );

  function selectFile(file: File) {
    if (!hasAcceptedExtension(file.name)) {
      setIngestError(
        "Unsupported file type. Please upload a .pdf, .txt, or .md file."
      );
      return;
    }

    setIngestError(null);
    setIngestResult(null);
    setSelectedFile(file);
    setNoteTitle((prev) =>
      prev.trim() ? prev : getTitleFromFilename(file.name)
    );
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) {
      selectFile(file);
    }
    event.target.value = "";
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      selectFile(file);
    }
  }

  async function handleIngest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIngestError(null);
    setIngestResult(null);

    if (!selectedFile) {
      if (!noteTitle.trim()) {
        setIngestError("Please enter a note title or select a file.");
        return;
      }
      if (!noteContent.trim()) {
        setShowManualPaste(true);
        setIngestError("Please select a file or paste note content.");
        return;
      }
    }

    setIngesting(true);

    try {
      const token = await getIdToken();
      let response: Response;

      if (selectedFile) {
        const formData = new FormData();
        formData.append("file", selectedFile);
        if (noteTitle.trim()) {
          formData.append("title", noteTitle.trim());
        }
        response = await fetch("/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
          },
          body: formData,
        });
      } else {
        response = await fetch("/api/ingest", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            title: noteTitle,
            content: noteContent,
          }),
        });
      }

      const data = (await response.json()) as Partial<IngestResult> & {
        error?: string;
      };

      if (!response.ok) {
        throw new Error(data.error || "Failed to ingest note.");
      }

      const questions = Array.isArray(data.suggestedQuestions)
        ? data.suggestedQuestions
        : [];

      setIngestResult({
        title: data.title ?? noteTitle.trim(),
        chunksCreated: data.chunksCreated ?? 0,
        suggestedQuestions: questions,
      });
      setSuggestedQuestions(questions);
      setSelectedFile(null);
      setNoteContent("");
      setNoteTitle("");
      void fetchDocuments();
    } catch (error) {
      setIngestError(
        error instanceof Error ? error.message : "Failed to ingest note."
      );
    } finally {
      setIngesting(false);
    }
  }

  async function submitQuestion(rawQuestion: string) {
    const trimmed = rawQuestion.trim();
    if (!trimmed || asking) {
      return;
    }

    setAsking(true);
    setAskError(null);
    setHighlightedChunk(null);
    setQuestion("");

    const priorHistory = chatHistory.slice(-6).map((turn) => ({
      role: turn.role,
      content: turn.content,
    }));

    const userTurn: ChatTurn = {
      id: `user-${Date.now()}`,
      role: "user",
      content: trimmed,
    };

    setChatHistory((prev) => [...prev, userTurn]);

    try {
      const token = await getIdToken();
      const response = await fetch("/api/ask", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          question: trimmed,
          title: titleFilter.trim() || undefined,
          history: priorHistory,
        }),
      });

      const data = (await response.json()) as Partial<AskResponse> & {
        error?: string;
      };

      if (!response.ok) {
        throw new Error(data.error || "Failed to generate answer.");
      }

      const assistantTurn: ChatTurn = {
        id: `assistant-${Date.now()}`,
        role: "assistant",
        content: data.answer ?? "",
        citations: Array.isArray(data.citations) ? data.citations : [],
        sources: Array.isArray(data.sources) ? data.sources : [],
        rewrittenQueries: Array.isArray(data.rewrittenQueries)
          ? data.rewrittenQueries
          : [],
      };

      setChatHistory((prev) => [...prev, assistantTurn]);
      setActiveTurnId(assistantTurn.id);
    } catch (error) {
      setAskError(
        error instanceof Error ? error.message : "Failed to generate answer."
      );
    } finally {
      setAsking(false);
    }
  }

  async function handleAsk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await submitQuestion(question);
  }

  function handleClearChat() {
    setChatHistory([]);
    setActiveTurnId(null);
    setHighlightedChunk(null);
    setAskError(null);
  }

  function handleSelectCitation(turnId: string, chunkIndex: number) {
    setActiveTurnId(turnId);
    setHighlightedChunk(chunkIndex);
    requestAnimationFrame(() => {
      const el = document.getElementById(`source-chunk-${chunkIndex}`);
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  const userInitial =
    user?.displayName?.[0]?.toUpperCase() ||
    user?.email?.[0]?.toUpperCase() ||
    "U";

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      <header className="mb-8 border-b border-slate-200 pb-5 dark:border-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Notes RAG
            </h1>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Hybrid Search (BM25 + Vector RRF) &middot; CRAG &middot; Verbatim
              Citations
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <ThemeToggle />

            {user && (
              <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 dark:border-slate-800 dark:bg-slate-900">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.email ?? "User avatar"}
                    className="h-6 w-6 rounded-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-indigo-600 text-xs font-semibold text-white">
                    {userInitial}
                  </span>
                )}
                <span className="max-w-[180px] truncate text-xs font-medium text-slate-700 dark:text-slate-200">
                  {user.email || user.displayName}
                </span>
                <button
                  type="button"
                  onClick={() => void logout()}
                  className="rounded-md border border-slate-200 px-2 py-0.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                >
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {authLoading ? (
        <div className="mx-auto mt-16 max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-xs dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          Checking authentication...
        </div>
      ) : !user ? (
        <AuthCard />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Left Column: Ingest Notes */}
          <section className="flex flex-col rounded-xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                1. Ingest Notes
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Upload a document or paste text to split into ~350-word chunks
                with 50-word overlap, embed locally, and generate starter
                questions with Groq.
              </p>
            </div>

            <form onSubmit={handleIngest} className="flex flex-1 flex-col gap-4">
              <div>
                <label
                  htmlFor="note-title"
                  className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300"
                >
                  Note Title{" "}
                  <span className="font-normal text-slate-400 dark:text-slate-500">
                    (optional for files — defaults to filename)
                  </span>
                </label>
                <input
                  id="note-title"
                  type="text"
                  value={noteTitle}
                  onChange={(e) => setNoteTitle(e.target.value)}
                  placeholder={
                    selectedFile
                      ? getTitleFromFilename(selectedFile.name)
                      : "e.g. Architecture Notes"
                  }
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
                />
              </div>

              <div>
                <span className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300">
                  Upload Document{" "}
                  <span className="font-normal text-slate-400 dark:text-slate-500">
                    (.pdf, .txt, .md)
                  </span>
                </span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center transition ${
                    isDragging
                      ? "border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/40"
                      : "border-slate-300 bg-slate-50/60 hover:border-slate-400 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950/60 dark:hover:border-slate-600 dark:hover:bg-slate-950"
                  }`}
                >
                  <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                    Drag &amp; drop a file here, or{" "}
                    <span className="text-indigo-600 underline dark:text-indigo-400">
                      browse
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Supports .pdf, .txt, and .md files
                  </p>
                  {selectedFile && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="mt-3 inline-flex items-center gap-2 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/70 dark:text-indigo-300"
                    >
                      <span>
                        {selectedFile.name} ({formatFileSize(selectedFile.size)}
                        )
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedFile(null)}
                        className="text-indigo-500 hover:text-indigo-800 dark:text-indigo-400 dark:hover:text-indigo-200"
                        aria-label="Clear selected file"
                      >
                        &times;
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/50 dark:border-slate-800 dark:bg-slate-950/50">
                <button
                  type="button"
                  onClick={() => setShowManualPaste((prev) => !prev)}
                  aria-expanded={showManualPaste}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-slate-700 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100"
                >
                  <span>Or paste text manually</span>
                  <span className="font-mono text-slate-400 dark:text-slate-500">
                    {showManualPaste ? "−" : "+"}
                  </span>
                </button>

                {showManualPaste && (
                  <div className="border-t border-slate-200 p-3.5 dark:border-slate-800">
                    <div className="mb-1.5 flex items-center justify-between">
                      <label
                        htmlFor="note-content"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        Note Content
                      </label>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {wordCount} {wordCount === 1 ? "word" : "words"}{" "}
                        &middot; {estimatedChunks}{" "}
                        {estimatedChunks === 1 ? "chunk" : "chunks"}
                      </span>
                    </div>
                    <textarea
                      id="note-content"
                      value={noteContent}
                      onChange={(e) => {
                        setNoteContent(e.target.value);
                        if (e.target.value.trim() && selectedFile) {
                          setSelectedFile(null);
                        }
                      }}
                      placeholder="Paste your notes, meeting transcript, or documentation here..."
                      rows={9}
                      className="min-h-[180px] w-full resize-y rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </div>
                )}
              </div>

              {ingestError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
                  {ingestError}
                </div>
              )}

              {ingestResult && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                  <span>
                    Indexed <strong>{ingestResult.chunksCreated}</strong>{" "}
                    {ingestResult.chunksCreated === 1 ? "chunk" : "chunks"}{" "}
                    under <strong>{ingestResult.title}</strong>.
                  </span>
                  <button
                    type="button"
                    onClick={() => setTitleFilter(ingestResult.title)}
                    className="text-xs font-medium text-emerald-700 underline hover:text-emerald-900 dark:text-emerald-300 dark:hover:text-emerald-100"
                  >
                    Filter questions by this title
                  </button>
                </div>
              )}

              <button
                type="submit"
                disabled={ingesting}
                className="inline-flex items-center justify-center rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-indigo-600 dark:hover:bg-indigo-500"
              >
                {ingesting
                  ? "Extracting, Chunking & Embedding..."
                  : selectedFile
                    ? "Ingest File"
                    : "Ingest Note"}
              </button>
            </form>

            {/* User's Private Documents List */}
            <div className="mt-6 border-t border-slate-200 pt-4 dark:border-slate-800">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Your Documents ({documents.length})
                </h3>
                {loadingDocuments && (
                  <span className="text-[11px] text-slate-400">
                    Refreshing...
                  </span>
                )}
              </div>
              {documents.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No documents uploaded yet.
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {documents.map((doc) => {
                    const isActive = titleFilter.trim() === doc.title;
                    return (
                      <button
                        key={doc.title}
                        type="button"
                        onClick={() =>
                          setTitleFilter(isActive ? "" : doc.title)
                        }
                        title={
                          isActive
                            ? "Click to clear title filter"
                            : `Filter questions to "${doc.title}"`
                        }
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                          isActive
                            ? "border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-950/80 dark:text-indigo-200"
                            : "border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:border-slate-600"
                        }`}
                      >
                        <span>{doc.title}</span>
                        <span className="font-mono text-[10px] opacity-70">
                          {doc.chunksCount}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Right Column: Ask & Inspect Sources */}
          <section className="flex flex-col rounded-xl border border-slate-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4 flex items-start justify-between gap-2">
              <div>
                <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                  2. Ask &amp; Inspect Sources
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Hybrid RRF retrieval with query rewriting, CRAG sub-queries,
                  and verbatim quote citations.
                </p>
              </div>
              {chatHistory.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearChat}
                  className="shrink-0 rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                >
                  Clear Chat
                </button>
              )}
            </div>

            <div className="mb-4">
              <label
                htmlFor="title-filter"
                className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Title Filter{" "}
                <span className="font-normal text-slate-400 dark:text-slate-500">
                  (optional)
                </span>
              </label>
              <div className="flex gap-2">
                <input
                  id="title-filter"
                  type="text"
                  value={titleFilter}
                  onChange={(e) => setTitleFilter(e.target.value)}
                  placeholder="Leave blank to search all your notes"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
                />
                {titleFilter && (
                  <button
                    type="button"
                    onClick={() => setTitleFilter("")}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {/* Multi-turn Chat History */}
            <div className="mb-4 max-h-[340px] space-y-3 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/70">
              {chatHistory.length === 0 ? (
                <p className="py-4 text-center text-xs text-slate-500 dark:text-slate-400">
                  Ask a question below (or pick a starter question after
                  uploading a document) to start a grounded conversation.
                </p>
              ) : (
                chatHistory.map((turn) => {
                  if (turn.role === "user") {
                    return (
                      <div key={turn.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-lg bg-indigo-600 px-3.5 py-2 text-sm text-white">
                          {turn.content}
                        </div>
                      </div>
                    );
                  }

                  const isSelectedTurn = activeAssistantTurn?.id === turn.id;
                  return (
                    <div
                      key={turn.id}
                      onClick={() => setActiveTurnId(turn.id)}
                      className={`cursor-pointer rounded-lg border bg-white p-3.5 transition dark:bg-slate-900 ${
                        isSelectedTurn
                          ? "border-indigo-300 ring-1 ring-indigo-200 dark:border-indigo-700 dark:ring-indigo-900"
                          : "border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700"
                      }`}
                    >
                      {turn.rewrittenQueries &&
                        turn.rewrittenQueries.length > 0 && (
                          <div className="mb-2 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-200">
                              Multi-hop sub-queries:{" "}
                              {turn.rewrittenQueries.join(" · ")}
                            </span>
                          </div>
                        )}
                      <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                        {renderAnswerWithCitations(turn.content, (chunkIndex) =>
                          handleSelectCitation(turn.id, chunkIndex)
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Starter Questions Chips */}
            {suggestedQuestions.length > 0 && (
              <div className="mb-3">
                <span className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Suggested Questions
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {suggestedQuestions.map((q, idx) => (
                    <button
                      key={`${idx}-${q}`}
                      type="button"
                      disabled={asking}
                      onClick={() => void submitQuestion(q)}
                      className="rounded-full border border-indigo-200 bg-indigo-50/70 px-3 py-1 text-left text-xs font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-indigo-800/80 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/70"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Chat Input */}
            <form onSubmit={handleAsk} className="flex flex-col gap-2.5">
              {askError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
                  {askError}
                </div>
              )}

              <div className="flex gap-2">
                <input
                  id="question-input"
                  type="text"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="Ask a question or follow-up..."
                  required
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
                />
                <button
                  type="submit"
                  disabled={asking}
                  className="shrink-0 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {asking ? "Thinking..." : "Ask"}
                </button>
              </div>
            </form>

            {/* Source Chunks Inspection */}
            <div className="mt-5">
              <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Source Chunks ({activeAssistantTurn?.sources?.length ?? 0})
              </h3>

              {!activeAssistantTurn ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Retrieved source chunks and highlighted verbatim quotes will
                  appear here.
                </p>
              ) : !activeAssistantTurn.sources ||
                activeAssistantTurn.sources.length === 0 ? (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  No matching chunks returned.
                </p>
              ) : (
                <ul className="space-y-3">
                  {activeAssistantTurn.sources.map((source) => {
                    const isCited = activeCitedIndices.has(source.chunkIndex);
                    const isHighlighted =
                      highlightedChunk === source.chunkIndex;
                    const matchingQuotes = (
                      activeAssistantTurn.citations ?? []
                    )
                      .filter((c) => c.chunkIndex === source.chunkIndex)
                      .map((c) => c.exactQuote);

                    return (
                      <li
                        key={`${source.id}-${source.chunkIndex}`}
                        id={`source-chunk-${source.chunkIndex}`}
                        className={`rounded-lg border p-3.5 transition ${
                          isHighlighted
                            ? "border-indigo-400 bg-indigo-50/50 ring-2 ring-indigo-500/25 dark:border-indigo-500 dark:bg-indigo-950/40"
                            : "border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950/70"
                        }`}
                      >
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs font-semibold text-slate-800 dark:bg-slate-800 dark:text-slate-200">
                              [{source.chunkIndex}]
                            </span>
                            <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                              {source.title}
                            </span>
                            {isCited && (
                              <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                                Cited
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            RRF {source.score.toFixed(4)}
                            {typeof source.vectorScore === "number"
                              ? ` · ${(source.vectorScore * 100).toFixed(1)}% vec`
                              : ""}
                          </span>
                        </div>
                        <p className="whitespace-pre-wrap text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                          {isCited
                            ? highlightTextWithQuotes(
                                source.text,
                                matchingQuotes
                              )
                            : source.text}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
