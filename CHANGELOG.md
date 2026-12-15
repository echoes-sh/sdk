# Changelog

## 1.3.0

Feedback can now be linked to the analytics session it was written in, so the Echoes dashboard can show the user's journey and replay before they wrote. Analytics uploads are also more reliable. Apps on 1.2.x keep working unchanged.

### Added

- **Feedback linked to the user's journey.** When the client has an analytics session, each feedback carries `metadata._session` (`{ sessionId, visitorId }`), so the Echoes dashboard can show what the user did before writing it.
  - Pending analytics events are flushed before the feedback is sent, waiting at most 2 seconds. A failed or slow flush never blocks the feedback.
  - Once the feedback is accepted, a `feedback_submitted` custom event (`{ feedbackId, category }`) is tracked. The name is exported as `FEEDBACK_SUBMITTED_EVENT`. It is skipped if the session rolled over while the feedback was sent, so it never lands in a different journey.
  - In React, `useEchoes()` (and so `useFeedback()` and `<FeedbackWidget>`) links the client to `EchoesAnalyticsProvider` automatically when both providers are mounted, in either order. A client given its own `analytics` option keeps it.
  - Outside React: the `analytics` option on `EchoesConfig`, or `echoes.withAnalytics(source)`. New types: `FeedbackSessionSource`, `FeedbackSessionContext`.

### Fixed

- `EventBatcher#flush()` called while a flush was in flight returned at once without sending the events queued meanwhile. It now waits for the flight and sends them.
- `EventBatcher#destroy()` skipped its final flush, so events still queued at teardown (such as the `feedback_submitted` marker) were lost. It now sends them, and removes its page unload listeners.
- Uploads used `keepalive` whatever their size, and browsers refuse a keepalive body over 64 KiB, so large recording chunks failed and were retried forever, holding back every chunk after them. Event batches and recording chunks now use keepalive only when small, and send again without it when the browser refuses one. Uploads time out after 20 seconds, reading the response included.
- Event batches are split to at most 500 events and 720 KiB a POST, and recording chunks are split to fit 720 KiB, numbered in order. An event too large to send on its own is dropped and reported through `onError`.
- Every part and retry of an event flush is sent under the session its events were drained from, even if the session rolls over meanwhile; a newer session still sends its own metadata.
- `RecordingManager#flush()` called during an upload returned at once; it now waits and uploads what came in meanwhile. A failed chunk keeps its start time for the retry.
- `RecordingManager#destroy()` sends its last chunk compressed and split like any other, instead of one uncompressed keepalive request that was refused when large.
- Events kept from a failed upload are sent on the next flush or interval, without waiting for a new event.
- An analytics event that can't be serialized (a `BigInt`, a cycle) is dropped and reported through `onError`; the events next to it are still sent, and `destroy()` always completes.
- Event batches are sized with the real envelope (user id, session metadata), not a fixed allowance.
- On unload, events are sent with a synchronous XHR when `fetch` is missing, as before.
- A final recording chunk that fails to upload stays marked `isLast` when it is retried, and every part of one recording upload uses the same session.
- `send()` builds the feedback before waiting on analytics, so the request and the `feedback_submitted` marker hold what was validated.

### Changed

- The analytics context's `flush()` now also uploads buffered replay data. Feedback calls it before sending, so the last interactions are in the replay, and again after tracking `feedback_submitted`, without waiting. A recording failure never blocks the feedback.
- The CDN bundle reports `version` `1.3.0`.

## 1.2.2

Security update. The fixed advisories are all in build and test tooling, which is not shipped in the package; the published code is unchanged.

### Security

- Vitest 3.2.7 → 4.1.12. Fixes GHSA-82fw-gwwq-j7x9 and GHSA-qxg6-89mg-rqv8 in `@vitest/mocker` (moderate), and removes `tinypool`, which carried GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (critical).
- tsup 8.5.1 → 9.0.0, which moves esbuild from 0.27 to 0.28.2. Fixes GHSA-g7r4-m6w7-qqqr (low). `bun audit` now reports no vulnerabilities.

### Changed

- `@rrweb/record` and `@rrweb/types` 2.1.7 → 2.2.0.
- The type declarations now list type-only exports in a separate `export type { … }`. The exported names are the same.
- The CDN bundle reports `version` `1.2.2`.

## 1.2.1

### Changed

- Session recording now depends on `@rrweb/record` and `@rrweb/types` (2.1.7) instead of the deprecated `rrweb` package (2.0.0-alpha.17). Recording options and output are unchanged.
- The CDN bundle reports `version` `1.2.1`.

