---
name: karst-browser
description: Check the ticket's running web UI in an isolated Chrome — open its server URLs, read the page, console and network, and report what you saw.
---

# Karst Browser

Use the browser tools (`mcp__karst-browser__*`) when the ticket's done-when
criteria describe a running web UI. The browser is a temporary, isolated Chrome
profile, so no user login, cookie or extension is available to you.

- Open only the ticket's server URLs — the Repositories/servers section of
  `context`, or the servers shown in the tester view — or `localhost` /
  `127.0.0.1`.
- Never type a real credential and never sign in to a real account.
- Use the snapshot and screenshot tools to see the page. Read the console and
  the network log for errors. `list_pages` prints the page ids; pass the id to
  the page-scoped tools.
- Report what you saw as evidence in your answer or notes.
- If a server URL does not answer, report it as a finding. Do not guess other
  URLs.
- Close the pages you opened when you are done.
