import {
  Check,
  ChevronRight,
  ExternalLink,
  Globe,
  KeyRound,
  LoaderCircle,
  LockOpen,
  type LucideIcon,
  MoreHorizontal,
  Plus,
  RotateCw,
  Trash2,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { PlatformTile } from '@/components/mx-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { hostOf } from '@/features/agents/mcp';
import { catalogEntryFor, MCP_CATALOG, MCP_ICON, type McpCatalogEntry, mcpIconFor } from '@/features/agents/mcp-catalog';
import { MCP_PREFIX, type McpServer, type NewMcpServer } from '@/features/agents/model';
import { useAgents } from '@/features/agents/use-agents';
import { type MessageKey, t } from '@/i18n';
import { cancelMcpSignIn, mcpSignInSupported, openExternal } from '@/lib/native';
import type { PlatformIcon } from '@/lib/platform-icons';
import { cn } from '@/lib/utils';
import { AccountsSection } from './accounts-section';
import { errorMessage, Section, TabTitle } from './settings-ui';

type AuthMode = NewMcpServer['auth'];

/** What the connect dialog is for: a catalog service, a custom server, or a new sign-in. */
type Target = { kind: 'catalog'; entry: McpCatalogEntry } | { kind: 'custom' } | { kind: 'reauth'; server: McpServer };

/**
 * The owner's connections to outside services, shared by all agents: accounts (Google,
 * Microsoft) and MCP servers. Which agent may use which one is set in the agent's Nástroje.
 */
export function ConnectionsTab() {
  const source = useAgents();
  const live = source.mode === 'live' && source.canCreateAgents;
  const [target, setTarget] = useState<Target | null>(null);

  return (
    <>
      <TabTitle>{t('settings.tabConnections')}</TabTitle>
      <AccountsSection />
      <Section title={t('settings.mcpServers')} description={t('settings.mcpServersDescription')}>
        {!live ? (
          <p className="rounded-lg bg-muted/50 px-3 py-2.5 text-[13px] text-muted-foreground">{t('settings.mcpNoService')}</p>
        ) : source.mcpServers.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t('settings.mcpEmpty')}</p>
        ) : (
          <div className="divide-y overflow-hidden rounded-xl border">
            {source.mcpServers.map((server) => (
              <ServerRow
                key={server.id}
                server={server}
                agents={source.agents.filter((a) => a.tools.includes(`${MCP_PREFIX}${server.id}`)).map((a) => a.name)}
                onSignIn={() => setTarget({ kind: 'reauth', server })}
              />
            ))}
          </div>
        )}
      </Section>
      {live && (
        <Section title={t('settings.mcpAddTitle')} description={t('settings.mcpAddDescription')}>
          <Catalog servers={source.mcpServers} onPick={setTarget} />
        </Section>
      )}
      <ConnectDialog target={target} onClose={() => setTarget(null)} />
    </>
  );
}

function Logo({ icon, size = 32 }: { icon: PlatformIcon; size?: number }) {
  return <PlatformTile platform={icon} size={size} className="rounded-lg ring-1 ring-black/5 dark:ring-white/10" />;
}

// ── Connected servers ───────────────────────────────────────────────────────────────────────

const STATUS: Record<McpServer['status'], { dot: string; label: MessageKey }> = {
  ok: { dot: 'bg-emerald-500', label: 'settings.mcpStatusOk' },
  connecting: { dot: 'bg-muted-foreground/50 animate-pulse', label: 'settings.mcpStatusConnecting' },
  auth: { dot: 'bg-amber-500', label: 'settings.mcpStatusAuth' },
  error: { dot: 'bg-destructive', label: 'settings.mcpStatusError' },
};

