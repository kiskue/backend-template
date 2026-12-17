# A package has a known vulnerability

You see it after `npm ci`, in the check "Packages and secrets" of a pull request, or in an email from GitHub.

## Is it urgent?

| Command | Shows |
|---|---|
| `npm audit --omit=dev` | What runs on your servers. A high or critical one stops every release until it is fixed |
| `npm audit` | Also the tools for building and testing. They never reach a server, so the checks only warn about them |

Open the link that the command prints. It says what an attacker can do, and how. A "high" one may not concern you, for example when it is in a part of the package that this project doesn't use.

## Fix it

1. Run `npm audit fix`, then `npm run check`, and commit `package-lock.json`.
2. Is it still there? Then the fix is often younger than 7 days. New versions wait that long, because most hijacked packages are found within that time. For a tool, wait too. For something that runs on your servers, see what changed in the new version first:

   ```bash
   npm diff --diff=NAME@OLD --diff=NAME@NEW --min-release-age=0
   ```

   Normal corrections are fine. Stop when it starts programs, reads files or settings it didn't read before, or contacts an unknown address. Then take only this one package early:

   ```bash
   npm install NAME@NEW --min-release-age=0   # when it is in your package.json
   npm update NAME --min-release-age=0        # when another package brings it along
   npm audit signatures                       # was it really published by its authors?
   npm run check
   ```

## There is no fix yet

- Can you do without that part for now? Payments, live updates, slides and the virus scan can each be switched off in `.env`.
- Is your project not affected, and a release can't wait? Change `--audit-level=high` to `critical` in `.github/workflows/ci.yml`, in a pull request that says why. Change it back when the fix is out.

Write down what you decided and when. An ISO 27001 auditor asks for that (control 8.8).
