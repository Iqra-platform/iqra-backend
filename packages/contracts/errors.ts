export const errors = {
  bad_request: { status: 400, message: "Malformed request" },
  token_expired: { status: 401, message: "Access token expired" },
  session_revoked: { status: 401, message: "Session revoked" },
  reauth_required: { status: 401, message: "Reconnect Google" },
  scope_required: { status: 403, message: "Google scope required" },
  account_suspended: { status: 403, message: "Account suspended" },
  csrf_failed: { status: 403, message: "CSRF check failed" },
  feature_disabled: { status: 403, message: "Feature temporarily disabled" },
  plan_upgrade_required: { status: 403, message: "Live sync unavailable on this plan" },
  not_found: { status: 404, message: "Resource not found" },
  consent_required: { status: 409, message: "Google consent required" },
  conflict: { status: 409, message: "Revision or operation conflict" },
  shard_locked: { status: 409, message: "Shard is locked" },
  reset_required: { status: 410, message: "Bootstrap required" },
  too_large: { status: 413, message: "Request is too large" },
  range_not_satisfiable: { status: 416, message: "Range not satisfiable" },
  rate_limited: { status: 429, message: "Request budget exceeded" },
  google_error: { status: 502, message: "Google request failed" },
  busy: { status: 503, message: "Service busy" },
} as const;

export type ErrorCode = keyof typeof errors;
