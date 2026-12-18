export const VALID_SCOPES = [
  "admin",
  "activity:write",
  "commerce:read",
  "commerce:write",
  "wallet:read",
  "wallet:sign",
  "settings:read",
  "settings:write",
  "revenue:read",
  "revenue:write",
] as const;

export type Scope = (typeof VALID_SCOPES)[number];
