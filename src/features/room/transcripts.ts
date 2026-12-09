import { useCallback, useEffect, useState } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { getLocale, type Locale, t } from '@/i18n';
import { transcribeAudio } from '@/lib/native';
import { type EncryptedFile, loadMediaBlobUrl } from '@/matrix/media';
import { useSettings } from '@/store/settings';

/** Voice message transcripts, keyed by language and media URL. Kept across restarts. */

const MAX_TRANSCRIPTS = 500;

const APP_LANGUAGE: Record<Locale, string> = { cs: 'cs-CZ', sk: 'sk-SK', en: 'en-US' };

/** Languages offered in settings; all covered by the macOS dictation model. */
export const TRANSCRIPTION_LANGUAGES = [
  'cs-CZ',
  'sk-SK',
  'en-US',
  'en-GB',
  'de-DE',
  'pl-PL',
  'uk-UA',
  'ru-RU',
  'hu-HU',
  'fr-FR',
  'es-ES',
  'it-IT',
];

export function appTranscriptionLanguage(): string {
  return APP_LANGUAGE[getLocale()];
}

interface TranscriptsState {
  texts: Record<string, string>;
  put: (key: string, text: string) => void;
}

const useTranscripts = create<TranscriptsState>()(
  persist(
    (set) => ({
      texts: {},
      put: (key, text) =>
        set((s) => {
          // Insertion order doubles as age: drop the oldest beyond the cap.
          const texts = { ...s.texts };
          delete texts[key];
          texts[key] = text;
          const keys = Object.keys(texts);
          for (const old of keys.slice(0, Math.max(0, keys.length - MAX_TRANSCRIPTS))) delete texts[old];
          return { texts };
        }),
    }),
    { name: 'myna.transcripts', partialize: (s) => ({ texts: s.texts }) },
  ),
);

// Shared across rows, so a message shown twice (thread, pop-out) is transcribed once.
const inflight = new Map<string, Promise<string>>();

function errorText(err: unknown): string {
  const code = String(err);
  if (code === 'unsupported-os') return t('room.transcriptUnsupportedOs');
  if (code === 'unsupported-locale') return t('room.transcriptUnsupportedLanguage');
  return t('room.transcriptFailed');
}

async function transcribe(mxc: string, file: EncryptedFile | undefined, mimetype: string | undefined, language: string) {
  const blobUrl = await loadMediaBlobUrl(mxc, file, mimetype);
  const bytes = await (await fetch(blobUrl)).arrayBuffer();
  return transcribeAudio(bytes, mimetype, language);
}

export interface TranscriptSource {
  url?: string;
  file?: EncryptedFile;
  mimetype?: string;
}

/** Transcript of one voice message: cached text, or `run` to create it. */
export function useTranscript({ url, file, mimetype }: TranscriptSource) {
  const setting = useSettings((s) => s.transcriptionLanguage);
  const auto = useSettings((s) => s.autoTranscribe);
  const language = setting === 'auto' ? appTranscriptionLanguage() : setting;
  const mxc = file?.url ?? url;
  const key = mxc ? `${language}|${mxc}` : null;
  const text = useTranscripts((s) => (key ? s.texts[key] : undefined));
  const [state, setState] = useState<{ key: string; loading: boolean; error?: string } | null>(null);
  const current = state?.key === key ? state : null;

  const run = useCallback(() => {
    if (!key || !mxc) return;
    let promise = inflight.get(key);
    if (!promise) {
      promise = transcribe(mxc, file, mimetype, language);
      inflight.set(key, promise);
      void promise.finally(() => inflight.delete(key)).catch(() => undefined);
    }
    setState({ key, loading: true });
    promise.then(
      (result) => {
        useTranscripts.getState().put(key, result);
        setState((s) => (s?.key === key ? null : s));
      },
      (err) => {
        console.warn('Přepis hlasovky selhal', err);
        setState((s) => (s?.key === key ? { key, loading: false, error: errorText(err) } : s));
      },
    );
  }, [key, mxc, file, mimetype, language]);

  useEffect(() => {
    if (auto && key && text === undefined && !current) run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, key]);

  return { text, loading: current?.loading ?? false, error: current?.error, run };
}

/** On-device transcript of a clip about to be sent (agents get it inside the event); null when unavailable. */
export async function transcribeClip(blob: Blob, mimetype: string): Promise<{ text: string; language: string } | null> {
  const setting = useSettings.getState().transcriptionLanguage;
  const language = setting === 'auto' ? appTranscriptionLanguage() : setting;
  try {
    const text = (await transcribeAudio(await blob.arrayBuffer(), mimetype, language)).trim();
    return text ? { text, language } : null;
  } catch (err) {
    console.warn('Přepis hlasovky před odesláním selhal', err);
    return null;
  }
}

/** Stores a transcript made before sending, so the message shows it without transcribing again. */
export function rememberTranscript(mxc: string, language: string, text: string) {
  useTranscripts.getState().put(`${language}|${mxc}`, text);
}
