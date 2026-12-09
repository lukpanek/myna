import { Captions, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '@/i18n';
import { type TranscriptSource, useTranscript } from './transcripts';

/** Classes for the AudioPlayer sitting on top of the transcript tray (as a nested card). */
export const VOICE_PLAYER_CLASS = '-mx-px -mt-px w-auto max-w-none rounded-xl bg-card px-3 py-2.5';

/**
 * Voice message frame (like the bridge blocks in settings): the player is a card
 * on top, the transcript tray below holds the button and, once done, the text.
 */
export function VoiceMessageFrame({ children, ...source }: TranscriptSource & { children: ReactNode }) {
  return (
    <div className="w-[440px] max-w-full rounded-xl border bg-muted/60 dark:bg-black/20">
      {children}
      <TranscriptTray {...source} />
    </div>
  );
}

function TranscriptTray(source: TranscriptSource) {
  const { text, loading, error, run } = useTranscript(source);

  if (text !== undefined) {
    return (
      <div className="flex gap-2 px-3 py-2.5">
        <Captions className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="min-w-0 text-[13px] leading-relaxed whitespace-pre-wrap select-text">
          {text || <span className="text-muted-foreground italic">{t('room.transcriptEmpty')}</span>}
        </p>
      </div>
    );
  }
  if (loading) {
    return (
      <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t('room.transcribing')}
      </div>
    );
  }
  // The whole tray is the click target; it reads as a quiet action, not a button.
  return (
    <button
      type="button"
      onClick={run}
      className="flex w-full items-center gap-2 rounded-b-xl px-3 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <Captions className="size-4 shrink-0" />
      {error ? (
        <span className="min-w-0">
          <span className="text-destructive">{error}</span> {t('common.retry')}
        </span>
      ) : (
        t('room.transcribe')
      )}
    </button>
  );
}
