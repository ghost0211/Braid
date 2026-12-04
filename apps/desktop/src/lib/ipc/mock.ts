/** Creates the browser IPC placeholder until the mock implements the contract. */
export function createMockApi() {
  return { kind: "mock" } as const;
}
