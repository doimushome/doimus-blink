# Security Policy

Report suspected vulnerabilities privately through https://doimus.com/support. Please do not open a public
issue for a security problem.

- Security model and disclosure terms: https://doimus.com/security

We support coordinated disclosure and ask for a reasonable window — generally up to 90 days —
before details are published. There is no paid bug bounty at this time.

## What this plugin keeps on the hub

- Your Blink email and password are used for one sign-in request and are not
  written anywhere.
- The session token Blink returns is stored in the hub's data directory as
  `doimus-blink-session.json` with mode `0600`, written to a temporary file and
  renamed into place.
- The plugin talks only to `api.oauth.blink.com` and `rest-<tier>.immedia-semi.com`.
  The session token is never sent to another host, and an image address the
  account reports on a different host is refused rather than fetched.
