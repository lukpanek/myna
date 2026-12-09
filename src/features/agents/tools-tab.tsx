import {
  AlarmClock,
  BookOpen,
  CalendarCheck,
  CalendarPlus,
  ChevronRight,
  Globe,
  Inbox,
  type LucideIcon,
  Mail,
  MessagesSquare,
  NotebookPen,
  Plus,
  Send,
  ShieldAlert,
  Users,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { siGmail, siGooglecalendar, siModelcontextprotocol } from 'simple-icons';
import { PlatformTile } from '@/components/mx-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { type MessageKey, t } from '@/i18n';
import { type PlatformIcon, SLACK_PATH } from '@/lib/platform-icons';
import { cn } from '@/lib/utils';
import { useUi } from '@/store/ui';
import type { Source } from './agents-page';
import { ACCOUNT_OF, type AccountProvider, allowsAccount, cancelSignIn, toggleAccount } from './accounts';
import { ALL_CHATS, ChatsDialog } from './chats-dialog';
import { type Agent, type AgentPatch, MCP_PREFIX, providerOf, type ServiceId, TOOLS, type ToolId } from './model';
import { mcpIconFor } from './mcp-catalog';
import { useAgents } from './use-agents';

/*
 * The agent's permissions (Nástroje tab): its own abilities, the web, and integrations. An
 * integration shows whether it is connected and opens into its own permissions. Switch ids are the
 * `tools` of the agent config; the service names them in prompts (services/agent tools/mod.rs
 * `SWITCHES`), so keep the labels in sync with it.
 */

interface Permission {
  id: ToolId;
  icon: LucideIcon;
  /** Label inside an integration, where the integration's name is already said. */
  label?: MessageKey;
  hint: MessageKey;
}

interface Integration {
  id: ServiceId;
  name: MessageKey;
  tile: PlatformIcon;
  permissions: Permission[];
}

const brand = (id: string, name: string, icon: { hex: string; path: string }): PlatformIcon => ({
  id,
  name,
  color: `#${icon.hex}`,
  path: icon.path,
});

// Outlook is not in simple-icons (trademark policy): an envelope in its blue.
const OUTLOOK: PlatformIcon = { id: 'outlook', name: 'Outlook', color: '#0078D4' };
const CHATS: PlatformIcon = { id: 'chats', name: 'Chats', color: '#6366F1' };
const MCP = brand('mcp', 'MCP', siModelcontextprotocol);

const ABILITIES: Permission[] = [
  { id: 'memory', icon: NotebookPen, hint: 'agents.toolMemoryHint' },
  { id: 'tasks', icon: AlarmClock, hint: 'agents.toolTasksHint' },
  { id: 'delegate', icon: Users, hint: 'agents.toolDelegateHint' },
];

const WEB: Permission[] = [{ id: 'web.search', icon: Globe, hint: 'agents.toolWebSearchHint' }];

const INTEGRATIONS: Integration[] = [
  {
    id: 'chats',
    name: 'agents.connChats',
    tile: CHATS,
    permissions: [
      { id: 'chats.read', icon: BookOpen, label: 'agents.toolChatsReadShort', hint: 'agents.toolChatsReadHint' },
      { id: 'chats.send', icon: Send, label: 'agents.toolChatsSendShort', hint: 'agents.toolChatsSendHint' },
    ],
  },
  {
    id: 'gmail',
    name: 'agents.connGmail',
    tile: brand('gmail', 'Gmail', siGmail),
    permissions: [
      { id: 'gmail.read', icon: Inbox, label: 'agents.toolMailReadShort', hint: 'agents.toolMailReadHint' },
      { id: 'gmail.send', icon: Send, label: 'agents.toolMailSendShort', hint: 'agents.toolMailSendHint' },
    ],
  },
  {
    id: 'outlook',
    name: 'agents.connOutlook',
    tile: OUTLOOK,
    permissions: [
      { id: 'outlook.read', icon: Inbox, label: 'agents.toolMailReadShort', hint: 'agents.toolMailReadHint' },
      { id: 'outlook.send', icon: Send, label: 'agents.toolMailSendShort', hint: 'agents.toolMailSendHint' },
    ],
  },
  {
    id: 'slack',
    name: 'agents.connSlack',
    tile: { id: 'slack', name: 'Slack', color: '#4A154B', path: SLACK_PATH },
    permissions: [
      { id: 'slack.read', icon: BookOpen, label: 'agents.toolSlackReadShort', hint: 'agents.toolSlackReadHint' },
      { id: 'slack.send', icon: Send, label: 'agents.toolSlackSendShort', hint: 'agents.toolSlackSendHint' },
    ],
  },
  {
    id: 'calendar',
    name: 'agents.connCalendar',
    tile: brand('calendar', 'Google Calendar', siGooglecalendar),
    permissions: [
      { id: 'calendar.read', icon: CalendarCheck, hint: 'agents.toolCalendarReadHint' },
      { id: 'calendar.write', icon: CalendarPlus, hint: 'agents.toolCalendarWriteHint' },
    ],
  },
];

const TILE_ICONS: Partial<Record<string, LucideIcon>> = { outlook: Mail, chats: MessagesSquare };

export function ToolsTab({ source, agent }: { source: Source; agent: Agent }) {
  const set = (patch: AgentPatch) => source.updateAgent(agent.id, patch);
  const has = (id: ToolId) => agent.tools.includes(id);
  const toggleAny = (id: string, on: boolean) =>
    set({ tools: on ? [...agent.tools.filter((x) => x !== id), id] : agent.tools.filter((x) => x !== id) });
  const toggle = (id: ToolId, on: boolean) => toggleAny(id, on);

  return (
    <div className="grid grid-cols-1 gap-5">
      <p className="text-xs text-muted-foreground">{t('agents.toolsHint')}</p>

      <Category title={t('agents.toolsCatAbilities')}>
        {ABILITIES.map((p) => (
          <PermissionRow key={p.id} permission={p} checked={has(p.id)} onChange={(on) => toggle(p.id, on)} />
        ))}
        <div className="flex items-center gap-3 px-3 py-2.5">
          <RowIcon icon={Wrench} />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium">{t('agents.toolBasics')}</span>
            <span className="block text-xs text-muted-foreground">{t('agents.toolBasicsHint')}</span>
          </span>
          <Badge variant="secondary" className="shrink-0 text-[10px]">
            {t('agents.toolAlways')}
          </Badge>
        </div>
      </Category>

      <Category title={t('agents.toolsCatWeb')}>
        {WEB.map((p) => (
          <PermissionRow key={p.id} permission={p} checked={has(p.id)} onChange={(on) => toggle(p.id, on)} />
        ))}
      </Category>

      <Category title={t('agents.toolsCatIntegrations')}>
        {INTEGRATIONS.map((integration) => (
          <IntegrationRow key={integration.id} source={source} agent={agent} integration={integration} has={has} toggle={toggle} />
        ))}
        <McpRows agent={agent} has={(id) => agent.tools.includes(id)} toggle={toggleAny} />
      </Category>

      <div className="flex gap-2 rounded-lg bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">
        <ShieldAlert className="size-4 shrink-0" />
        <span>{t('agents.dataNotice', { host: providerOf(source.providers, agent).host })}</span>
      </div>
    </div>
  );
}

function Category({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="divide-y rounded-lg border">{children}</div>
    </section>
  );
}

function RowIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
      <Icon className="size-4" />
    </span>
  );
}

