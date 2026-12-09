# Releasing the CLI

The npm package is `tokenistt-cli`. The GitHub publish workflow uses npm trusted publishing.
A package maintainer must configure the trusted publisher in npm package settings using:

- GitHub organization and repository `Complete-tokenistt/tokenistt`
- Workflow file `publish-cli.yml`

For the browser-connection release, merge browser approval, dashboard agent activity and its setup guidance, and sync reliability before publishing. Deploy the matching dashboard and gateway. The CLI needs a dashboard with `/api/cli/connection` for browser approval. A compatible application key remains the manual fallback.

From the reviewed commit on `main`, push a matching `cli-v<version>` tag. The workflow builds and tests the CLI on Ubuntu, Windows, and macOS, then installs the tarball in a fresh directory before publishing. Verify the new version with `npm view tokenistt-cli version` after the publish job succeeds.