## 1.2.0

Ratings and server-side experiments, following the Echoes contract for ratings and experiments (echoes-v2 `docs/ratings-and-experiments.md`). Apps on 1.0.x keep working unchanged.

### Added

- **Ratings.** `echoes.rate({ subject: { type, id, version? }, stars, comment?, userIdentifier?, metadata?, experiments? })` posts to `POST /api/v1/ratings` and resolves with `{ ratingId, updated }`. `stars` is 1–5, or `null` for a dismissal.
  - Parameters are checked before sending: the stars, `subject.type` against `^[a-z0-9_.-]{1,50}$`, `subject.id` ≤ 255, `subject.version` ≤ 50, and the trimmed comment ≤ 2000.
  - With an `experimentClient`, the visitor's experiments are added to `experiments` automatically.
  - New types: `RateParams`, `RateResult`, `RatingSubject`, `RatingStars`, `RatingExperimentRef`.
- **Local evaluation.** `ExperimentClient#evaluate(experimentKey, unitId?)` returns the variation from the cached config with the contract's bucketing rule, the same one the server runs. It is synchronous, makes no network call, and records no exposure.
  - The rule's pure functions are exported too: `bucket10k`, `variationBucket`, `pickVariation`, `evaluateExperiment`, `evaluateExperimentDetailed`, `BUCKET_COUNT`. They are also in the CDN bundle.
- `ExperimentClient#loadConfig(force?)`, `setConfig(experiments)`, `getConfig()`, and the `initialConfig` option, so that a config you cached yourself can be evaluated with no network.
- `ExperimentClient#assign(experimentKey, unitId?, { userIdentifier?, context? }?)` assigns any unit (a room id, a user id…). It sends `unitId` alongside the 1.0 `visitorId`.
- `ExperimentClient#track(…, { unitId? })` tracks events for any unit, and also sends `unitId`.
- The `storage` option: `localStorage` by default when the runtime has one, otherwise memory. `null`/`false` gives memory only, or pass your own `ExperimentStorage`. `createMemoryStorage()` is exported.
- Config types gain `kind` (`"experiment" | "flag"`) and `salt`.
- **React.** `<RatingWidget>` gives five stars, an optional comment for 1–3 stars, a thank-you, and a dismiss button that sends `stars: null`.
  - It is themeable (light/dark, `className`, `style`), and every string can be overridden through `labels`.
  - It is accessible: a radio group with arrow keys, Home/End and roving tabindex, plus labelled controls.
- `useRating(subject, options?)` returns `{ rate, dismiss, status, error, result, reset }`.
- Error codes `ORIGIN_NOT_ALLOWED`, `QUOTA_EXCEEDED`, `FORBIDDEN` and `NOT_FOUND`.
- Tests (Vitest). They include the bucketing vectors shared with the server, copied verbatim into `test/fixtures/bucketing-vectors.json`.

### Fixed

- A 403 was always reported as "API key is disabled". It is now mapped from the server's error string: `INVALID_API_KEY` for a disabled key, `ORIGIN_NOT_ALLOWED`, `QUOTA_EXCEEDED`, otherwise `FORBIDDEN`. The server's message is kept.
- HTTP errors from `send` were re-thrown as `NETWORK_ERROR`, losing their code and status. They now keep them: `INVALID_PAYLOAD`, `INVALID_API_KEY`, `RATE_LIMITED`, and so on.
- A non-JSON error page (from a proxy, for example) is reported by its status, instead of as a JSON parse error.
- The experiment client no longer breaks without `window`, `document` or `localStorage`, as in Node, edge and Convex. It reads browser context only in a browser, and a storage that throws is ignored.
- `fetchConfig()` now refreshes the cached config. A failed refetch keeps the previous config.

### Changed

- A 404 now has the code `NOT_FOUND` (it was `UNKNOWN`).
- Assigning a unit other than the client's own visitor no longer touches `getActiveExperiments()`.
- The CDN bundle reports `version` `1.2.0`.

### Unchanged

- `hashToBucket` (0–99) and `murmur3` give the same values as 1.0.
- The request and response shapes of `/api/v1/feedback`, `/api/v1/sdk/config`, `/api/v1/sdk/assign` and `/api/v1/sdk/track`. The new fields are additions.

## 1.1.0 (not published)

- Experiments (`ExperimentClient`, React hooks, CDN bundle), the `echoes init` CLI, and more analytics trackers.

## 1.0.1

- Initial public release of the feedback client, React widget and analytics.
