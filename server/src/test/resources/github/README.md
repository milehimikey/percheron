# GitHub deliveries, as GitHub sends them

The translator's tests read these, so that what is tested is the shape GitHub sends and
not a shape written from memory.

| File | Where it is from |
|---|---|
| `check_run.completed.json`, `check_run.created.json`, `check_suite.completed.json`, `pull_request_review.submitted.json`, `pull_request_review.dismissed.json` | GitHub's own example deliveries, as collected in [octokit/webhooks](https://github.com/octokit/webhooks) under `payload-examples/api.github.com` (MIT licence, copyright 2018 Gregor Martynus). Unchanged. They are from 2019: the check run has no app, and every state is the passing one. |
| `status.json`, `pull_request.opened.json`, `pull_request.synchronize.json` | The same collection (`status/payload.json`, `pull_request/opened.payload.json`, `pull_request/synchronize.payload.json`), fetched 2027-01-02. Unchanged. The status is a passing one of the context `default`, with three branches listed, none of which is on its commit. Its fields are those GitHub's documentation lists for the `status` event ([Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads#status)): `id`, `sha`, `state` (`pending`, `success`, `failure` or `error`), `context`, `description`, `target_url`, `branches`, `created_at`, `updated_at`. |
| `check_run.completed.failed-actions.json` | The `check_run` object is what GitHub's API returned on 2027-01-01 for a failed run of this repository's release workflow (`repos/milehimikey/percheron/commits/352f497/check-runs`). The API and the delivery use the same object, with one difference: the delivery's `check_suite` also carries `head_branch` and its own `pull_requests`, and the API's carries an id only. The envelope around it (`action`, `repository`) was written by hand. |

A test that needs another state (a request for changes, a failure with a pull request)
changes one field of one of these in memory and says so.

A check run of a pull request from a fork has no example in that collection. Its shape is
the one GitHub's documentation states for the `check_run` event (same page, read
2027-01-02): "Pushes to a branch in a forked repository are not detected and return an
empty pull_requests array and a null value for head_branch." The tests make it from
`check_run.completed.json` by emptying both `pull_requests` lists and setting
`check_suite.head_branch` to null, and say so.
