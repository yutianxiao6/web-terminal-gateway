# Security

Web Terminal Gateway exposes a real server-side PTY. Anyone who can authenticate
can run commands with the gateway service account's permissions.

- Bind the Node.js service to `127.0.0.1`.
- Require a long, random `WEB_AUTH_TOKEN`.
- Put the gateway behind HTTPS and an additional reverse-proxy authentication
  layer when it is reachable over a network.
- Run it as a dedicated, least-privileged operating-system user.
- Keep `ALLOWED_WORKSPACE_ROOT` as narrow as possible.
- Never commit environment files, access tokens, provider keys, or a populated
  Codex configuration directory.

Do not publish a deployment URL together with its credentials. If you discover a
security issue, contact the repository owner privately before opening a public
issue.
