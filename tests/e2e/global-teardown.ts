import { assertDemoFixtureIntact } from "./fixtures";

// After the suite, check that the shared demo fixture's core tuple survived. If a spec deleted
// `space:demo_space#space@page:demo`, this fails the run that caused it instead of the next one
// (globalSetup's seedFgaFixtures restores it).
export default async function globalTeardown() {
  await assertDemoFixtureIntact();
}
