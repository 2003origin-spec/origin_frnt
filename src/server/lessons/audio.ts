/**
 * Lesson explainer — signed narration links
 * (allmd/LESSON_EXPLAINER_PLAN.md §6, §8 "Security").
 *
 * A version's narration lives in the PRIVATE R2 bucket under the version's
 * own prefix, one file per scene. The keys are written by the server side
 * (the compile tool, later the pipeline) and are checked again here before
 * anything is signed, so a row can never make the server sign a link to some
 * other object in the bucket.
 */

import { LESSON_AUDIO_EXTENSIONS, isLessonAudioKey } from '@/lib/lesson/lesson-api';
import { createPresignedR2PutUrl, privateR2BucketName } from '@/server/media-storage';

import type { VersionRow } from './store';

export type SignedAudio = { audio: Record<string, string>; audioExpiresAt: string | null };

const NO_AUDIO: SignedAudio = { audio: {}, audioExpiresAt: null };

/**
 * Signed GET links for the scenes that have narration. A lesson with no audio
 * yet, or a deployment with no private bucket, plays silently on its timings.
 */
export function signLessonAudio(
  version: Pick<VersionRow, 'audio' | 'audio_prefix' | 'id'>,
  seconds: number,
  now = Date.now()
): SignedAudio {
  const entries = Object.entries(version.audio ?? {}).filter(([sceneId, stored]) => {
    const ok =
      isLessonAudioKey(stored?.key, version.audio_prefix) &&
      LESSON_AUDIO_EXTENSIONS.some((ext) => stored.key === `${version.audio_prefix}${sceneId}.${ext}`);
    if (!ok)
      console.error(
        `[lessons] version ${version.id}: ignoring a narration key outside its prefix (scene ${sceneId})`
      );
    return ok;
  });
  if (!entries.length) return NO_AUDIO;

  let bucket: string;
  try {
    bucket = privateR2BucketName();
  } catch (error) {
    console.error(
      '[lessons] private bucket unavailable, serving the lesson without audio:',
      error instanceof Error ? error.message : error
    );
    return NO_AUDIO;
  }
  const audio: Record<string, string> = {};
  for (const [sceneId, stored] of entries) {
    // The link is a credential until it expires: never logged, never cached by a shared cache.
    audio[sceneId] = createPresignedR2PutUrl({
      method: 'GET',
      bucket,
      objectKey: stored.key,
      expiresSeconds: seconds,
    }).url;
  }
  return { audio, audioExpiresAt: new Date(now + seconds * 1000).toISOString() };
}
