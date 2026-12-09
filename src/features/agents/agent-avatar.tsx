import { cn } from '@/lib/utils';
import type { Agent } from './model';
import { AVATAR_BACKGROUND, type AvatarConfig, avatarDataUri } from './dicebear';

/** DiceBear "Gaze" face; animated unless `still` (tiny stacked avatars stay still). */
export function AgentAvatar({
  agent,
  size,
  still,
  className,
}: {
  agent: Pick<Agent, 'avatar'>;
  size: number;
  still?: boolean;
  className?: string;
}) {
  return <AvatarImage config={agent.avatar} size={size} animated={still ? false : undefined} className={className} />;
}

/** The face sits on the shared neutral circle. */
export function AvatarImage({
  config,
  size,
  animated,
  className,
}: {
  config: AvatarConfig;
  size: number;
  animated?: boolean;
  className?: string;
}) {
  const face = Math.round(size * 0.76);
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full', className)}
      style={{ width: size, height: size, background: AVATAR_BACKGROUND }}
    >
      <img
        src={avatarDataUri(config, animated)}
        alt=""
        draggable={false}
        width={face}
        height={face}
        className="select-none"
        style={{ width: face, height: face }}
      />
    </span>
  );
}
