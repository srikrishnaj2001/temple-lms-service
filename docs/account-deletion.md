# Account deletion

Learners delete their own account from the app (Profile → Delete account) or
the website (Profile page → Delete account). Google Play and the App Store
require this, and the website's profile page is the web link Google Play asks
for in the Data safety form.

## Endpoint

`DELETE /v1/me` with the body `{ "confirm": "DELETE" }`.

- Needs a verified Clerk session token (`Authorization: Bearer <token>`) in
  every `AUTH_MODE`. The `user-email` header alone is refused, so nobody can
  delete someone else's account by knowing their email.
- Responses: `200 { deleted: true }`; `400` without the confirmation; `401`
  without a valid sign-in; `503` when Clerk can't be reached or isn't set up
  (nothing changed); `502` when the data was removed but the Clerk account
  wasn't (safe to retry).

## What happens

In one database transaction:

| Removed | Kept, without the learner's name |
| --- | --- |
| Name, email, phone, certificate name, photo (the user row becomes "Deleted learner" with an address at the reserved `.invalid` domain) | Enrollments, lesson progress and quiz attempts, so course statistics stay accurate |
| AI Guru conversations and messages | The reported AI answer and its reason (moderation record) |
| The question and note typed in "Report answer" | |
| Seva roles and announcement reads | |

Then the Clerk user is deleted, so the same sign-in stops working on the
website and in the app. Signing up again later creates a new, empty account.

## Settings

`CLERK_SECRET_KEY` must be set on the server (the sign-in check uses it too).
Without it the deletion answers 503 and changes nothing: it checks this
before touching any data.

## Not covered here

Voice conversations are held by ElevenLabs for the agent's history. Set the
agent's conversation retention in the ElevenLabs dashboard to match the
privacy policy.
