import { t } from '@/i18n';
import { mcpSignIn, mcpSignInSupported } from '@/lib/native';
import type { McpAuth, McpConnectionContent } from '@/matrix/agents';
import type { McpServer, NewMcpServer } from './model';

/*
 * The owner's MCP connections. OAuth runs here in Myna (browser + loopback redirect, see
 * src-tauri/src/mcp_oauth.rs); the tokens then go to the agent service in an encrypted control
 * request, and the service keeps and refreshes them.
 */

export function toMcpServer(c: McpConnectionContent): McpServer {
  return {
    id: c.id,
    name: c.name,
    url: c.url,
    auth: c.auth,
    status: c.status,
    error: c.error,
    tools: c.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      readOnly: !!tool.read_only,
      auto: !!tool.auto || !!tool.read_only,
    })),
  };
}

const SIGN_IN_CODES = [
  'bad_url',
  'network',
  'not_mcp',
  'no_oauth',
  'no_registration',
  'browser',
  'cancelled',
  'timeout',
  'denied',
  'token',
] as const;

/** Localized text of a failed sign-in (`code: detail` from the native side). */
export function mcpSignInErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const [code, ...rest] = raw.split(': ');
  const detail = rest.join(': ').trim();
  const known = SIGN_IN_CODES.find((c) => c === code);
  if (!known) return t('agents.mcpErrUnknown', { detail: raw });
  const text = t(`agents.mcpErr_${known}`);
  return detail && detail !== '-' && known !== 'cancelled' ? `${text} (${detail})` : text;
}

/** Credentials for a new connection; runs the browser sign-in for `oauth`. */
export async function mcpCredentials(input: NewMcpServer): Promise<McpAuth> {
  if (input.auth === 'none') return { type: 'none' };
  if (input.auth === 'bearer') return { type: 'bearer', token: input.token.trim() };
  if (!mcpSignInSupported) throw new Error(t('agents.mcpErrNeedsDesktop'));
  let result;
  try {
    result = await mcpSignIn(input.url.trim(), { title: t('agents.mcpSignedInTitle'), text: t('agents.mcpSignedInText') });
  } catch (error) {
    throw new Error(mcpSignInErrorText(error));
  }
  if (result.kind === 'none') return { type: 'none' };
  return {
    type: 'oauth',
    access_token: result.access_token,
    refresh_token: result.refresh_token ?? undefined,
    expires_in: result.expires_in ?? undefined,
    token_endpoint: result.token_endpoint,
    client_id: result.client_id,
    client_secret: result.client_secret ?? undefined,
    resource: result.resource,
  };
}

/** The host of a URL, as a default connection name. */
export function hostOf(url: string): string {
  try {
    return new URL(url.trim()).hostname.replace(/^(www|mcp)\./, '');
  } catch {
    return '';
  }
}
