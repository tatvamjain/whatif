import type { VoiceAuthControls } from './voiceAuth';

export function VoiceAccount({ auth }: { auth: VoiceAuthControls }) {
  if (!auth.configured) {
    return <p className="lab-voice-account" role="status">Google sign-in is not configured for this deployment.</p>;
  }
  if (auth.loading) return <p className="lab-voice-account" role="status">Checking Google sign-in…</p>;

  return (
    <div className="lab-voice-account">
      {auth.user ? (
        <>
          <span>Signed in{auth.user.displayName ? ` as ${auth.user.displayName}` : ''}.</span>
          <button type="button" onClick={() => void auth.signOut()}>Sign out</button>
        </>
      ) : <button type="button" onClick={() => void auth.signIn()}>Sign in with Google for Gemini Live</button>}
      {auth.error && <small role="alert">{auth.error}</small>}
    </div>
  );
}
