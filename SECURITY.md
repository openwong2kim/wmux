# Security Policy

Thank you for helping keep wmux and its users safe. This page explains which
versions receive security fixes and how to report a vulnerability privately.

For how wmux is designed to defend itself (and what it deliberately does not
protect against), read the [security model](docs/SECURITY.md).

## Supported versions

Security fixes land on `main` and ship in the next release. Only the latest
release line is supported; older versions do not receive backported fixes.

| Version                          | Supported |
| -------------------------------- | --------- |
| Latest release (currently 4.18.x) | Yes       |
| Older releases                   | No        |
| Pre-releases (`-beta`, `-rc`)     | No        |

Installed builds update themselves to the latest release, so staying on the
current version is usually a matter of accepting the update. One exception: from
4.14 on, a Mac on macOS 12 is not offered updates, so it needs macOS 13 or later
before it can reach a supported release. If you report an issue against an older
version, please check whether it still reproduces on the latest release.

## Reporting a vulnerability

**Please do not open a public issue, discussion, or pull request for a security
problem.**

Report it privately through GitHub:

1. Go to [Report a vulnerability](https://github.com/openwong2kim/wmux/security/advisories/new)
   (the **Security** tab → **Report a vulnerability**).
2. Fill in the advisory form. Only the maintainers can see it.

If you cannot use GitHub, email **open.wong2kim@gmail.com** with "wmux
security" in the subject.

A useful report includes:

- the wmux version and operating system (Windows, macOS, or Linux);
- the affected component, if you know it (for example the daemon, the named
  pipe / socket RPC, the CLI, the MCP server, the browser bridge, or a plugin);
- steps to reproduce, or a proof of concept;
- what an attacker gains, and what access they need first (another local user,
  the same user, a web page, a malicious plugin, and so on).

## What to expect

- **Acknowledgement** within 48 hours.
- **Assessment**: we confirm whether the issue is in scope and how severe it
  is, and keep you updated in the advisory thread.
- **Fix and disclosure**: we prepare the fix in a private fork where possible,
  ship it in a release, and then publish the GitHub Security Advisory (with a
  CVE when one applies). The CHANGELOG entry cites the advisory ID.
- **Credit**: we credit you in the advisory unless you ask us not to.

Please give us a reasonable chance to release a fix before disclosing the
issue publicly.

## Scope

In scope: the wmux desktop app, daemon, CLI, MCP server, installers, and the
code in this repository.

Usually out of scope, as described in the [security model](docs/SECURITY.md):

- attacks that require code already running as the same OS user, unless wmux
  promises a boundary against them;
- vulnerabilities in third-party plugins, shells, or agent CLIs that wmux
  hosts but does not ship;
- issues that need physical access to an unlocked machine.

If you are unsure whether something is in scope, report it anyway.
