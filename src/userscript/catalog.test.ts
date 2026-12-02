import { expect, it } from "vitest";
import { catalogScopes, tokenFingerprint } from "./catalog.ts";

it("requests every grant returned by new-api, including non-personal grants", () => {
  expect(
    catalogScopes({
      groups: [
        {
          resources: [
            {
              resource: "api_key",
              actions: [
                { action: "read" },
                { action: "write" },
                { action: "reveal" },
              ],
            },
          ],
        },
        { resources: [{ resource: "ops", actions: [{ action: "write" }] }] },
      ],
    }),
  ).toEqual(["api_key:read", "api_key:reveal", "api_key:write", "ops:write"]);
  expect(() => catalogScopes({ groups: [] })).toThrow();
});

it("matches SHA-256 token references without requiring a secure page context", () => {
  expect(tokenFingerprint(" abc ")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
