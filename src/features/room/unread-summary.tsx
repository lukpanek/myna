import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { Loader2, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { t } from '@/i18n';
import { summariesSupported, summarizeMessages } from '@/lib/native';
import { isOwnGhost } from '@/matrix/bridge';
import { describeEvent, isMessageEvent } from '@/matrix/event-text';
import { useRooms } from '@/matrix/rooms-store';

/** Fewer unread messages than this are quicker to read than to summarize. */
export const SUMMARY_MIN_MESSAGES = 5;
/** The on-device model has a ~4k token context; Czech text takes roughly 2.5 chars per token. */
const MAX_CHARS = 6000;
const MAX_MESSAGE_CHARS = 400;

/** Stands in for the reader's own messages, so the model talks to them as "you". */
const READER = 'Me';

export function useSummariesSupported(): boolean {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    let alive = true;
    void summariesSupported().then((value) => alive && setSupported(value));
    return () => {
      alive = false;
    };
  }, []);
  return supported;
}

/** Messages from others after the read marker; everything loaded when the marker is older than the window. */
export function unreadMessages(events: MatrixEvent[], afterId: string | null, me: string): MatrixEvent[] {
  const start = afterId ? events.findIndex((e) => e.getId() === afterId) + 1 : 0;
  return events.slice(start).filter((e) => e.getSender() !== me && isMessageEvent(e) && !e.isDecryptionFailure());
}

/** Newest messages that fit the model's context, oldest first. */
function transcript(room: Room, events: MatrixEvent[]): { text: string; count: number } {
  const me = room.client.getSafeUserId();
  const receiver = useRooms.getState().rooms[room.roomId]?.bridge?.receiver;
  const lines: string[] = [];
  let length = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const body = describeEvent(e).replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
    if (!body) continue;
    const sender = e.getSender() ?? '';
    // Sent from the user's phone through the bridge: still the reader.
    const name =
      sender === me || isOwnGhost(sender, receiver) ? READER : room.getMember(sender)?.name || e.sender?.name || sender;
    const line = `${name}: ${body}`;
    if (length + line.length > MAX_CHARS) break;
    lines.push(line);
    length += line.length + 1;
  }
  return { text: lines.reverse().join('\n'), count: lines.length };
}

/**
 * Always English: the on-device model mangles Czech and Slovak (genders, cases, made-up words),
 * while its English summaries of Czech chats stay accurate.
 */
function instructions(room: Room): string {
  return [
    `You summarize the unread messages of the chat "${room.name}" for the reader, who has not read them yet.`,
    `Lines starting with "${READER}:" were written by the reader; call the reader "you".`,
    'The messages may be in any language; always reply in English.',
    'Write 2 to 5 short bullet points starting with "• ": what happened, decisions, plans with dates or times,',
    'and anything that asks the reader something.',
    'Use the names of the people. No introduction, no closing remarks, nothing that is not in the messages.',
  ].join(' ');
}

function errorText(err: unknown): string {
  const code = String(err);
  if (code === 'unavailable') return t('room.summaryUnavailable');
  if (code === 'unsupported-locale') return t('room.summaryUnsupportedLocale');
  return t('room.summaryFailed', { error: code.replace(/^failed:\s*/, '') });
}

type State = { kind: 'loading' } | { kind: 'done'; text: string } | { kind: 'error'; message: string };

/** Overlay above the timeline with an on-device summary of `events`. */
export function UnreadSummaryCard({ room, events, onClose }: { room: Room; events: MatrixEvent[]; onClose: () => void }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [{ text, count }] = useState(() => transcript(room, events));

  const run = useCallback(() => {
    if (!text) {
      setState({ kind: 'error', message: t('room.summaryEmpty') });
      return () => {};
    }
    let alive = true;
    setState({ kind: 'loading' });
    summarizeMessages(instructions(room), text)
      .then((summary) => alive && setState({ kind: 'done', text: summary }))
      .catch((err) => alive && setState({ kind: 'error', message: errorText(err) }));
    return () => {
      alive = false;
    };
  }, [room, text]);

  useEffect(run, [run]);

  return (
    <div className="absolute inset-x-0 top-2 z-30 flex justify-center px-4">
      <div className="flex max-h-[45vh] w-full max-w-xl flex-col gap-2 rounded-lg border bg-background p-3 text-sm shadow-md">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-primary" />
          <span className="flex-1 font-semibold">{t('room.summaryTitle')}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
        {state.kind === 'loading' && (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {t('room.summarizing')}
          </div>
        )}
        {state.kind === 'done' && <div className="overflow-y-auto whitespace-pre-line">{state.text}</div>}
        {state.kind === 'error' && (
          <div className="flex items-start gap-2 text-muted-foreground">
            <span className="flex-1">{state.message}</span>
            {text && (
              <Button size="sm" variant="outline" onClick={run}>
                {t('room.summaryRetry')}
              </Button>
            )}
          </div>
        )}
        {state.kind === 'done' && (
          <div className="text-xs text-muted-foreground">
            {count < events.length && `${t('room.summaryPartial', { count })} · `}
            {t('room.summaryOnDevice')}
          </div>
        )}
      </div>
    </div>
  );
}
