import {
  Bold,
  Columns2,
  Eye,
  FileText,
  Heading2,
  Italic,
  Link,
  List,
  ListChecks,
  Pencil,
  Quote,
  SquarePen,
} from 'lucide-react';
import { marked } from 'marked';
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { HtmlBody, sanitize } from '@/features/room/html-body';
import { t } from '@/i18n';
import { reducedMotion } from '@/lib/motion';
import { modKey } from '@/lib/platform';
import { cn } from '@/lib/utils';
import { AGENT_DOC_MAX_BYTES } from '@/matrix/agents';

/** Task list boxes as characters: the message sanitizer drops `<input>`. */
const checkboxes = (md: string) =>
  md.replace(/^(\s*[-*+] )\[([ xX])\] /gm, (_, bullet: string, mark: string) => `${bullet}${mark === ' ' ? '☐' : '☑'} `);

/** Markdown rendered through the message sanitizer (only mxc images, safe links). */
export function MarkdownView({ markdown, className }: { markdown: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(markdown), [markdown]);
  return <HtmlBody html={html} className={cn('agent-md', className)} />;
}

/** How long one word takes to rise in and sharpen. */
const WORD_MS = 520;
/** Words of one chunk start this far apart, at most `MAX_STAGGER_MS` in total. */
const STAGGER_MS = 18;
const MAX_STAGGER_MS = 320;

/** A piece of text that arrived in one edit: text offsets in the rendered body, and when. */
interface Chunk {
  from: number;
  to: number;
  start: number;
}

const renderMarkdown = (markdown: string) =>
  marked.parse(checkboxes(markdown), { async: false, gfm: true, breaks: true }) as string;

/**
 * An agent reply that is being written: each new piece rises in word by word and sharpens from a
 * blur. Replies that were not streaming when they appeared render at once; once the reply is
 * finished and the last words are in, it switches to the normal view.
 */
export function StreamingMarkdown({ markdown, streaming, className }: { markdown: string; streaming: boolean; className?: string }) {
  const [animating, setAnimating] = useState(() => streaming && !reducedMotion());
  useEffect(() => {
    if (streaming || !animating) return;
    const id = setTimeout(() => setAnimating(false), WORD_MS + MAX_STAGGER_MS + 100);
    return () => clearTimeout(id);
  }, [streaming, animating]);
  if (!animating) return <MarkdownView markdown={markdown} className={className} />;
  return <StreamingBody markdown={markdown} className={className} />;
}

/** Owns its DOM (the sanitized markdown), so new words can be wrapped for the animation. */
function StreamingBody({ markdown, className }: { markdown: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const chunks = useRef<Chunk[]>([]);
  const length = useRef(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.replaceChildren(sanitize(renderMarkdown(markdown)));
    const now = performance.now();
    const total = el.textContent?.length ?? 0;
    const live = chunks.current.filter((c) => now - c.start < WORD_MS + MAX_STAGGER_MS);
    if (total > length.current) live.push({ from: length.current, to: total, start: now });
    chunks.current = live;
    length.current = total;
    animateWords(el, live, now);
  }, [markdown]);

  return <div ref={ref} className={cn('mx-body agent-md', className)} />;
}

