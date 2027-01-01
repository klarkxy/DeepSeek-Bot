// Load the chat-only attachment and voice controls together when a composer mounts.
import { createChunkLoader, createLazyPass } from '../retryable-lazy.js'

const loadComposer = createChunkLoader(
  () => import('../../../../ds-bot/src/client/composer.js'),
  'composer',
)

export const ComposerPlus = createLazyPass(loadComposer, 'ComposerPlus')
export const ComposerVoice = createLazyPass(loadComposer, 'ComposerVoice')
