import { Avatar, Style } from '@dicebear/core/lite';
import gaze from '@dicebear/styles/gaze.json';
import { FALLBACK_COLORS, colorFor } from '@/components/mx-avatar';

/*
 * Agent avatars: DiceBear "Gaze" (CC0), rendered locally, never fetched from api.dicebear.com.
 * The lite build skips validation; only our own options (seed, known variants, palette) go in.
 * Face colors are the chat avatar colors (MxAvatar); every agent sits on the same neutral circle
 * (`AVATAR_BACKGROUND`, CSS, follows light/dark mode).
 */

const style = new Style(gaze);

export type EyesVariant = keyof typeof gaze.components.eyes.variants;
export type ShapeVariant = keyof typeof gaze.components.shape.variants;
export type SpacingVariant = keyof typeof gaze.components.spacing.variants;

export const EYES = Object.keys(gaze.components.eyes.variants) as EyesVariant[];
export const SHAPES = Object.keys(gaze.components.shape.variants) as ShapeVariant[];
export const SPACINGS: SpacingVariant[] = ['close', 'snug', 'normal', 'wide', 'far'];

/** Same colors as chat avatars without a picture. */
export const BODY_COLORS = FALLBACK_COLORS;

/** One neutral circle behind every agent face. */
export const AVATAR_BACKGROUND = 'color-mix(in oklch, var(--foreground) 11%, var(--background))';

/** What the owner picked; anything left out follows from the seed. */
export interface AvatarConfig {
  seed: string;
  eyes?: EyesVariant;
  shape?: ShapeVariant;
  spacing?: SpacingVariant;
  body?: string;
  /** Blinks, looks around, hops now and then (off under reduced motion). */
  animated?: boolean;
}

/** The body color; by seed like a chat avatar when not chosen. */
export function bodyColor(config: AvatarConfig): string {
  return config.body ?? colorFor(config.seed);
}

const cache = new Map<string, string>();

export function avatarDataUri(config: AvatarConfig, animated = config.animated ?? true): string {
  const body = bodyColor(config);
  const key = JSON.stringify([config.seed, config.eyes, config.shape, config.spacing, body, animated]);
  let uri = cache.get(key);
  if (!uri) {
    const options: Record<string, unknown> = { seed: config.seed, bodyColor: body, animation: animated };
    if (config.eyes) options.eyesVariant = config.eyes;
    if (config.shape) options.shapeVariant = config.shape;
    if (config.spacing) options.spacingVariant = config.spacing;
    uri = new Avatar(style, options).toDataUri();
    cache.set(key, uri);
  }
  return uri;
}

export function randomSeed(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Avatar options from Matrix state: keeps only known variants and plain hex colors. */
export function sanitizeAvatar(raw: unknown, fallbackSeed: string): AvatarConfig {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
    allowed.includes(value as T) ? (value as T) : undefined;
  return {
    seed: typeof o.seed === 'string' && o.seed ? o.seed.slice(0, 64) : fallbackSeed,
    eyes: pick(o.eyes, EYES),
    shape: pick(o.shape, SHAPES),
    spacing: pick(o.spacing, SPACINGS),
    body: typeof o.body === 'string' && /^#[0-9a-f]{6}$/i.test(o.body) ? o.body : undefined,
    animated: typeof o.animated === 'boolean' ? o.animated : true,
  };
}

/** Plate behind the face in the PNG; other clients crop it to a circle. */
const PNG_BACKGROUND = '#e4e5e9';

/**
 * A still PNG of the avatar on a neutral plate, uploaded as the agent's Matrix profile picture so
 * notifications and other clients show the same face.
 */
export async function avatarPng(config: AvatarConfig, size = 256): Promise<Blob> {
  const img = new Image();
  img.src = avatarDataUri(config, false);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d canvas');
  ctx.fillStyle = PNG_BACKGROUND;
  ctx.fillRect(0, 0, size, size);
  const face = Math.round(size * 0.76);
  const offset = Math.round((size - face) / 2);
  ctx.drawImage(img, offset, offset, face, face);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG export failed'))), 'image/png'),
  );
}
