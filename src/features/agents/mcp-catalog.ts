import {
  siAtlassian,
  siCloudflare,
  siGithub,
  siHuggingface,
  siLinear,
  siModelcontextprotocol,
  siNeon,
  siNetlify,
  siNotion,
  siPosthog,
  siSentry,
  siStripe,
  siSupabase,
  siTodoist,
  siVercel,
} from 'simple-icons';
import type { MessageKey } from '@/i18n';
import type { PlatformIcon } from '@/lib/platform-icons';
import type { NewMcpServer } from './model';

/**
 * Well-known remote MCP servers (streamable HTTP) offered in Settings → Propojení. Logos from
 * Simple Icons; servers without one get a lettered tile. `auth` is the sign-in that works with
 * them out of the box; `tokenUrl` is where to create a token when that is the way in.
 */
export interface McpCatalogEntry {
  id: string;
  name: string;
  url: string;
  auth: NewMcpServer['auth'];
  /** What the agents get from it. */
  about: MessageKey;
  icon: PlatformIcon;
  tokenUrl?: string;
}

const icon = (id: string, name: string, si: { hex: string; path: string }): PlatformIcon => ({
  id,
  name,
  color: `#${si.hex}`,
  path: si.path,
});

export const MCP_ICON: PlatformIcon = icon('mcp', 'MCP', siModelcontextprotocol);

export const MCP_CATALOG: McpCatalogEntry[] = [
  { id: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', auth: 'oauth', about: 'agents.mcpCatLinear', icon: icon('linear', 'Linear', siLinear) },
  { id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth', about: 'agents.mcpCatNotion', icon: icon('notion', 'Notion', siNotion) },
  {
    id: 'github',
    name: 'GitHub',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: 'bearer',
    about: 'agents.mcpCatGithub',
    icon: icon('github', 'GitHub', siGithub),
    tokenUrl: 'https://github.com/settings/personal-access-tokens/new',
  },
  { id: 'atlassian', name: 'Atlassian', url: 'https://mcp.atlassian.com/v1/mcp', auth: 'oauth', about: 'agents.mcpCatAtlassian', icon: icon('atlassian', 'Atlassian', siAtlassian) },
  { id: 'todoist', name: 'Todoist', url: 'https://ai.todoist.net/mcp', auth: 'oauth', about: 'agents.mcpCatTodoist', icon: icon('todoist', 'Todoist', siTodoist) },
  { id: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth', about: 'agents.mcpCatSentry', icon: icon('sentry', 'Sentry', siSentry) },
  { id: 'stripe', name: 'Stripe', url: 'https://mcp.stripe.com', auth: 'oauth', about: 'agents.mcpCatStripe', icon: icon('stripe', 'Stripe', siStripe) },
  { id: 'posthog', name: 'PostHog', url: 'https://mcp.posthog.com/mcp', auth: 'oauth', about: 'agents.mcpCatPosthog', icon: icon('posthog', 'PostHog', siPosthog) },
  { id: 'supabase', name: 'Supabase', url: 'https://mcp.supabase.com/mcp', auth: 'oauth', about: 'agents.mcpCatSupabase', icon: icon('supabase', 'Supabase', siSupabase) },
  { id: 'vercel', name: 'Vercel', url: 'https://mcp.vercel.com', auth: 'oauth', about: 'agents.mcpCatVercel', icon: icon('vercel', 'Vercel', siVercel) },
  { id: 'netlify', name: 'Netlify', url: 'https://netlify-mcp.netlify.app/mcp', auth: 'oauth', about: 'agents.mcpCatNetlify', icon: icon('netlify', 'Netlify', siNetlify) },
  { id: 'neon', name: 'Neon', url: 'https://mcp.neon.tech/mcp', auth: 'oauth', about: 'agents.mcpCatNeon', icon: icon('neon', 'Neon', siNeon) },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    url: 'https://huggingface.co/mcp',
    // Answers without sign-in too (fewer tools), so the browser sign-in would never start.
    auth: 'bearer',
    about: 'agents.mcpCatHuggingface',
    icon: icon('huggingface', 'Hugging Face', siHuggingface),
    tokenUrl: 'https://huggingface.co/settings/tokens',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    auth: 'oauth',
    about: 'agents.mcpCatCloudflare',
    icon: icon('cloudflare', 'Cloudflare', siCloudflare),
  },
  {
    id: 'context7',
    name: 'Context7',
    url: 'https://mcp.context7.com/mcp',
    auth: 'none',
    about: 'agents.mcpCatContext7',
    icon: { id: 'context7', name: 'Context7', color: '#059669', glyph: 'C7' },
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    url: 'https://mcp.deepwiki.com/mcp',
    auth: 'none',
    about: 'agents.mcpCatDeepwiki',
    icon: { id: 'deepwiki', name: 'DeepWiki', color: '#2563EB', glyph: 'DW' },
  },
];

function normalize(url: string): string {
  try {
    const u = new URL(url.trim());
    return `${u.hostname}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/** The catalog entry a connection was made from (same host and path). */
export function catalogEntryFor(url: string): McpCatalogEntry | undefined {
  const key = normalize(url);
  return MCP_CATALOG.find((e) => normalize(e.url) === key);
}

/** Logo of a connection: the service's own when known, else the MCP mark. */
export function mcpIconFor(url: string): PlatformIcon {
  return catalogEntryFor(url)?.icon ?? MCP_ICON;
}
