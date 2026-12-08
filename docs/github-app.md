# GitHub App setup

OpenROAD-review works with the default `GITHUB_TOKEN`, or with a dedicated
GitHub App passed via `app_id` and `private_key`.

## Why use a GitHub App

- **Dedicated bot identity:** reviews, inline comments, reactions, and check
  runs appear as `openroad-review[bot]` instead of `github-actions[bot]`.
- **Cross-organization access:** a workflow in a private organization (such as
  `The-OpenROAD-Project-private`) can mint a short-lived read token for
  `The-OpenROAD-Project/OpenROAD-review` to check out the action alongside a
  token for the target repository, without maintaining personal access tokens.
- **Custom avatar:** the bot has a recognizable icon on pull requests.

## Create the App from `app-manifest.json`

[`app-manifest.json`](../app-manifest.json) at the repository root defines the
App's permissions (`contents: read`, `pull_requests: write`, `checks: write`,
`issues: write`, `metadata: read`), disables webhooks (`hook_attributes.active:
false` with a placeholder `url`, which GitHub requires, and `default_events: []`), and sets `public: true` so the App can be
installed on a second organization. Because the App has no webhook and receives
no events, an external installation grants nothing without the private key.

1. Save a small local HTML file that POSTs `app-manifest.json` to GitHub's
   organization App creation endpoint (replace `<ORG>` with
   `The-OpenROAD-Project`):

   ```html
   <!doctype html>
   <meta charset="utf-8">
   <form id="f" method="post" action="https://github.com/organizations/<ORG>/settings/apps/new">
     <textarea name="manifest" rows="20" cols="80">{
     "name": "OpenROAD Review",
     "url": "https://github.com/The-OpenROAD-Project/OpenROAD-review",
     "description": "Solo-agent AI code reviewer that reads the full branch and posts non-blocking COMMENT reviews.",
     "public": true,
     "hook_attributes": {
       "url": "https://github.com/The-OpenROAD-Project/OpenROAD-review",
       "active": false
     },
     "redirect_url": "https://github.com/The-OpenROAD-Project/OpenROAD-review",
     "default_permissions": {
       "contents": "read",
       "pull_requests": "write",
       "checks": "write",
       "issues": "write",
       "metadata": "read"
     },
     "default_events": []
   }</textarea>
     <button type="submit">Create GitHub App</button>
   </form>
   ```

2. Open that HTML file in a browser, click **Create GitHub App**, and confirm
   creation on GitHub.
3. GitHub redirects to
   `https://github.com/The-OpenROAD-Project/OpenROAD-review?code=<CODE>`.
4. Within one hour, exchange `<code>` for the App ID and private key:

   ```sh
   gh api --method POST /app-manifests/<code>/conversions > app-credentials.json
   ```

   From the JSON response, record:
   - `id` (or `client_id`) — used for `OPENROAD_REVIEW_APP_ID`
   - `pem` — the RSA private key, used for `OPENROAD_REVIEW_APP_PRIVATE_KEY`

   Delete `app-credentials.json` once the secret is stored.

## Upload the avatar

In GitHub, open the App's **General** settings page
(`https://github.com/organizations/<ORG>/settings/apps/openroad-review`) and
upload `assets/openroad-logo.png` (the OpenROAD logo) as the App logo.

## Install the App and store org credentials

1. Install the App on both **The-OpenROAD-Project** and
   **The-OpenROAD-Project-private**, granting access to `OpenROAD-review` and
   each target repository where reviews should run.
2. In each organization's **Settings → Secrets and variables → Actions**:
   - Create an organization **variable** `OPENROAD_REVIEW_APP_ID` set to the
     App's `id` (or `client_id`).
   - Create an organization **secret** `OPENROAD_REVIEW_APP_PRIVATE_KEY` set to
     the full `pem` private key.

See [docs/ci.md](ci.md) for caller workflows using these credentials.
