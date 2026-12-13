# Learner sign-in (`AUTH_MODE`)

Learner routes under `/v1` used to trust a `user-email` header, so any caller could act as any learner. The service can now verify a Clerk session token instead. `AUTH_MODE` controls the switch so the website keeps working during the move:

| `AUTH_MODE` | Learner routes (`/v1`) | AI Guru (`/rag`) |
| --- | --- | --- |
| `header` (default) | Trust `user-email`, as before. | Unchanged. |
| `both` | Use a verified `Authorization: Bearer <Clerk token>`; without one, fall back to `user-email`. | A verified token sets `user-email`; otherwise the header passes through as before. |
| `token` | A verified Clerk token is required; `user-email` is ignored. | A verified token sets `user-email`; an unverified header is removed, so only the owner can read a chat history. |

Admin routes under `/api` are not affected: they keep using the admin login.

## Settings

- `CLERK_SECRET_KEY`: the same Clerk instance the learner website uses. Needed for `both` and `token`.
- `CLERK_JWT_KEY` (optional): Clerk's PEM public key, so tokens are checked without a call to Clerk.
- `CLERK_AUTHORIZED_PARTIES` (optional): comma-separated website origins accepted in the token's `azp` claim.
- In the Clerk dashboard, add `{"email": "{{user.primary_email_address}}"}` to the session token (Sessions → Customize session token). Without it, the service looks the email up from Clerk on first use and caches it for 10 minutes.
- `VOICE_TOOL_SECRET` (optional): when set, `POST /rag/ask/sync` must send the same value in an `x-voice-tool-secret` header. Add the header to the ElevenLabs agent's tool first, then set the variable.
- `RAG_RATE_LIMIT_PER_MIN` (optional): AI Guru questions and searches per learner per minute. Off when empty; 60 is a sensible start.

## Rollout

1. Deploy with `AUTH_MODE=header`. Nothing changes.
2. Add the Clerk settings above.
3. Release the website version that sends `Authorization: Bearer` on every API and AI Guru call.
4. Set `AUTH_MODE=both`. Request log lines end in `via:token` or `via:header`; wait until learner requests show only `via:token`.
5. Set `AUTH_MODE=token`.

To roll back at any step, set `AUTH_MODE=header`.
