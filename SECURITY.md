# Security Policy

RouterDeck talks to the router that runs your home network, so we take security seriously.

## Supported versions

| Component | Supported |
| --- | --- |
| Website (`router.wisnurafi.my.id`, `main` branch) | ✅ latest |
| RouterDeck Connect extension | ✅ latest release |
| Local connector | ✅ latest release |
| Desktop app (Windows / macOS / Linux) | ✅ latest release |

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub: **Security → Report a vulnerability** on this repository
(<https://github.com/wisnurafi/RouterDeck/security/advisories/new>).

Include what you found, how to reproduce it, and the impact you expect. You can expect:

- an acknowledgement within **3 days**,
- an assessment and plan within **10 days**,
- credit in the release notes if you'd like it.

## Security model (what we promise)

- **No backend, no accounts.** The website is static files. Router passwords go from the
  browser straight to the router and are never stored or sent anywhere else.
- **Private network only.** The extension and connector refuse any address that is not a
  private/LAN address (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`, loopback, `.local`).
- **Per-site approval.** The extension only works on listed RouterDeck origins, asks the user
  to approve each website/router pair, and requests host permission for that single router.
- **Pairing code.** The connector listens on `127.0.0.1` only, answers allow-listed origins
  only, and requires a pairing code (sent as a header, which also forces a CORS preflight).
- **Desktop app.** The UI is served from a custom `app://` origin with a strict CSP, `contextIsolation`
  and `sandbox` on, and no Node access. It talks to the main process only through a narrow preload bridge
  whose IPC handlers accept calls only from that origin, and router requests are limited to private
  addresses. A saved router login is encrypted with the OS keychain (Electron `safeStorage`) and can be
  forgotten in Settings. "Share with phones" is off by default and uses the connector's pairing code.
- **Sandboxed router pages.** Router admin pages are rendered in an `allow-scripts` sandbox
  with an opaque origin and a CSP that blocks all network access; they cannot touch the app,
  its storage or the network.

## Out of scope

- Vulnerabilities in routers themselves (please report those to the vendor/ISP).
- Attacks that require malware already running on the user's computer.