function ServerRow({ server, agents, onSignIn }: { server: McpServer; agents: string[]; onSignIn: () => void }) {
  const source = useAgents();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const status = STATUS[server.status];
  const canSignIn = server.auth !== 'none';

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  if (confirmRemove) {
    return (
      <div className="flex items-center gap-3 bg-destructive/5 px-3 py-3">
        <Logo icon={mcpIconFor(server.url)} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{t('settings.mcpRemoveTitle', { name: server.name })}</div>
          <div className="text-xs text-muted-foreground">
            {agents.length ? t('settings.mcpRemoveHintUsed', { agents: agents.join(', ') }) : t('settings.mcpRemoveHint')}
          </div>
        </div>
        <Button size="sm" variant="ghost" className="h-7" onClick={() => setConfirmRemove(false)} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button size="sm" variant="destructive" className="h-7" disabled={busy} onClick={() => void run(() => source.removeMcpServer(server.id))}>
          {busy && <LoaderCircle className="animate-spin" />}
          {t('settings.mcpRemove')}
        </Button>
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center gap-3 px-3 py-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Logo icon={mcpIconFor(server.url)} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1">
              <span className="truncate text-[13px] font-medium">{server.name}</span>
              <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
            </span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className={cn('size-1.5 shrink-0 rounded-full', status.dot)} aria-hidden />
              <span className={cn('truncate', server.status === 'error' && 'text-destructive')}>
                {t(status.label, { count: server.tools.length })}
                {agents.length > 0 && ` · ${t('settings.mcpUsedBy', { agents: agents.join(', ') })}`}
              </span>
            </span>
          </span>
        </button>
        {server.status === 'auth' && canSignIn && !busy && (
          <Button size="sm" variant="outline" className="h-7" onClick={onSignIn}>
            <KeyRound />
            {t('settings.mcpSignInAgain')}
          </Button>
        )}
        {busy || server.status === 'connecting' ? (
          <LoaderCircle className="mx-1.5 size-4 shrink-0 animate-spin text-muted-foreground" />
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" className="size-7 text-muted-foreground" aria-label={t('settings.mcpMore')}>
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={() => void run(() => source.refreshMcpServer(server.id))}>
                <RotateCw />
                {t('settings.mcpRefresh')}
              </DropdownMenuItem>
              {canSignIn && (
                <DropdownMenuItem onSelect={onSignIn}>
                  <KeyRound />
                  {t('settings.mcpSignInAgain')}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirmRemove(true)}>
                <Trash2 />
                {t('settings.mcpRemove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {open && <ToolList server={server} />}
    </div>
  );
}

function ToolList({ server }: { server: McpServer }) {
  const source = useAgents();
  const broken = server.status === 'auth' || server.status === 'error';
  const reads = server.tools.filter((x) => x.readOnly).length;

  return (
    <div className="border-t bg-muted/25 px-3 pt-2.5 pb-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={server.url}>
          {server.url}
        </span>
        {server.tools.length > 0 && (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {t('settings.mcpToolsSplit', { reads, writes: server.tools.length - reads })}
          </span>
        )}
      </div>
      {server.error && broken && <p className="mt-1.5 text-xs break-words text-destructive">{server.error}</p>}
      {server.tools.length === 0 ? (
        <p className="py-2.5 text-xs text-muted-foreground">{t('settings.mcpNoTools')}</p>
      ) : (
        <>
          <p className="mt-1.5 text-xs text-muted-foreground">{t('settings.mcpToolsHint')}</p>
          <ul className="mt-1.5 divide-y divide-border/60">
            {server.tools.map((tool) => (
              <li key={tool.name} className="flex items-center gap-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px]">{tool.title || tool.name}</span>
                  {tool.description && (
                    <span className="line-clamp-2 text-xs text-muted-foreground" title={tool.description}>
                      {tool.description}
                    </span>
                  )}
                </span>
                {tool.readOnly ? (
                  <Badge variant="secondary" className="shrink-0 text-[10px]">
                    {t('agents.toolReadOnly')}
                  </Badge>
                ) : (
                  <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    {t('settings.mcpWithoutApproval')}
                    <Switch checked={tool.auto} onCheckedChange={(auto) => void source.setMcpToolAuto(server.id, tool.name, auto)} />
                  </label>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// ── Catalog ────────────────────────────────────────────────────────────────────────────────

function Catalog({ servers, onPick }: { servers: McpServer[]; onPick: (target: Target) => void }) {
  const connected = new Set(servers.map((s) => catalogEntryFor(s.url)?.id).filter(Boolean));
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
      {MCP_CATALOG.map((entry) => {
        const done = connected.has(entry.id);
        return (
          <button
            key={entry.id}
            type="button"
            disabled={done}
            onClick={() => onPick({ kind: 'catalog', entry })}
            className={cn(
              'group relative flex items-start gap-2.5 rounded-xl border bg-card p-2.5 text-left outline-none transition-colors',
              'hover:border-foreground/20 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring',
              'disabled:cursor-default disabled:hover:border-border disabled:hover:bg-card',
            )}
          >
            <span className="transition-transform duration-150 group-enabled:group-hover:-translate-y-px motion-reduce:transition-none">
              <Logo icon={entry.icon} />
            </span>
            <span className="min-w-0 flex-1 pr-3">
              <span className="block truncate text-[13px] font-medium">{entry.name}</span>
              <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">{t(entry.about)}</span>
            </span>
            {done && (
              <span
                className="absolute top-2 right-2 flex size-4 items-center justify-center rounded-full bg-emerald-500 text-white"
                title={t('settings.mcpAlreadyConnected')}
              >
                <Check className="size-3" strokeWidth={3} />
              </span>
            )}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => onPick({ kind: 'custom' })}
        className="flex items-start gap-2.5 rounded-xl border border-dashed p-2.5 text-left text-muted-foreground outline-none transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-dashed">
          <Plus className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium">{t('settings.mcpCustom')}</span>
          <span className="line-clamp-2 text-[11px] leading-snug">{t('settings.mcpCustomAbout')}</span>
        </span>
      </button>
    </div>
  );
}

// ── Connect dialog ─────────────────────────────────────────────────────────────────────────

const AUTH_OPTIONS: { mode: AuthMode; icon: LucideIcon; label: MessageKey; hint: MessageKey }[] = [
  { mode: 'oauth', icon: Globe, label: 'settings.mcpAuthOauth', hint: 'settings.mcpAuthOauthHint' },
  { mode: 'bearer', icon: KeyRound, label: 'settings.mcpAuthToken', hint: 'settings.mcpAuthTokenHint' },
  { mode: 'none', icon: LockOpen, label: 'settings.mcpAuthNone', hint: 'settings.mcpAuthNoneHint' },
];

function ConnectDialog({ target, onClose }: { target: Target | null; onClose: () => void }) {
  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="gap-0 p-0 sm:max-w-md">
        {target && <ConnectForm key={targetKey(target)} target={target} onDone={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function targetKey(target: Target): string {
  return target.kind === 'catalog' ? target.entry.id : target.kind === 'reauth' ? `re:${target.server.id}` : 'custom';
}

function ConnectForm({ target, onDone }: { target: Target; onDone: () => void }) {
  const source = useAgents();
  const entry = target.kind === 'catalog' ? target.entry : target.kind === 'reauth' ? catalogEntryFor(target.server.url) : undefined;
  const replace = target.kind === 'reauth' ? target.server : undefined;
  const initialAuth: AuthMode = replace?.auth ?? entry?.auth ?? 'oauth';
  const [url, setUrl] = useState(replace?.url ?? entry?.url ?? '');
  const [name, setName] = useState(replace?.name ?? entry?.name ?? '');
  const [mode, setMode] = useState<AuthMode>(initialAuth === 'oauth' && !mcpSignInSupported ? 'bearer' : initialAuth);
  const [token, setToken] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const icon = entry?.icon ?? MCP_ICON;
  const title = replace
    ? t('settings.mcpSignInTitle', { name: replace.name })
    : entry
      ? t('settings.mcpConnectTitle', { name: entry.name })
      : t('settings.mcpCustom');
  const options = AUTH_OPTIONS.filter((o) => (o.mode !== 'oauth' || mcpSignInSupported) && (!replace || o.mode !== 'none'));
  const validUrl = /^https?:\/\/\S+$/i.test(url.trim());
  const valid = validUrl && (mode !== 'bearer' || token.trim().length > 0);
  const waiting = pending && mode === 'oauth';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || pending) return;
    setPending(true);
    setError('');
    const base = { name: name.trim() || hostOf(url), url: url.trim(), replaceId: replace?.id };
    const input: NewMcpServer =
      mode === 'bearer' ? { ...base, auth: 'bearer', token: token.trim() } : mode === 'oauth' ? { ...base, auth: 'oauth' } : { ...base, auth: 'none' };
    try {
      await source.addMcpServer(input);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <DialogHeader className="flex-row items-center gap-3 space-y-0 border-b py-4 pr-12 pl-5 text-left">
        <Logo icon={icon} size={40} />
        <div className="min-w-0">
          <DialogTitle className="truncate text-base">{title}</DialogTitle>
          <DialogDescription className="text-xs">{entry ? t(entry.about) : t('settings.mcpCustomAbout')}</DialogDescription>
        </div>
      </DialogHeader>

      <div className="grid gap-4 px-5 py-4">
        {!replace && (
          <div className={cn('grid gap-3', !entry && 'sm:grid-cols-[1fr_9rem]')}>
            <div className="grid gap-1.5">
              <Label htmlFor="mcp-url" className="text-xs">
                {t('settings.mcpUrl')}
              </Label>
              <Input
                id="mcp-url"
                value={url}
                placeholder="https://…/mcp"
                onChange={(e) => setUrl(e.target.value)}
                disabled={pending}
                className="font-mono text-xs"
                autoFocus={!entry}
              />
            </div>
            {!entry && (
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-name" className="text-xs">
                  {t('settings.mcpName')}
                </Label>
                <Input
                  id="mcp-name"
                  value={name}
                  placeholder={hostOf(url) || t('settings.mcpNamePlaceholder')}
                  onChange={(e) => setName(e.target.value)}
                  disabled={pending}
                />
              </div>
            )}
          </div>
        )}

        <fieldset className="grid gap-1.5" disabled={pending}>
          <legend className="mb-1.5 text-xs font-medium">{t('settings.mcpSignIn')}</legend>
          <div role="radiogroup" className={cn('grid gap-1.5', options.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
            {options.map((o) => (
              <button
                key={o.mode}
                type="button"
                role="radio"
                aria-checked={mode === o.mode}
                onClick={() => setMode(o.mode)}
                className={cn(
                  'flex flex-col items-start gap-1.5 rounded-lg border px-2.5 py-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                  mode === o.mode ? 'border-primary bg-primary/5 font-medium' : 'text-muted-foreground hover:bg-muted/50',
                )}
              >
                <o.icon className={cn('size-4', mode === o.mode && 'text-primary')} />
                {t(o.label)}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t(options.find((o) => o.mode === mode)?.hint ?? 'settings.mcpAuthOauthHint')}</p>
        </fieldset>

        {mode === 'bearer' && (
          <div className="grid gap-1.5">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="mcp-token" className="text-xs">
                {t('settings.mcpTokenPlaceholder')}
              </Label>
              {entry?.tokenUrl && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  onClick={() => void openExternal(entry.tokenUrl!)}
                >
                  {t('settings.mcpCreateToken', { name: entry.name })}
                  <ExternalLink className="size-3" />
                </button>
              )}
            </div>
            <Input
              id="mcp-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              disabled={pending}
              autoComplete="off"
              autoFocus
            />
          </div>
        )}

        {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs break-words text-destructive">{error}</p>}
      </div>

      <DialogFooter className="items-center border-t px-5 py-3 sm:justify-between">
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {waiting ? t('settings.mcpWaitingForBrowser') : pending ? t('settings.mcpConnecting') : ''}
        </span>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => (waiting ? cancelMcpSignIn() : onDone())}
            disabled={pending && !waiting}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" size="sm" disabled={!valid || pending}>
            {pending && <LoaderCircle className="animate-spin" />}
            {replace ? t('settings.mcpSignInAgain') : t('agents.connect')}
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}
