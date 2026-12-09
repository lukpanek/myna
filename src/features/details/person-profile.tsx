import { Pencil, RefreshCw, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { DocEditorDialog, MarkdownView } from '@/features/agents/markdown-editor';
import { useLiveAgents } from '@/features/agents/live-store';
import { contactOf, useContacts } from '@/features/contacts/contacts';
import { refreshPerson, usePeopleJobs } from '@/features/people/jobs';
import { PromiseRow } from '@/features/people/promise-row';
import { getLocale, t } from '@/i18n';
import { useMatrixClient } from '@/matrix/context';
import { isOpen, usePersonProfile, writeProfile } from '@/matrix/people';
import { useRoomSummary } from '@/matrix/hooks';

/**
 * "What I remember": the person's profile and open promises in a DM's details. Generating runs in
 * the background (`refreshPerson`), so closing the panel does not lose it.
 */
export function PersonProfileSection({ roomId }: { roomId: string }) {
  const client = useMatrixClient();
  const summary = useRoomSummary(roomId);
  const contacts = useContacts((s) => s.contacts);
  const controlRoomId = useLiveAgents((s) => s.controlRoomId);
  const chatsConnected = useLiveAgents((s) => s.chatsConnected);
  const roomIds = contactOf(contacts, roomId)?.roomIds ?? [roomId];
  const busy = usePeopleJobs((s) => roomIds.some((id) => s.running.includes(id)));
  const profile = usePersonProfile(client, roomIds);
  const [editing, setEditing] = useState(false);
  const canGenerate = !!controlRoomId && chatsConnected;

  if (!profile && !canGenerate) return null;

  const name = summary?.name ?? '';
  const generate = () => void refreshPerson(client, roomId, name);

  const save = (markdown: string) => {
    writeProfile(client, roomIds, {
      markdown,
      until: profile?.until ?? 0,
      promises: profile?.promises ?? [],
    }).catch((err) => toast.error(t('details.personSaveFailed', { error: err instanceof Error ? err.message : String(err) })));
  };

  const updated = profile?.updatedAt
    ? new Date(profile.updatedAt).toLocaleDateString(getLocale(), { day: 'numeric', month: 'long' })
    : undefined;
  const open = (profile?.promises ?? []).filter(isOpen);
  const owner = { name, avatarMxc: summary?.avatarMxc, seed: summary?.dmUserId ?? roomId, roomIds, roomId };

  return (
    <section className="border-t px-4 py-3">
      <div className="mb-1 flex items-center gap-1">
        <h4 className="min-w-0 flex-1 text-sm font-semibold">{t('details.personTitle')}</h4>
        {profile && (
          <Button size="icon-xs" variant="ghost" onClick={() => setEditing(true)} aria-label={t('details.personEdit')}>
            <Pencil />
          </Button>
        )}
        {profile && canGenerate && (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={busy}
            onClick={generate}
            aria-label={t('details.personRefresh')}
            title={t('details.personRefresh')}
          >
            <RefreshCw className={busy ? 'animate-spin' : undefined} />
          </Button>
        )}
      </div>
      {profile ? (
        <>
          {profile.markdown.trim() && <MarkdownView markdown={profile.markdown} className="text-[13px] select-text" />}
          {open.length > 0 && (
            <>
              <h5 className="mt-3 mb-0.5 text-[13px] font-semibold">{t('people.profilePromises')}</h5>
              <ul className="-mx-2">
                {open.map((p) => (
                  <PromiseRow key={p.id} promise={p} owner={owner} showPerson={false} />
                ))}
              </ul>
            </>
          )}
          {updated && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              {busy ? t('details.personGenerating') : t('details.personUpdatedAt', { date: updated })}
            </p>
          )}
        </>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="text-[13px] text-muted-foreground">{t('details.personEmpty')}</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={generate}>
            <Sparkles className={busy ? 'animate-pulse' : undefined} />
            {busy ? t('details.personGenerating') : t('details.personGenerate')}
          </Button>
          {busy && <p className="text-xs text-muted-foreground">{t('details.personBackground')}</p>}
        </div>
      )}
      <DocEditorDialog
        open={editing}
        onOpenChange={setEditing}
        file={t('details.personTitle')}
        hint={t('details.personEditHint')}
        value={profile?.markdown ?? ''}
        onSave={save}
      />
    </section>
  );
}
