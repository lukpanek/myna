import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/i18n';
import type { Task } from './model';

type Mode = 'daily' | 'weekdays' | 'once' | 'cron';

interface Draft {
  title: string;
  prompt: string;
  mode: Mode;
  /** `HH:MM` for daily / weekdays. */
  time: string;
  /** `YYYY-MM-DDTHH:MM` (datetime-local) for one-offs. */
  at: string;
  cron: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const localInput = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** datetime-local value → RFC 3339 with this machine's offset (the service reads it as is). */
function rfc3339(local: string): string {
  const offset = -new Date(local).getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  return `${local}:00${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function draftOf(task: Task | undefined): Draft {
  const tomorrow = new Date(Date.now() + 86_400_000);
  tomorrow.setHours(9, 0, 0, 0);
  const draft: Draft = {
    title: task?.title ?? '',
    prompt: task?.prompt ?? '',
    mode: 'daily',
    time: '09:00',
    at: localInput(tomorrow),
    cron: task?.cron ?? '',
  };
  if (task?.at) {
    const at = new Date(task.at);
    return { ...draft, mode: 'once', at: Number.isNaN(at.getTime()) ? draft.at : localInput(at) };
  }
  if (!task?.cron) return draft;
  const simple = task.cron.trim().match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/);
  if (!simple) return { ...draft, mode: 'cron' };
  return { ...draft, mode: simple[3] === '*' ? 'daily' : 'weekdays', time: `${pad(Number(simple[2]))}:${pad(Number(simple[1]))}` };
}

/** What's wrong with the schedule, if anything. */
function scheduleError(draft: Draft): string | null {
  if (draft.mode === 'cron') return draft.cron.trim().split(/\s+/).length === 5 ? null : t('agents.taskCronInvalid');
  if (draft.mode === 'once') return new Date(draft.at).getTime() > Date.now() ? null : t('agents.taskPast');
  return /^\d{2}:\d{2}$/.test(draft.time) ? null : t('agents.taskTimeInvalid');
}

/** Create or edit a scheduled task: name, the instruction the agent gets, and when. */
export function TaskDialog({
  task,
  open,
  onOpenChange,
  onSave,
  onDelete,
}: {
  /** `undefined` = a new task. */
  task?: Task;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (task: Task) => void;
  onDelete?: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {/* Remount per opening so the form starts from the task as it is now. */}
        {open && <TaskForm task={task} onSave={onSave} onDelete={onDelete} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function TaskForm({
  task,
  onSave,
  onDelete,
  onClose,
}: {
  task?: Task;
  onSave: (task: Task) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(task));
  const [touched, setTouched] = useState(false);
  const patch = (next: Partial<Draft>) => setDraft((d) => ({ ...d, ...next }));
  const error = scheduleError(draft);
  const valid = !!draft.title.trim() && !error;

  const save = () => {
    setTouched(true);
    if (!valid) return;
    const [h, m] = draft.time.split(':').map(Number);
    const schedule =
      draft.mode === 'once'
        ? { at: rfc3339(draft.at), cron: undefined }
        : {
            at: undefined,
            cron: draft.mode === 'cron' ? draft.cron.trim().replace(/\s+/g, ' ') : `${m} ${h} * * ${draft.mode === 'weekdays' ? '1-5' : '*'}`,
          };
    onSave({
      id: task?.id ?? `task-${Date.now().toString(36)}`,
      schedule: task?.schedule ?? '',
      enabled: task?.enabled ?? true,
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      // Times in the form are this machine's; tell the service which zone that is.
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...schedule,
    });
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{task ? t('agents.taskEdit') : t('agents.newTaskTitle')}</DialogTitle>
        <DialogDescription>{t('agents.tasksHint')}</DialogDescription>
      </DialogHeader>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="task-title">{t('agents.taskName')}</Label>
          <Input
            id="task-title"
            autoFocus={!task}
            value={draft.title}
            placeholder={t('agents.taskNamePlaceholder')}
            aria-invalid={touched && !draft.title.trim()}
            onChange={(e) => patch({ title: e.target.value })}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="task-prompt">{t('agents.taskPrompt')}</Label>
          <Textarea
            id="task-prompt"
            value={draft.prompt}
            placeholder={t('agents.taskPromptPlaceholder')}
            className="max-h-64 min-h-24 text-[13px]"
            onChange={(e) => patch({ prompt: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
          <p className="text-xs text-muted-foreground">{t('agents.taskPromptHint')}</p>
        </div>
        <div className="grid gap-1.5">
          <Label>{t('agents.taskWhen')}</Label>
          <div className="flex gap-2">
            <Select value={draft.mode} onValueChange={(mode) => patch({ mode: mode as Mode })}>
              <SelectTrigger className="w-44 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="daily">{t('agents.taskDaily')}</SelectItem>
                <SelectItem value="weekdays">{t('agents.taskWeekdays')}</SelectItem>
                <SelectItem value="once">{t('agents.taskOnce')}</SelectItem>
                <SelectItem value="cron">{t('agents.taskCron')}</SelectItem>
              </SelectContent>
            </Select>
            {(draft.mode === 'daily' || draft.mode === 'weekdays') && (
              <Input type="time" className="w-28" value={draft.time} aria-invalid={touched && !!error} onChange={(e) => patch({ time: e.target.value })} />
            )}
            {draft.mode === 'once' && (
              <Input type="datetime-local" className="min-w-0 flex-1" value={draft.at} aria-invalid={touched && !!error} onChange={(e) => patch({ at: e.target.value })} />
            )}
            {draft.mode === 'cron' && (
              <Input
                className="min-w-0 flex-1 font-mono text-[13px]"
                value={draft.cron}
                placeholder="0 8 * * 1"
                aria-invalid={touched && !!error}
                onChange={(e) => patch({ cron: e.target.value })}
              />
            )}
          </div>
          {touched && error ? (
            <p className="text-xs text-destructive">{error}</p>
          ) : (
            draft.mode === 'cron' && <p className="text-xs text-muted-foreground">{t('agents.taskCronHint')}</p>
          )}
        </div>
        <DialogFooter className="items-center sm:justify-between">
          {onDelete ? (
            <Button
              type="button"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => {
                onDelete();
                onClose();
              }}
            >
              <Trash2 />
              {t('agents.removeTask')}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {t('agents.cancel')}
            </Button>
            <Button type="submit">{t('agents.save')}</Button>
          </div>
        </DialogFooter>
      </form>
    </>
  );
}
