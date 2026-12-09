import { SLACK_PATH } from '@/lib/platform-icons';
import { cn } from '@/lib/utils';

/*
 * Full-colour logos of the account providers (Simple Icons has Google only in one colour and no
 * Microsoft or Slack logo). Shown on a white tile, the way both brands ask their sign-in buttons to look.
 */

function GoogleMark({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden>
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

function MicrosoftMark({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 23 23" width={size} height={size} aria-hidden>
      <path fill="#F25022" d="M1 1h10v10H1z" />
      <path fill="#7FBA00" d="M12 1h10v10H12z" />
      <path fill="#00A4EF" d="M1 12h10v10H1z" />
      <path fill="#FFB900" d="M12 12h10v10H12z" />
    </svg>
  );
}

// Slack's mark: its path pieces in pairs, one colour each (bottom-left, top-left, top-right, bottom-right).
const SLACK_PIECES = SLACK_PATH.split(/(?=M)/);
const SLACK_COLOURS = ['#E01E5A', '#36C5F0', '#2EB67D', '#ECB22E'];

function SlackMark({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden>
      {SLACK_PIECES.map((d, i) => (
        <path key={d} fill={SLACK_COLOURS[Math.floor(i / 2)]} d={d} />
      ))}
    </svg>
  );
}

const MARKS = { google: GoogleMark, microsoft: MicrosoftMark, slack: SlackMark };
const TITLES = { google: 'Google', microsoft: 'Microsoft', slack: 'Slack' };

export type BrandLogoId = keyof typeof MARKS;

/** A square white tile with the provider's own logo. */
export function BrandLogoTile({ brand, size, className }: { brand: BrandLogoId; size: number; className?: string }) {
  const mark = Math.round(size * 0.55);
  const Mark = MARKS[brand];
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md bg-white ring-1 ring-black/10 dark:ring-white/10',
        className,
      )}
      style={{ width: size, height: size }}
      title={TITLES[brand]}
    >
      <Mark size={mark} />
    </span>
  );
}
