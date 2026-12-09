import { Shuffle } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { AvatarImage } from './agent-avatar';
import { type AvatarConfig, BODY_COLORS, EYES, SHAPES, SPACINGS, randomSeed } from './dicebear';

/** Live avatar editor: every pick is applied right away through `onChange`. */
export function AvatarEditorDialog({
  open,
  onOpenChange,
  value,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: AvatarConfig;
  onChange: (value: AvatarConfig) => void;
}) {
  const set = (patch: Partial<AvatarConfig>) => onChange({ ...value, ...patch });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('agents.avatarEdit')}</DialogTitle>
          <DialogDescription>{t('agents.avatarDescription')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 sm:grid-cols-[140px_1fr]">
          <div className="flex flex-col items-center gap-3">
            <div className="flex size-[120px] items-center justify-center rounded-2xl bg-muted/50">
              <AvatarImage config={value} size={112} />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onChange({ seed: randomSeed(), animated: value.animated })}
            >
              <Shuffle />
              {t('agents.avatarShuffle')}
            </Button>
          </div>

          <div className="grid max-h-[60vh] gap-4 overflow-y-auto pr-1">
            <Group label={t('agents.avatarShape')}>
              {SHAPES.map((shape, i) => (
                <Choice
                  key={shape}
                  label={`${t('agents.avatarShape')} ${i + 1}`}
                  selected={value.shape === shape}
                  onClick={() => set({ shape })}
                >
                  <AvatarImage config={{ ...value, shape }} size={34} animated={false} />
                </Choice>
              ))}
            </Group>
            <Group label={t('agents.avatarEyes')}>
              {EYES.map((eyes, i) => (
                <Choice
                  key={eyes}
                  label={`${t('agents.avatarEyes')} ${i + 1}`}
                  selected={value.eyes === eyes}
                  onClick={() => set({ eyes })}
                >
                  <AvatarImage config={{ ...value, eyes }} size={34} animated={false} />
                </Choice>
              ))}
            </Group>
            <Group label={t('agents.avatarSpacing')}>
              {SPACINGS.map((spacing, i) => (
                <Choice
                  key={spacing}
                  label={`${t('agents.avatarSpacing')} ${i + 1}`}
                  selected={value.spacing === spacing}
                  onClick={() => set({ spacing })}
                >
                  <AvatarImage config={{ ...value, spacing }} size={34} animated={false} />
                </Choice>
              ))}
            </Group>
            <Group label={t('agents.avatarColor')}>
              {BODY_COLORS.map((body) => (
                <Swatch key={body} label={body} css={body} selected={value.body === body} onClick={() => set({ body })} />
              ))}
            </Group>
            <label className="flex items-center gap-3 rounded-lg border px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{t('agents.avatarAnimated')}</span>
                <span className="block text-xs text-muted-foreground">{t('agents.avatarAnimatedHint')}</span>
              </span>
              <Switch checked={value.animated ?? true} onCheckedChange={(animated) => set({ animated })} />
            </label>
          </div>
        </div>

        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t('agents.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

function Choice({
  label,
  selected,
  onClick,
  round,
  children,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
  round?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'flex size-10 items-center justify-center border transition-colors hover:bg-muted',
        round ? 'rounded-full' : 'rounded-lg',
        selected ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'border-border',
      )}
    >
      {children}
    </button>
  );
}

function Swatch({
  label,
  css,
  selected,
  onClick,
}: {
  label: string;
  css: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'flex size-10 items-center justify-center rounded-full border border-black/10 transition-transform hover:scale-105 dark:border-white/15',
        selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
      )}
      style={{ background: css }}
    />
  );
}
