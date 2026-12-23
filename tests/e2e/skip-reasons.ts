// The reason given when a test is skipped because it times out or fails only in a full-suite run,
// after many specs have run in sequence against one stack. Each such skip marks one test; it passes
// when run alone.
export const FLAKY_UNDER_LOAD = "flaky in a full-suite run";