function KindBadge({ id }: { id: ToolId }) {
  const tool = TOOLS.find((x) => x.id === id);
  if (!tool) return null;
  return (
    <Badge variant={tool.sideEffect ? 'outline' : 'secondary'} className="shrink-0 text-[10px]">
      {tool.sideEffect ? t('agents.toolApproval') : tool.own ? t('agents.toolOwn') : t('agents.toolReadOnly')}
    </Badge>
  );
}

function PermissionRow({
  permission,
  checked,
  onChange,
  nested,
}: {
  permission: Permission;
  checked: boolean;
  onChange: (on: boolean) => void;
  nested?: boolean;
}) {
  const label = permission.label ?? TOOLS.find((x) => x.id === permission.id)?.label;
  return (
    <label className={cn('flex cursor-pointer items-center gap-3 px-3 py-2.5', nested && 'pl-6')}>
      {nested ? (
        <permission.icon className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <RowIcon icon={permission.icon} />
      )}
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-[13px] font-medium">{label ? t(label) : permission.id}</span>
          <KindBadge id={permission.id} />
        </span>
        <span className="block text-xs text-muted-foreground">{t(permission.hint)}</span>
      </span>
      <Switch checked={checked} onCheckedChange={onChange} />
    </label>
  );
}

function IntegrationTile({ tile }: { tile: PlatformIcon }) {
  const Icon = TILE_ICONS[tile.id];
  if (Icon) {
    return (
      <span
        className="flex size-8 shrink-0 items-center justify-center rounded-md text-white"
        style={{ background: tile.color }}
      >
        <Icon className="size-4" />
      </span>
    );
  }
  return <PlatformTile platform={tile} size={32} className="rounded-md" />;
}

