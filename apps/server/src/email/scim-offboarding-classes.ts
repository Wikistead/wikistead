// The mail class of the SCIM deferral notice. In its own module to avoid an import cycle between
// `outbox.ts` and the builder (the constant could be read in its temporal dead zone).
export const SCIM_OFFBOARDING_DEFERRED_CLASS = 'scim_offboarding_deferred'
