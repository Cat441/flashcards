/**
 * Auth provider abstraction (issue #33, FIREBASE_SYNC_DESIGN.md §12).
 *
 * The session manager talks to this interface, never to the Firebase SDK
 * directly, so per-account lifecycle logic is testable with a fake provider
 * and the SDK itself is only loaded when Firebase is configured (see
 * src/firebase.ts). Only Firebase Auth is implemented; Firestore transport
 * is issue #34 and must not be added here.
 */
import type { Auth, User } from 'firebase/auth';
import { getFirebaseAuth, isFirebaseConfigured } from '../firebase';

export interface AuthUser {
  uid: string;
  email: string | null;
}

export interface AuthProvider {
  readonly configured: boolean;
  /** Resolves with the signed-in user, if any, once the persisted session is restored. */
  ready(): Promise<AuthUser | null>;
  onAuthStateChanged(cb: (user: AuthUser | null) => void): () => void;
  signInWithEmail(email: string, password: string): Promise<AuthUser>;
  signUpWithEmail(email: string, password: string): Promise<AuthUser>;
  /**
   * Starts the Google redirect flow. The page navigates away; the signed-in
   * user arrives via onAuthStateChanged after the redirect returns.
   * Redirect (not popup) is used because popups are unreliable in an
   * installed iOS PWA.
   */
  signInWithGoogle(): Promise<void>;
  signOut(): Promise<void>;
  /**
   * Permanently deletes the signed-in Auth user (issue #35). Firebase
   * requires a recent sign-in for this; an old session rejects with
   * auth/requires-recent-login and the caller must ask the user to sign
   * in again first. Deleting the user also signs them out.
   */
  deleteUser(): Promise<void>;
  /** An error from a completed Google redirect, if the load followed one. */
  checkRedirectError(): Promise<string | null>;
}

export function toAuthUser(user: User): AuthUser {
  return { uid: user.uid, email: user.email };
}

/** Firebase error codes mapped to plain-language messages. */
export function friendlyAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  switch (code) {
    case 'auth/invalid-credential':
      return 'Wrong email or password.';
    case 'auth/user-not-found':
      return 'No account exists for that email.';
    case 'auth/wrong-password':
      return 'Wrong password.';
    case 'auth/email-already-in-use':
      return 'An account already exists for that email. Sign in instead.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters.';
    case 'auth/invalid-email':
      return 'That email address does not look valid.';
    case 'auth/network-request-failed':
      return 'Network error. Check your connection and try again.';
    case 'auth/popup-closed-by-user':
      return 'The Google sign-in window was closed before finishing.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists for that email with a different sign-in method.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled for the app yet.';
    case 'auth/requires-recent-login':
      return 'For security, sign in again, then delete your account.';
    default:
      return (err as Error)?.message ?? 'Sign-in failed.';
  }
}

export class FirebaseAuthProvider implements AuthProvider {
  readonly configured = isFirebaseConfigured();

  private auth: Auth | null = null;
  private redirectChecked = false;

  private async getAuth(): Promise<Auth> {
    if (!this.auth) this.auth = await getFirebaseAuth();
    return this.auth;
  }

  async ready(): Promise<AuthUser | null> {
    const auth = await this.getAuth();
    if (auth.currentUser) return toAuthUser(auth.currentUser);
    const { onAuthStateChanged } = await import('firebase/auth');
    return new Promise((resolve) => {
      const off = onAuthStateChanged(auth, (user) => {
        off();
        resolve(user ? toAuthUser(user) : null);
      });
    });
  }

  onAuthStateChanged(cb: (user: AuthUser | null) => void): () => void {
    let off: (() => void) | undefined;
    void this.getAuth().then(async (auth) => {
      const { onAuthStateChanged } = await import('firebase/auth');
      off = onAuthStateChanged(auth, (user) => cb(user ? toAuthUser(user) : null));
    });
    return () => off?.();
  }

  async signInWithEmail(email: string, password: string): Promise<AuthUser> {
    const auth = await this.getAuth();
    const { signInWithEmailAndPassword } = await import('firebase/auth');
    const cred = await signInWithEmailAndPassword(auth, email, password);
    return toAuthUser(cred.user);
  }

  async signUpWithEmail(email: string, password: string): Promise<AuthUser> {
    const auth = await this.getAuth();
    const { createUserWithEmailAndPassword } = await import('firebase/auth');
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    return toAuthUser(cred.user);
  }

  async signInWithGoogle(): Promise<void> {
    const auth = await this.getAuth();
    const { GoogleAuthProvider, signInWithRedirect } = await import('firebase/auth');
    await signInWithRedirect(auth, new GoogleAuthProvider());
  }

  async signOut(): Promise<void> {
    const auth = await this.getAuth();
    const { signOut } = await import('firebase/auth');
    await signOut(auth);
  }

  async deleteUser(): Promise<void> {
    const auth = await this.getAuth();
    const { deleteUser } = await import('firebase/auth');
    const user = auth.currentUser;
    if (!user) throw new Error('No account is signed in');
    await deleteUser(user);
  }

  async checkRedirectError(): Promise<string | null> {
    if (this.redirectChecked) return null;
    this.redirectChecked = true;
    try {
      const auth = await this.getAuth();
      const { getRedirectResult } = await import('firebase/auth');
      await getRedirectResult(auth);
      return null;
    } catch (err) {
      return friendlyAuthError(err);
    }
  }
}

/** The Firebase provider when configured, otherwise null (local-only mode). */
export function createAuthProvider(): AuthProvider | null {
  return isFirebaseConfigured() ? new FirebaseAuthProvider() : null;
}