/** Wraps the words of chunks still animating in spans; ones already running continue where they are. */
function animateWords(root: HTMLElement, chunks: Chunk[], now: number) {
  if (chunks.length === 0) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const counters = new Map<Chunk, number>();
  let offset = 0;
  for (const node of nodes) {
    const start = offset;
    offset += node.data.length;
    if (offset <= chunks[0].from) continue;
    const fragment = document.createDocumentFragment();
    let pos = start;
    let wrapped = false;
    for (const part of node.data.split(/(\s+)/)) {
      if (!part) continue;
      const chunk = /\s/.test(part[0]) ? undefined : chunks.find((c) => pos >= c.from && pos < c.to);
      const index = chunk ? (counters.get(chunk) ?? 0) : 0;
      const delay = chunk ? Math.min(index * STAGGER_MS, MAX_STAGGER_MS) - (now - chunk.start) : 0;
      if (chunk && delay > -WORD_MS) {
        counters.set(chunk, index + 1);
        const span = document.createElement('span');
        span.className = 'agent-stream-word';
        span.style.animationDelay = `${Math.round(delay)}ms`;
        span.textContent = part;
        fragment.append(span);
        wrapped = true;
      } else {
        fragment.append(part);
      }
      pos += part.length;
    }
    if (wrapped) node.replaceWith(fragment);
  }
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** A document of the agent (soul.md, memory.md): preview with an edit button. */
export function DocCard({
  file,
  hint,
  markdown,
  empty,
  onSave,
}: {
  file: string;
  hint: string;
  markdown: string;
  empty: string;
  onSave: (markdown: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2">
        <FileText className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">{file}</span>
        <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
          <Pencil />
          {t('agents.docEdit')}
        </Button>
      </div>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="relative block max-h-56 w-full overflow-hidden px-3 py-2.5 text-left text-[13px] hover:bg-muted/30"
      >
        {markdown.trim() ? (
          <MarkdownView markdown={markdown} />
        ) : (
          <span className="text-muted-foreground">{empty}</span>
        )}
        <span className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent" />
      </button>
      <p className="border-t px-3 py-2 text-xs text-muted-foreground">{hint}</p>
      <DocEditorDialog open={open} onOpenChange={setOpen} file={file} hint={hint} value={markdown} onSave={onSave} />
    </div>
  );
}

type View = 'split' | 'write' | 'preview';

/** Large markdown editor: source on the left, live preview on the right. Saves on demand. */
export function DocEditorDialog({
  open,
  onOpenChange,
  file,
  hint,
  value,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  file: string;
  hint: string;
  value: string;
  onSave: (markdown: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [view, setView] = useState<View>('split');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) setDraft(value);
    // Only when opening: the agent may rewrite the document while it is being edited.
  }, [open]);

  const bytes = byteLength(draft);
  const tooLarge = bytes > AGENT_DOC_MAX_BYTES;
  const changed = draft !== value;

  const save = () => {
    if (tooLarge) return;
    if (changed) onSave(draft);
    onOpenChange(false);
  };

  /** Wraps the selection (or inserts at the caret) and keeps the edited text selected. */
  const wrap = (before: string, after = '', placeholder = '') => {
    const el = ref.current;
    if (!el) return;
    const { selectionStart: start, selectionEnd: end } = el;
    const selected = draft.slice(start, end) || placeholder;
    const next = draft.slice(0, start) + before + selected + after + draft.slice(end);
    setDraft(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  /** Prefixes every selected line (lists, headings, quotes). */
  const prefixLines = (prefix: string) => {
    const el = ref.current;
    if (!el) return;
    const lineStart = draft.lastIndexOf('\n', el.selectionStart - 1) + 1;
    const end = el.selectionEnd;
    const block = draft.slice(lineStart, end);
    const replaced = block
      .split('\n')
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : prefix + line))
      .join('\n');
    setDraft(draft.slice(0, lineStart) + replaced + draft.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(lineStart, lineStart + replaced.length);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    } else if (mod && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      wrap('**', '**', t('agents.mdBold'));
    } else if (mod && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      wrap('_', '_', t('agents.mdItalic'));
    } else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      wrap('  ');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[82vh] max-h-[860px] flex-col gap-3 sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-mono text-base">
            <FileText className="size-4 text-muted-foreground" />
            {file}
          </DialogTitle>
          <DialogDescription>{hint}</DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-0.5 rounded-md border bg-muted/30 p-1">
          <ToolButton label={`${t('agents.mdBold')} (${modKey}B)`} onClick={() => wrap('**', '**', t('agents.mdBold'))}>
            <Bold />
          </ToolButton>
          <ToolButton label={`${t('agents.mdItalic')} (${modKey}I)`} onClick={() => wrap('_', '_', t('agents.mdItalic'))}>
            <Italic />
          </ToolButton>
          <ToolButton label={t('agents.mdHeading')} onClick={() => prefixLines('## ')}>
            <Heading2 />
          </ToolButton>
          <ToolButton label={t('agents.mdList')} onClick={() => prefixLines('- ')}>
            <List />
          </ToolButton>
          <ToolButton label={t('agents.mdChecklist')} onClick={() => prefixLines('- [ ] ')}>
            <ListChecks />
          </ToolButton>
          <ToolButton label={t('agents.mdQuote')} onClick={() => prefixLines('> ')}>
            <Quote />
          </ToolButton>
          <ToolButton label={t('agents.mdLink')} onClick={() => wrap('[', '](https://)', t('agents.mdLinkText'))}>
            <Link />
          </ToolButton>
          <div className="ml-auto flex items-center gap-0.5">
            <ToolButton label={t('agents.mdWrite')} active={view === 'write'} onClick={() => setView('write')}>
              <SquarePen />
            </ToolButton>
            <ToolButton label={t('agents.mdSplit')} active={view === 'split'} onClick={() => setView('split')}>
              <Columns2 />
            </ToolButton>
            <ToolButton label={t('agents.mdPreview')} active={view === 'preview'} onClick={() => setView('preview')}>
              <Eye />
            </ToolButton>
          </div>
        </div>

        <div className={cn('grid min-h-0 flex-1 gap-3', view === 'split' && 'md:grid-cols-2')}>
          {view !== 'preview' && (
            <textarea
              ref={ref}
              value={draft}
              spellCheck
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t('agents.docPlaceholder')}
              className="selectable min-h-0 resize-none rounded-md border bg-background p-3 font-mono text-[13px] leading-6 outline-none focus-visible:ring-1 focus-visible:ring-ring"
              autoFocus
            />
          )}
          {view !== 'write' && (
            <div className="min-h-0 overflow-y-auto rounded-md border bg-muted/20 p-4 text-[14px]">
              {draft.trim() ? (
                <MarkdownView markdown={draft} />
              ) : (
                <p className="text-muted-foreground">{t('agents.docEmptyPreview')}</p>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="items-center sm:justify-between">
          <span className={cn('text-xs tabular-nums', tooLarge ? 'font-medium text-destructive' : 'text-muted-foreground')}>
            {tooLarge
              ? t('agents.docTooLarge')
              : t('agents.docSize', { size: (bytes / 1000).toFixed(1), max: AGENT_DOC_MAX_BYTES / 1000 })}
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              {t('agents.cancel')}
            </Button>
            <Button onClick={save} disabled={tooLarge}>
              {t('agents.save')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ToolButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-pressed={active}
          onClick={onClick}
          className={cn('size-7', active && 'bg-background shadow-sm')}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
