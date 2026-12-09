import { LoaderCircle, Pencil, Shuffle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { AvatarImage } from './agent-avatar';
import type { Source } from './agents-page';
import { AvatarEditorDialog } from './avatar-editor';
import { newAvatar } from './demo-store';
import { randomSeed } from './dicebear';
import { useAgentsLayout } from './layout-store';
import { type AgentTemplate, TEMPLATES } from './model';

export function NewAgentDialog({
  source,
  open,
  onOpenChange,
}: {
  source: Source;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const select = useAgentsLayout((s) => s.select);
  const [template, setTemplate] = useState<AgentTemplate>(TEMPLATES[0]);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [avatar, setAvatar] = useState(newAvatar);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const pick = (tpl: AgentTemplate) => {
    setTemplate(tpl);
    setName(tpl.key === 'blank' ? '' : t(tpl.name));
    setRole(tpl.key === 'blank' ? '' : t(tpl.role));
  };

  useEffect(() => {
    if (!open) return;
    pick(TEMPLATES[0]);
    setAvatar(newAvatar());
  }, [open]);

  const create = async () => {
    const finalName = name.trim();
    if (!finalName) return;
    setBusy(true);
    try {
      const roomId = await source.createAgent({
        name: finalName,
        avatar,
        role: role.trim(),
        soul: template.soul ? t(template.soul) : '',
        tools: template.tools,
      });
      select(roomId, { panel: true });
      toast.success(t('agents.created', { name: finalName }));
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('agents.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('agents.newAgentTitle')}</DialogTitle>
          <DialogDescription>{t('agents.newAgentDescription')}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2">
          {TEMPLATES.map((tpl) => (
            <button
              key={tpl.key}
              type="button"
              onClick={() => pick(tpl)}
              className={cn(
                'rounded-lg border px-3 py-2.5 text-left transition-colors hover:bg-muted/60',
                template.key === tpl.key && 'border-primary bg-primary/5 ring-1 ring-primary',
              )}
            >
              <span className="block text-sm font-medium">{t(tpl.name)}</span>
              <span className="block text-xs text-muted-foreground">{t(tpl.role)}</span>
            </button>
          ))}
        </div>
        <form
          id="new-agent"
          className="flex items-start gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div className="flex shrink-0 flex-col items-center gap-1.5">
            <button
              type="button"
              aria-label={t('agents.avatarEdit')}
              onClick={() => setAvatarOpen(true)}
              className="group relative flex size-[84px] items-center justify-center rounded-2xl outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <AvatarImage config={avatar} size={72} />
              <span className="absolute right-1 bottom-1 flex size-5 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm group-hover:text-foreground">
                <Pencil className="size-3" />
              </span>
            </button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setAvatar((a) => ({ seed: randomSeed(), animated: a.animated }))}
            >
              <Shuffle />
              {t('agents.avatarShuffle')}
            </Button>
          </div>
          <div className="grid min-w-0 flex-1 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="agent-name">{t('agents.fieldName')}</Label>
              <Input id="agent-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="agent-role">{t('agents.fieldRole')}</Label>
              <Input id="agent-role" value={role} onChange={(e) => setRole(e.target.value)} />
            </div>
          </div>
        </form>
        <AvatarEditorDialog open={avatarOpen} onOpenChange={setAvatarOpen} value={avatar} onChange={setAvatar} />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button type="submit" form="new-agent" disabled={busy || !name.trim()}>
            {busy && <LoaderCircle className="animate-spin" />}
            {t('agents.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
