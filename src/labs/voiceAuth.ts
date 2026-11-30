import { getApps, initializeApp } from 'firebase/app';
import type { FirebaseOptions } from 'firebase/app';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import type { User } from 'firebase/auth';
import { useCallback, useEffect, useState } from 'react';

export type VoiceUser = { uid: string; displayName: string | null; email: string | null };
export type VoiceAuthControls = {
  configured: boolean;
  loading: boolean;
  user: VoiceUser | null;
  error: string;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  getIdToken: () => Promise<string | undefined>;
};

const config: FirebaseOptions = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};
const configured = Object.values(config).every((value) => typeof value === 'string' && value.length > 0);

function firebaseAuth() {
  if (!configured) throw new Error('Google sign-in is not configured for this deployment.');
  const app = getApps().find(({ name }) => name === 'whatif-voice') ?? initializeApp(config, 'whatif-voice');
  return getAuth(app);
}

function userDetails(user: User | null): VoiceUser | null {
  return user ? { uid: user.uid, displayName: user.displayName, email: user.email } : null;
}

export function useVoiceAuth(): VoiceAuthControls {
  const [user, setUser] = useState<VoiceUser | null>(null);
  const [loading, setLoading] = useState(configured);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!configured) return;
    try {
      return onAuthStateChanged(firebaseAuth(), (current) => {
        setUser(userDetails(current));
        setLoading(false);
        setError('');
      }, () => {
        setUser(null);
        setLoading(false);
        setError('Could not check Google sign-in. Reload the page and try again.');
      });
    } catch {
      setLoading(false);
      setError('Google sign-in could not be initialized. Check the Firebase web app settings.');
    }
  }, []);

  const signIn = useCallback(async () => {
    setError('');
    try {
      await signInWithPopup(firebaseAuth(), new GoogleAuthProvider());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Google sign-in failed.');
    }
  }, []);

  const signOutUser = useCallback(async () => {
    setError('');
    try {
      await signOut(firebaseAuth());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not sign out.');
    }
  }, []);

  const getIdToken = useCallback(async () => {
    const current = firebaseAuth().currentUser;
    return current ? current.getIdToken() : undefined;
  }, []);

  return { configured, loading, user, error, signIn, signOut: signOutUser, getIdToken };
}