function IntegrationRow({
  source,
  agent,
  integration,
  has,
  toggle,
}: {
  source: Source;
  agent: Agent;
  integration: Integration;
  has: (id: ToolId) => boolean;
  toggle: (id: ToolId, on: boolean) => void;
}) {
  const on = integration.permissions.filter((p) => has(p.id)).length;
  const [open, setOpen] = useState(false);
  const [chatsOpen, setChatsOpen] = useState(false);
  const chats = integration.id === 'chats';
  // Gmail, Calendar and Outlook run on the owner's Google / Microsoft accounts, shared by all
  // agents; each agent may be limited to some of them.
  const provider = ACCOUNT_OF[integration.id];
  const owner = provider ? source.accounts[provider] : undefined;
  const allowed = owner?.accounts.filter((a) => allowsAccount(agent, a.id)) ?? [];
  const usable = allowed.filter((a) => a.status === 'ok');
  const connection = chats
    ? source.chatsConnected && agent.chatRooms.length > 0
      ? {}
      : undefined
    : provider
      ? usable.length > 0
        ? { account: usable.map((a) => a.email).join(', ') }
        : undefined
      : agent.connections[integration.id];
  const detail = chats
    ? agent.chatRooms.includes(ALL_CHATS)
      ? t('agents.chatsAllShort')
      : t('agents.connChatsDetail', { count: agent.chatRooms.length })
    : connection?.account;
  const providerName = provider === 'microsoft' ? t('agents.accountMicrosoft') : t('agents.accountGoogle');
  const status = connection
    ? `${t('agents.connected')}${detail ? ` · ${detail}` : ''}`
    : owner && !owner.configured
      ? t('agents.accountNotConfigured', { provider: providerName })
      : allowed.length > 0
        ? `${t('agents.accountReauth')} · ${allowed.map((a) => a.email).join(', ')}`
        : owner && owner.accounts.length > 0
          ? t('agents.accountNoneAllowed')
          : t('agents.notConnected');

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-muted/40"
      >
        <IntegrationTile tile={integration.tile} />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium">{t(integration.name)}</span>
          <span className={cn('block truncate text-xs', connection ? 'text-muted-foreground' : 'text-muted-foreground/70')}>
            {status}
          </span>
        </span>
        <span className={cn('shrink-0 text-xs tabular-nums', on ? 'text-foreground' : 'text-muted-foreground')}>
          {on ? t('agents.integrationOn', { on, total: integration.permissions.length }) : t('agents.integrationOff')}
        </span>
        <ChevronRight className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="border-t bg-muted/20">
          {provider ? (
            // What the agent may do first (that is what the On/Off above counts), then with which accounts.
            <>
              <div className="divide-y">
                {integration.permissions.map((p) => (
                  <PermissionRow key={p.id} permission={p} nested checked={has(p.id)} onChange={(value) => toggle(p.id, value)} />
                ))}
              </div>
              <div className={cn('border-t', on === 0 && 'opacity-60')}>
                <AccountRows source={source} agent={agent} provider={provider} status={status} />
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2 py-2 pr-3 pl-6">
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                {connection ? status : t('agents.integrationConnectFirst')}
              </span>
              <Button
                size="sm"
                variant={connection ? 'ghost' : 'outline'}
                className="h-7"
                onClick={() =>
                  chats
                    ? setChatsOpen(true)
                    : void (connection ? source.disconnect(agent.id, integration.id) : source.connect(agent.id, integration.id))
                }
              >
                {chats && connection ? t('agents.chatsEdit') : connection ? t('agents.disconnect') : t('agents.connect')}
              </Button>
            </div>
          )}
          {!provider && (
            <div className="divide-y border-t">
              {integration.permissions.map((p) => (
                <PermissionRow key={p.id} permission={p} nested checked={has(p.id)} onChange={(value) => toggle(p.id, value)} />
              ))}
            </div>
          )}
        </div>
      )}
      {chats && <ChatsDialog source={source} agent={agent} open={chatsOpen} onOpenChange={setChatsOpen} />}
    </div>
  );
}

