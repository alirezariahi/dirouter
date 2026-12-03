/** Outbound URL policy for notification channels (card 16.2); it lives in `@dirouter/shared`. */
export {
  checkOutboundUrl,
  checkUrlSyntax,
  isBlockedAddress,
  pinnedLookup,
  postPinned,
  resolveOutboundUrl,
  safePost,
  signedWebhookHeaders,
  type CheckedAddress,
  type OutboundTarget,
  type PinnedPost,
  type PinnedPostInit,
  type UrlCheck,
  type UrlPolicyOptions,
} from '@dirouter/shared';
