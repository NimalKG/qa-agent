import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

export const CHUNKS_COLLECTION = "chunks";

let cachedDb: Firestore | null = null;
let cachedAuth: Auth | null = null;

export class AuthError extends Error {
  readonly status = 401;
}

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getAdminApp(): App {
  if (getApps().length > 0) {
    return getApps()[0];
  }

  const projectId = getRequiredEnv("FIREBASE_PROJECT_ID");
  const clientEmail = getRequiredEnv("FIREBASE_CLIENT_EMAIL");
  const privateKey = getRequiredEnv("FIREBASE_PRIVATE_KEY").replace(
    /\\n/g,
    "\n"
  );

  return initializeApp({
    credential: cert({
      projectId,
      clientEmail,
      privateKey,
    }),
  });
}

export function getDb(): Firestore {
  if (cachedDb) {
    return cachedDb;
  }

  cachedDb = getFirestore(getAdminApp());
  return cachedDb;
}

export function getAdminAuth(): Auth {
  if (cachedAuth) {
    return cachedAuth;
  }

  cachedAuth = getAuth(getAdminApp());
  return cachedAuth;
}

export async function verifyUserFromRequest(req: Request): Promise<string> {
  const authHeader = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());

  if (!match || !match[1]) {
    throw new AuthError("Missing Authorization Bearer token.");
  }

  try {
    const decodedToken = await getAdminAuth().verifyIdToken(match[1]);
    return decodedToken.uid;
  } catch {
    throw new AuthError("Invalid or expired authentication token.");
  }
}