/** The provider's accounts inside a Gmail / Calendar / Outlook row: which ones this agent may use. */
function AccountRows({ source, agent, provider, status }: { source: Source; agent: Agent; provider: AccountProvider; status: string }) {
  const [signingIn, setSigningIn] = useState(false);
  const owner = source.accounts[provider];
  const signIn = async (loginHint?: string) => {
    setSigningIn(true);
    try {
      await source.connectAccount(provider, loginHint);
    } finally {
      setSigningIn(false);
    }
  };

  if (signingIn) {
    return (
      <div className="flex items-center gap-2 py-2 pr-3 pl-6">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">{t('agents.accountWaiting')}</span>
        <Button size="sm" variant="ghost" className="h-7" onClick={cancelSignIn}>
          {t('common.cancel')}
        </Button>
      </div>
    );
  }
  if (!owner.configured || owner.accounts.length === 0) {
    return (
      <div className="flex items-center gap-2 py-2 pr-3 pl-6">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          {owner.configured ? t('agents.integrationConnectFirst') : status}
        </span>
        {owner.configured && (
          <Button size="sm" variant="outline" className="h-7" onClick={() => void signIn()}>
            {t('agents.accountConnect')}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="pb-1">
      <div className="py-2 pr-3 pl-6 text-xs text-muted-foreground">{t('agents.accountAccess')}</div>
      {owner.accounts.map((account) => (
        <div key={account.id} className="flex items-center gap-2 py-1.5 pr-3 pl-6">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px]">{account.email}</span>
            {account.status === 'reauth' && <span className="block text-xs text-destructive">{t('agents.accountReauth')}</span>}
          </span>
          {account.status === 'reauth' && (
            <Button size="sm" variant="outline" className="h-7" onClick={() => void signIn(account.email)}>
              {t('agents.accountReconnect')}
            </Button>
          )}
          <Switch
            checked={allowsAccount(agent, account.id)}
            aria-label={account.email}
            onCheckedChange={(on) => source.updateAgent(agent.id, { accounts: toggleAccount(source.accounts, agent, account.id, on) })}
          />
        </div>
      ))}
      <div className="py-1.5 pr-3 pl-5">
        <Button size="sm" variant="ghost" className="h-7 text-muted-foreground" onClick={() => void signIn()}>
          <Plus />
          {t('agents.accountAdd')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The owner's MCP connections (Settings → Propojení), each with a switch: whether this agent may
 * use it (`mcp:<id>` in its tools).
 */
function McpRows({ agent, has, toggle }: { agent: Agent; has: (id: string) => boolean; toggle: (id: string, on: boolean) => void }) {
  const source = useAgents();
  const openSettings = useUi((s) => s.openSettings);
  const servers = source.mcpServers;
  // Switched on for a connection that was removed meanwhile: offer to switch it off.
  const orphans = agent.tools.filter((x) => x.startsWith(MCP_PREFIX) && !servers.some((m) => `${MCP_PREFIX}${m.id}` === x));

  return (
    <>
      {servers.map((server) => {
        const id = `${MCP_PREFIX}${server.id}`;
        const writes = server.tools.filter((x) => !x.auto).length;
        const broken = server.status === 'auth' || server.status === 'error';
        const detail = broken
          ? t(server.status === 'auth' ? 'settings.mcpStatusAuth' : 'settings.mcpStatusError')
          : writes
            ? t('agents.mcpToolsApproval', { count: server.tools.length, writes })
            : t('agents.mcpTools', { count: server.tools.length });
        return (
          <label key={server.id} className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
            <IntegrationTile tile={mcpIconFor(server.url)} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{server.name}</span>
              <span className={cn('block truncate text-xs', broken ? 'text-destructive' : 'text-muted-foreground')}>{detail}</span>
            </span>
            <Switch checked={has(id)} onCheckedChange={(on) => toggle(id, on)} />
          </label>
        );
      })}
      {orphans.map((id) => (
        <label key={id} className="flex cursor-pointer items-center gap-3 px-3 py-2.5 opacity-70">
          <IntegrationTile tile={MCP} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium">{id.slice(MCP_PREFIX.length)}</span>
            <span className="block text-xs text-muted-foreground">{t('agents.notConnected')}</span>
          </span>
          <Switch checked onCheckedChange={(on) => toggle(id, on)} />
        </label>
      ))}
      <button
        type="button"
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-[13px] text-muted-foreground hover:bg-muted/40 hover:text-foreground"
        onClick={() => openSettings('connections')}
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-dashed">
          <Plus className="size-4" />
        </span>
        <span className="min-w-0 flex-1">{servers.length ? t('agents.mcpManage') : t('agents.mcpNone')}</span>
      </button>
    </>
  );
}
