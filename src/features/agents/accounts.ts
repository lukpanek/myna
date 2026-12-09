import type { MatrixClient } from 'matrix-js-sdk';
import { t } from '@/i18n';
import { accountSignInListen, accountSignInWait, cancelAccountSignIn } from '@/lib/native';
import { isTauri } from '@/lib/platform';
import { type AccountProvider, type AccountsContent, controlAccounts, sendControlRequest } from '@/matrix/agents';
import { mcpSignInErrorText } from './mcp';
import type { Agent, ServiceId } from './model';

/*
 * The owner's Google, Microsoft and Slack accounts. The OAuth apps live in the agent service
 * (`[google]` / `[microsoft]` / `[slack]` in agent.toml): Myna only provides the loopback redirect on this
 * machine (src-tauri/src/account_oauth.rs) and hands the code to the service, which redeems it
 * with its PKCE verifier and keeps the tokens. See services/agent/src/accounts.rs.
 */

export type { AccountProvider };
export type OwnerAccounts = AccountsContent;

export const NO_ACCOUNTS: OwnerAccounts = {
  google: { configured: false, accounts: [] },
  microsoft: { configured: false, accounts: [] },
  slack: { configured: false, accounts: [] },
};

/** Tool switches that run on the provider's accounts. */
const TOOL_PREFIXES: Record<AccountProvider, string[]> = {
  google: ['gmail.', 'calendar.'],
  microsoft: ['outlook.'],
  slack: ['slack.'],
};

/** Whether the agent may use the account: its `accounts` list, `null` = all of them. */
export const allowsAccount = (agent: Pick<Agent, 'accounts'>, id: string) => agent.accounts === null || agent.accounts.includes(id);

/** Whether the agent has any of the provider's tools switched on. */
export const usesProvider = (agent: Pick<Agent, 'tools'>, provider: AccountProvider) =>
  agent.tools.some((tool) => TOOL_PREFIXES[provider].some((prefix) => tool.startsWith(prefix)));

/**
 * The agent's new `accounts` list after switching one account on or off. Everything allowed
 * becomes `null` again, so accounts added later are allowed too.
 */
export function toggleAccount(accounts: OwnerAccounts, agent: Pick<Agent, 'accounts'>, id: string, on: boolean): string[] | null {
  const all = Object.values(accounts).flatMap((p) => p.accounts.map((a) => a.id));
  const current = agent.accounts ?? all;
  const next = on ? [...current.filter((x) => x !== id), id] : current.filter((x) => x !== id);
  return all.every((x) => next.includes(x)) ? null : next.filter((x) => all.includes(x));
}

/** Which account an integration of the Nástroje tab runs on. */
export const ACCOUNT_OF: Partial<Record<ServiceId, AccountProvider>> = {
  gmail: 'google',
  calendar: 'google',
  outlook: 'microsoft',
  slack: 'slack',
};

/** The browser sign-in needs the desktop app (loopback redirect). */
export const accountSignInSupported = isTauri;

/** A sign-in the owner abandoned (closed the tab, pressed Zrušit): no error toast. */
export class SignInCancelled extends Error {}

/**
 * Runs the browser sign-in and hands the result to the service. Resolves with the signed-in
 * address; native failures reject with a localized message, control request failures as they are.
 */
export async function signInAccount(
  client: MatrixClient,
  controlRoomId: string,
  provider: AccountProvider,
  loginHint?: string,
): Promise<string> {
  if (!accountSignInSupported) throw new Error(t('agents.accountErrDesktop'));
  // Google "Desktop app" clients take any 127.0.0.1 port; Microsoft registers `http://localhost`;
  // Slack matches the whole URL, port included, so the service says which one.
  const room = client.getRoom(controlRoomId);
  const fixed = room ? controlAccounts(room)[provider].redirect : null;
  const fixedUrl = fixed ? new URL(fixed) : null;
  const redirectUri = fixedUrl
    ? await accountSignInListen(fixedUrl.hostname === 'localhost' ? 'localhost' : '127.0.0.1', Number(fixedUrl.port) || 80)
    : await accountSignInListen(provider === 'google' ? '127.0.0.1' : 'localhost');
  try {
    const start = await sendControlRequest(client, controlRoomId, {
      type: 'oauth_start',
      provider,
      redirect_uri: redirectUri,
      login_hint: loginHint,
    });
    if (!start.auth_url || !start.state) throw new Error(t('agents.serviceFailed'));
    let code: string;
    try {
      code = await accountSignInWait(start.auth_url, start.state, {
        title: t('agents.accountSignedInTitle'),
        text: t('agents.accountSignedInText'),
      });
    } catch (error) {
      if (String(error).startsWith('cancelled')) throw new SignInCancelled();
      throw new Error(mcpSignInErrorText(error));
    }
    const done = await sendControlRequest(client, controlRoomId, { type: 'oauth_finish', state: start.state, code }, 60_000);
    return done.email ?? '';
  } finally {
    cancelAccountSignIn();
  }
}

/** Stops a sign-in waiting for the browser. */
export const cancelSignIn = cancelAccountSignIn;
