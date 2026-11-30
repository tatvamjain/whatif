import type { ComponentProps, ComponentType } from 'react';
import type { Destination } from './routes';
import type { VoiceAuthControls } from './voiceAuth';

export type LabId = Exclude<Destination, 'lobby'>;
export type LabOperation = { action: string; target?: string; value?: number };
export type LabVoiceHandler = {
  command: (text: string) => string | undefined;
  inspect: () => Record<string, unknown>;
  apply: (operation: LabOperation) => string | undefined;
};
export type LabLinkProps = Omit<ComponentProps<'a'>, 'href' | 'onClick'> & { to: Destination };
export type LabControls = {
  routeCommand: (text: string) => boolean;
  registerLabVoice: (handler: LabVoiceHandler) => () => void;
  voiceAuth: VoiceAuthControls;
};
export type LabPageProps = {
  navigation: LabControls;
  Link: ComponentType<LabLinkProps>;
};
export type LabModule = { default: ComponentType<LabPageProps> };
export type LabLoaders = Record<LabId, () => Promise<LabModule>>;
