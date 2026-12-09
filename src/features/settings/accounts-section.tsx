import { LoaderCircle, LogOut, Plus } from 'lucide-react';
import { useState } from 'react';
import { BrandLogoTile } from '@/components/brand-logos';
import { Button } from '@/components/ui/button';
import { type AccountProvider, allowsAccount, cancelSignIn, usesProvider } from '@/features/agents/accounts';
import { useAgents } from '@/features/agents/use-agents';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { ACCOUNT_PROVIDERS, type AccountContent } from '@/matrix/agents';
import { Section } from './settings-ui';

const NAMES = { google: 'agents.accountGoogle', microsoft: 'agents.accountMicrosoft', slack: 'agents.accountSlack' } as const;
const USES = {
  google: 'agents.accountGoogleUses',
  microsoft: 'agents.accountMicrosoftUses',
  slack: 'agents.accountSlackUses',
} as const;

/**
 * The owner's Google, Microsoft and Slack accounts (Settings → Propojení). The agent service signs in
 * with its own OAuth apps; which agent may read or send mail is set in the agent's Nástroje.
 * Hidden until the agent service runs (the MCP section below says so).
 */
export function AccountsSection() {
  const source = useAgents();
  if (source.mode !== 'live' || !source.canCreateAgents) return null;
  return (
    <Section title={t('agents.accountsTitle')} description={t('agents.accountsHint')}>
      <div className="grid gap-2">
        {ACCOUNT_PROVIDERS.map((provider) => (
          <AccountCard key={provider} provider={provider} />
        ))}
      </div>
    </Section>
  );
}

function AccountCard({ provider }: { provider: AccountProvider }) {
  const source = useAgents();
  const { configured, accounts } = source.accounts[provider];
  const [signingIn, setSigningIn] = useState(false);
  const name = t(NAMES[provider]);

  const signIn = async (loginHint?: string) => {
    setSigningIn(true);
    try {
      await source.connectAccount(provider, loginHint);
    } finally {
      setSigningIn(false);
    }
  };

  const status = signingIn
    ? t('agents.accountWaiting')
    : !configured
      ? t('agents.accountNotConfigured', { provider: name })
      : t(USES[provider]);

  return (
    <div className="rounded-lg border">
      <div className="flex items-center gap-3 px-3 py-2.5">
        <BrandLogoTile brand={provider} size={32} className="rounded-lg" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{name}</div>
          <div className="truncate text-xs text-muted-foreground">{status}</div>
        </div>
        {signingIn ? (
          <Button size="sm" variant="ghost" className="h-7" onClick={cancelSignIn}>
            {t('common.cancel')}
          </Button>
        ) : (
          <Button size="sm" variant="outline" className="h-7" disabled={!configured} onClick={() => void signIn()}>
            {accounts.length > 0 ? <Plus /> : null}
            {accounts.length > 0 ? t('agents.accountAdd') : t('agents.accountConnect')}
          </Button>
        )}
      </div>
      {accounts.length > 0 && (
        <div className="divide-y border-t">
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              provider={provider}
              account={account}
              disabled={signingIn}
              onSignIn={() => void signIn(account.email)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function AccountRow({
  provider,
  account,
  disabled,
  onSignIn,
}: {
  provider: AccountProvider;
  account: AccountContent;
  disabled: boolean;
  onSignIn: () => void;
}) {
  const source = useAgents();
  const [busy, setBusy] = useState(false);
  const reauth = account.status === 'reauth';
  // Agents with this provider's tools switched on that may use this account.
  const users = source.agents.filter((a) => usesProvider(a, provider) && allowsAccount(a, account.id)).map((a) => a.name);

  const signOut = async () => {
    setBusy(true);
    try {
      await source.disconnectAccount(provider, account.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-3 py-2 pr-3 pl-[56px]">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px]">
          {account.email}
          {account.name && <span className="text-muted-foreground"> · {account.name}</span>}
        </div>
        <div className={cn('truncate text-xs', reauth ? 'text-destructive' : 'text-muted-foreground')}>
          {reauth
            ? t('agents.accountReauth')
            : users.length > 0
              ? t('agents.accountUsedBy', { agents: users.join(', ') })
              : t('agents.accountUnused')}
        </div>
      </div>
      {busy ? (
        <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <>
          {reauth && (
            <Button size="sm" variant="outline" className="h-7" disabled={disabled} onClick={onSignIn}>
              {t('agents.accountReconnect')}
            </Button>
          )}
          <Button size="sm" variant="ghost" className="h-7" disabled={disabled} onClick={() => void signOut()}>
            <LogOut />
            {t('agents.accountDisconnect')}
          </Button>
        </>
      )}
    </div>
  );
}
