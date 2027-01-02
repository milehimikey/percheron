# GitHub deliveries, as GitHub sends them

The translator's tests read these, so that what is tested is the shape GitHub sends and
not a shape written from memory.

| File | Where it is from |
|---|---|
| `check_run.completed.json`, `check_run.created.json`, `check_suite.completed.json`, `pull_request_review.submitted.json`, `pull_request_review.dismissed.json` | GitHub's own example deliveries, as collected in [octokit/webhooks](https://github.com/octokit/webhooks) under `payload-examples/api.github.com` (MIT licence, copyright 2018 Gregor Martynus). Unchanged. They are from 2019: the check run has no app, and every state is the passing one. |
| `check_run.completed.failed-actions.json` | The `check_run` object is what GitHub's API returned on 2027-01-01 for a failed run of this repository's release workflow (`repos/milehimikey/percheron/commits/352f497/check-runs`). The API and the delivery use the same object, with one difference: the delivery's `check_suite` also carries `head_branch` and its own `pull_requests`, and the API's carries an id only. The envelope around it (`action`, `repository`) was written by hand. |

A test that needs another state (a request for changes, a failure with a pull request)
changes one field of one of these in memory and says so.
