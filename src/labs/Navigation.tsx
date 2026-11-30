import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { currentLab, labPaths, spokenDestination, type Destination } from './routes';
import type { LabControls, LabLinkProps, LabVoiceHandler } from './contract';
import { useVoiceAuth } from './voiceAuth';

type Navigation = LabControls & {
  destination: Destination;
  navigate: (destination: Destination) => void;
  voiceMessage: string;
  labVoice: () => LabVoiceHandler | null;
};

const NavigationContext = createContext<Navigation | null>(null);
const labNames: Record<Destination, string> = {
  lobby: 'the lab lobby', circuit: 'Circuit Bench', chemistry: 'Chemistry Lab', physics: 'Physics Lab', junior: 'Kids Lab',
};

export function LabNavigation({ children }: { children: ReactNode }) {
  const [destination, setDestination] = useState(() => currentLab(location.pathname, location.hash));
  const [voiceMessage, setVoiceMessage] = useState('');
  const activeVoice = useRef<{ destination: Destination; handler: LabVoiceHandler } | null>(null);
  const voiceAuth = useVoiceAuth();

  const navigate = useCallback((next: Destination) => {
    const path = labPaths[next];
    if (location.pathname !== path || location.hash) history.pushState(null, '', path);
    setDestination(next);
    setVoiceMessage('');
  }, []);

  useEffect(() => {
    const sync = () => {
      setDestination(currentLab(location.pathname, location.hash));
      setVoiceMessage('');
    };
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  const routeCommand = useCallback((text: string) => {
    const next = spokenDestination(text);
    if (!next) return false;
    const alreadyThere = next === currentLab(location.pathname, location.hash);
    navigate(next);
    setVoiceMessage(alreadyThere ? `Already at ${labNames[next]}.` : `Opened ${labNames[next]}.`);
    return true;
  }, [navigate]);

  const registerLabVoice = useCallback((handler: LabVoiceHandler) => {
    const entry = { destination: currentLab(location.pathname, location.hash), handler };
    activeVoice.current = entry;
    return () => {
      if (activeVoice.current === entry) activeVoice.current = null;
    };
  }, []);
  const labVoice = useCallback(() => {
    const entry = activeVoice.current;
    return entry?.destination === currentLab(location.pathname, location.hash) ? entry.handler : null;
  }, []);

  return (
    <NavigationContext.Provider value={{ destination, navigate, routeCommand, registerLabVoice, voiceAuth, labVoice, voiceMessage }}>
      {children}
    </NavigationContext.Provider>
  );
}

export function useLabNavigation() {
  const navigation = useContext(NavigationContext);
  if (!navigation) throw new Error('Lab navigation is unavailable.');
  return navigation;
}

export function LabLink({ to, children, ...props }: LabLinkProps) {
  const { navigate } = useLabNavigation();
  return (
    <a {...props} href={labPaths[to]} onClick={(event) => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || props.target || props.download) return;
      event.preventDefault();
      navigate(to);
    }}>{children}</a>
  );
}
