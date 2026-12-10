/**
 * Firebase web-app configuration and lazy SDK initialisation (issue #33).
 *
 * The config comes from Vite environment variables (`VITE_FIREBASE_*`) so no
 * project identifiers are committed to the repo; a local `.env` file works
 * for development and GitHub Actions secrets supply them for the Pages
 * deploy. These values are public client identifiers, not secrets — the
 * Firebase project's security rests on Auth and Firestore rules, not on
 * hiding the config.
 *
 * When the variables are absent the app runs local-only, exactly as before
 * auth existed: no Firebase code is loaded and no sign-in screen appears.
 * Creating the Firebase project and supplying its config is a separate,
 * console-side step (see docs/firebase-auth.md); until then this module
 * reports the app as unconfigured.
 */
import type { Auth } from 'firebase/auth';
import type { FirebaseApp } from 'firebase/app';
import type { Firestore } from 'firebase/firestore';

export interface FirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

/** The configured Firebase web app, or null when the env vars are absent. */
export function getFirebaseConfig(): FirebaseConfig | null {
  const env = import.meta.env;
  const apiKey = env.VITE_FIREBASE_API_KEY as string | undefined;
  const authDomain = env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined;
  const projectId = env.VITE_FIREBASE_PROJECT_ID as string | undefined;
  const appId = env.VITE_FIREBASE_APP_ID as string | undefined;
  if (!apiKey || !authDomain || !projectId || !appId) return null;
  const storageBucket = env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined;
  const messagingSenderId = env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined;
  return {
    apiKey,
    authDomain,
    projectId,
    appId,
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
  };
}

export function isFirebaseConfigured(): boolean {
  return getFirebaseConfig() !== null;
}

let firestorePromise: Promise<Firestore> | null = null;

/**
 * The Firestore instance, loading the SDK on first use so local-only runs
 * never fetch it. Throws when Firebase is not configured. Firestore is
 * transport only (issue #34); the local IndexedDB collection stays the
 * source of truth.
 */
export function getFirestoreDb(): Promise<Firestore> {
  if (!firestorePromise) {
    firestorePromise = (async () => {
      const config = getFirebaseConfig();
      if (!config) throw new Error('Firestore is not configured for this install');
      const { initializeApp, getApps, getApp } = await import('firebase/app');
      if (!appPromise) {
        appPromise = Promise.resolve(getApps().length ? getApp() : initializeApp(config));
      }
      const app = await appPromise;
      const { getFirestore } = await import('firebase/firestore');
      return getFirestore(app);
    })();
  }
  return firestorePromise;
}

let appPromise: Promise<FirebaseApp> | null = null;
let authPromise: Promise<Auth> | null = null;

/**
 * The Firebase Auth instance, loading the SDK on first use so local-only
 * runs never fetch it. Throws when Firebase is not configured.
 */
export function getFirebaseAuth(): Promise<Auth> {
  if (!authPromise) {
    authPromise = (async () => {
      const config = getFirebaseConfig();
      if (!config) throw new Error('Firebase Auth is not configured for this install');
      const { initializeApp, getApps, getApp } = await import('firebase/app');
      if (!appPromise) {
        appPromise = Promise.resolve(getApps().length ? getApp() : initializeApp(config));
      }
      const app = await appPromise;
      const { getAuth } = await import('firebase/auth');
      return getAuth(app);
    })();
  }
  return authPromise;
}
